import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const installer = resolve("tools/install-ci-chromium.sh");
let dir: string;

function fixture(canSudo = false) {
  dir = mkdtempSync(join(tmpdir(), "install-ci-chromium-"));
  const log = join(dir, "log");
  const envFile = join(dir, "env");
  const cache = join(dir, "browser-cache");
  const command = (name: string, body: string) =>
    writeFileSync(join(dir, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 });
  command("id", "echo 1000");
  command("sudo", `
    if [[ "\${*}" == "-n true" ]]; then exit "\${SUDO_UNAVAILABLE}"; fi
    shift 2
    if [[ "$FAIL_DEPS" == 1 && "$1" == timeout && "$3" == 105s ]]; then
      shift 3
      exec timeout 0.1s "$@"
    fi
    exec "$@"
  `);
  command("dpkg", `
    test -f "$LOG.pending"
    rm "$LOG.pending"
    echo "recovered packages" >> "$LOG"
  `);
  command("corepack", `
    if [[ "$4" == install-deps ]]; then
      sudo -- sh -c '
        if [ "$FAIL_DEPS" = 1 ]; then
          touch "$LOG.pending"
          exec sleep 30
        fi
        test ! -e "$LOG.pending"
        echo "installed dependencies" >> "$LOG"
      '
      exit
    fi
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
    run: (attempt: "first" | "retry", fail?: "deps" | "download") =>
      spawnSync("bash", [installer, attempt, "self-hosted"], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          LOG: log,
          GITHUB_ENV: envFile,
          RUNNER_TEMP: dir,
          PLAYWRIGHT_BROWSERS_PATH: cache,
          SUDO_UNAVAILABLE: canSudo ? "0" : "1",
          FAIL_DEPS: fail === "deps" ? "1" : "0",
          FAIL_DOWNLOAD: fail === "download" ? "1" : "0",
        },
      }),
  };
}

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(process.platform !== "linux")("CI Chromium install", () => {
  it("uses a fresh browser directory and download temp on retry without touching the old lock", () => {
    const { run, envFile, cache } = fixture();
    expect(run("first", "download").status).toBe(1);
    const retried = run("retry");
    expect(retried.stderr).toBe("");
    expect(retried.status).toBe(0);
    expect(readFileSync(envFile, "utf8")).toContain(`PLAYWRIGHT_BROWSERS_PATH=${dir}/`);
    expect(readFileSync(envFile, "utf8")).not.toContain(`PLAYWRIGHT_BROWSERS_PATH=${cache}`);
    expect(readFileSync(join(cache, "__dirlock"), "utf8")).toBe("");
  });

  it("bounds the elevated install itself and recovers interrupted package configuration on retry", () => {
    const { run, log } = fixture(true);
    expect(run("first", "deps").status).toBe(124);
    expect(run("retry").status).toBe(0);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toEqual(["recovered packages", "installed dependencies", "installed browser"]);
  });
});
