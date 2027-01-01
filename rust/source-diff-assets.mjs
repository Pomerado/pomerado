import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rust = fileURLToPath(new URL(".", import.meta.url));
const tracked = fileURLToPath(new URL("../third-party/source-diff/", import.meta.url));
const dist = fileURLToPath(new URL("../dist/typescript/src/guardian/", import.meta.url));
const assets = [
  ["source_diff_wasm.js", "source-diff-wasm.cjs", "bindings-sha256"],
  ["source_diff_wasm_bg.wasm", "source_diff_wasm_bg.wasm", "wasm-sha256"],
];
const [, , mode, outputs] = process.argv;
if (mode === "copy") {
  mkdirSync(dist, { recursive: true });
  for (const [, filename] of assets) copyFileSync(join(tracked, filename), join(dist, filename));
} else if (mode === "verify" || mode === "regenerate") {
  const bindgen = process.env["WASM_BINDGEN"] ?? "wasm-bindgen";
  const version = execFileSync(bindgen, ["--version"], { encoding: "utf8" }).trim();
  if (version !== "wasm-bindgen 0.2.114") throw new Error("Expected wasm-bindgen 0.2.114");
  const build = mkdtempSync(join(tmpdir(), "pomerado-source-diff-"));
  try {
    execFileSync("cargo", ["build", "--locked", "--release", "--target", "wasm32-unknown-unknown",
      "--target-dir", build, "-p", "source-diff-wasm"], {
      cwd: rust, stdio: "inherit", env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: [
        `--remap-path-prefix=${rust}=/src`,
        `--remap-path-prefix=${process.env["CARGO_HOME"] ?? join(homedir(), ".cargo")}=/cargo`,
        "-Clink-arg=--max-memory=16777216",
      ].join("\x1f") },
    });
    execFileSync(bindgen, ["--target", "nodejs", "--no-typescript", "--out-dir", build,
      join(build, "wasm32-unknown-unknown/release/source_diff_wasm.wasm")], { stdio: "inherit" });
    const verified = [];
    for (const [generated, filename, output] of assets) {
      const fresh = join(build, generated);
      const committed = join(tracked, filename);
      if (mode === "regenerate") {
        copyFileSync(fresh, committed);
        continue;
      }
      const bytes = readFileSync(fresh);
      if (!bytes.equals(readFileSync(committed))) {
        throw new Error(`${filename} does not match its locked sources; regenerate the source-diff assets`);
      }
      verified.push(`${output}=${createHash("sha256").update(bytes).digest("hex")}\n`);
    }
    if (mode === "verify" && outputs !== undefined) appendFileSync(outputs, verified.join(""));
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
} else {
  throw new Error("Expected copy, verify, or regenerate");
}
