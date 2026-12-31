import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const installer = resolve("tools/install-ci-chromium.sh");
let dir: string;

function downloadFixture() {
  dir = mkdtempSync(join(tmpdir(), "install-ci-chromium-"));
  const log = join(dir, "log");
  const envFile = join(dir, "env");
  const cache = join(dir, "browser-cache");
  const command = (name: string, body: string) =>
    writeFileSync(join(dir, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
  command("node", `
    test "$*" = 'node_modules/playwright/cli.js install chromium'
    mkdir -p "$PLAYWRIGHT_BROWSERS_PATH"
    if [[ -e "$PLAYWRIGHT_BROWSERS_PATH/__dirlock" ]]; then exit 1; fi
    if [[ "$FAIL_DOWNLOAD" == 1 ]]; then
      touch "$PLAYWRIGHT_BROWSERS_PATH/__dirlock" "$TMPDIR/partial.zip"
      exit 1
    fi
    test ! -e "$TMPDIR/partial.zip"
    echo "installed browser" >> "$LOG"
  `);
  return {
    envFile,
    cache,
    log,
    run: (attempt: "download" | "retry", fail = false) =>
      spawnSync("bash", [installer, attempt], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          LOG: log,
          GITHUB_ENV: envFile,
          RUNNER_TEMP: dir,
          PLAYWRIGHT_BROWSERS_PATH: cache,
          FAIL_DOWNLOAD: fail ? "1" : "0",
        },
      }),
  };
}

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(process.platform !== "linux")("CI Chromium install", () => {
  it("uses a fresh browser directory and download temp on retry without touching the old lock", () => {
    const { run, envFile, cache } = downloadFixture();
    expect(run("download", true).status).toBe(1);
    const retried = run("retry");
    expect(retried.stderr).toBe("");
    expect(retried.status).toBe(0);
    expect(readFileSync(envFile, "utf8")).toContain(`PLAYWRIGHT_BROWSERS_PATH=${dir}/`);
    expect(readFileSync(envFile, "utf8")).not.toContain(`PLAYWRIGHT_BROWSERS_PATH=${cache}`);
    expect(readFileSync(join(cache, "__dirlock"), "utf8")).toBe("");
  });

  it("kills a TERM-resistant child holding the package lock before recovering and retrying", () => {
    dir = mkdtempSync(join(tmpdir(), "install-ci-chromium-"));
    const log = join(dir, "log");
    const command = (name: string, body: string) =>
      writeFileSync(join(dir, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
    command("dpkg", `flock -n "$LOG.lock" bash -c 'echo recovered >> "$LOG"'`);
    command("node", `
      test "$*" = 'node_modules/playwright/cli.js install-deps chromium'
      grep -Fx 'DPkg::Lock::Timeout "15";' "$APT_CONFIG"
      if [[ ! -f "$LOG" ]]; then
        (
          trap '' TERM
          exec 9>"$LOG.lock"
          flock -n 9
          echo locked >> "$LOG"
          exec sleep 30
        ) &
        wait
      fi
      flock -n "$LOG.lock" bash -c 'echo installed >> "$LOG"'
    `);
    const result = spawnSync(
      "python3", ["tools/install-ci-chromium-deps.py", "0.5", join(dir, "node")],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log },
        timeout: 10_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["locked", "recovered", "installed"]);
  });
});
