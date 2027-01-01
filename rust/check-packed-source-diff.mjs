import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(join(process.cwd(), "package.json"));
const root = dirname(require.resolve("pomerado/package.json"));
const guardian = join(root, "dist/typescript/src/guardian");
const wasmPath = join(guardian, "source_diff_wasm_bg.wasm");
const gluePath = join(guardian, "source-diff-wasm.cjs");
const modulePath = join(guardian, "unified-diff.js");
const script = fileURLToPath(import.meta.url);
const [, , mode] = process.argv;

if (mode === "trace") {
  const { nodeFileTrace } = require("@vercel/nft");
  const base = process.cwd();
  const { fileList } = await nodeFileTrace([modulePath], { base });
  for (const path of [wasmPath, gluePath]) assert.ok(fileList.has(relative(base, path)), `Trace omitted ${relative(base, path)}`);
  const traced = mkdtempSync(join(tmpdir(), "pomerado-traced-"));
  try {
    for (const file of fileList) {
      const output = join(traced, file);
      mkdirSync(dirname(output), { recursive: true });
      copyFileSync(join(base, file), output);
    }
    execFileSync(process.execPath, [script, "compare", "match", "1"], {
      cwd: traced, stdio: "inherit", env: { ...process.env, POMERADO_SOURCE_DIFF_SHADOW: "1" },
    });
  } finally {
    rmSync(traced, { recursive: true, force: true });
  }
} else if (mode === "compare") {
  const expectedOutcome = process.argv[3];
  const events = [];
  channel("pomerado:source-diff").subscribe((event) => events.push(event));
  let loads = 0;
  WebAssembly.Module = new Proxy(WebAssembly.Module, { construct(target, args) {
    loads++;
    return Reflect.construct(target, args);
  } });
  const { unifiedDiff } = await import(pathToFileURL(modulePath));
  const before = "one\nlast";
  assert.equal(unifiedDiff("source.mjs", before, "one\nnew\n"), [
    "--- a/source.mjs", "+++ b/source.mjs", "@@ -1,2 +1,2 @@", " one", "-last",
    "\\ No newline at end of file", "+new", "",
  ].join("\n"));
  if (expectedOutcome === "off") {
    assert.equal(events.length, 0);
    assert.equal(loads, 0);
  } else {
    assert.equal(events.length, 1);
    assert.deepEqual(Object.keys(events[0]).sort(), ["afterCodeUnits", "beforeCodeUnits", "count", "outcome", "typescriptMs", "wasmMs"]);
    assert.equal(events[0].outcome, expectedOutcome);
    assert.equal(loads, Number(process.argv[4]));
  }
} else if (mode === "limits") {
  const events = [];
  channel("pomerado:source-diff").subscribe((event) => events.push(event));
  let memory;
  WebAssembly.Instance = new Proxy(WebAssembly.Instance, { construct(target, args) {
    const instance = Reflect.construct(target, args);
    memory = instance.exports.memory;
    return instance;
  } });
  const { unifiedDiff } = await import(pathToFileURL(modulePath));
  const large = "x".repeat(256 * 1024);
  const many = "\n".repeat(8192);
  for (const args of [["x".repeat(4097), "a", "b"], ["x", large, large + "y"], ["x", many + "\n", many]]) {
    process.env.POMERADO_SOURCE_DIFF_SHADOW = "0";
    const expected = unifiedDiff(...args);
    process.env.POMERADO_SOURCE_DIFF_SHADOW = "1";
    assert.equal(unifiedDiff(...args), expected);
    assert.equal(events.at(-1)?.outcome, "skipped");
    assert.equal(events.at(-1)?.wasmMs, 0);
    assert.equal(memory, undefined);
  }
  assert.equal(events.length, 3);
  unifiedDiff("x", many, `${many.slice(1)}x`);
  assert.equal(events.at(-1)?.outcome, "match");
  assert.ok(memory instanceof WebAssembly.Memory);
  const pages = memory.buffer.byteLength / 65536;
  assert.equal(memory.grow(256 - pages), pages);
  assert.equal(memory.buffer.byteLength, 16 * 1024 * 1024);
  assert.throws(() => memory.grow(1), RangeError);
} else if (mode === "parity") {
  const { unifiedDiff } = await import(pathToFileURL(modulePath));
  const { diff_source: rustDiff } = require(gluePath);
  const toUnits = (text) => Uint16Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
  const toText = (units) => {
    if (units === undefined) return undefined;
    let output = "";
    for (let start = 0; start < units.length; start += 8192) output += String.fromCharCode(...units.subarray(start, start + 8192));
    return output;
  };
  const path = "src/list\ud800.mjs";
  let compared = 0;
  const compare = (before, after) => {
    compared++;
    assert.ok(toText(rustDiff(toUnits(path), toUnits(before), toUnits(after))) === unifiedDiff(path, before, after),
      `source diff differs on case ${compared}`);
  };
  const numbered = (count) => Array.from({ length: count }, (_, i) => `line ${i + 1}\n`).join("");
  const repeated = (label, size) => Array.from({ length: size }, (_, i) => `${label} ${i}`).join("\n");
  compare("one\ntwo\n", "one\ntwo\n");
  compare(numbered(20), numbered(20).replace("line 10\n", "line ten\n"));
  compare(numbered(40), numbered(40).replace("line 2\n", "line two\n").replace("line 5\n", "line five\n")
    .replace("line 30\n", "line thirty\n"));
  compare("one\ntwo", "one\ntwo\n");
  compare("", "new\n");
  compare(repeated("old", 3000), repeated("new", 3000));
  let fixtureSeed = 7;
  const fixture = (limit) => {
    fixtureSeed = (fixtureSeed * 1103515245 + 12345) % 2147483648;
    return Math.floor((fixtureSeed / 2147483648) * limit);
  };
  const fixtureWords = ["alpha", "beta", "gamma", "delta", "", "  indented"];
  for (let round = 0; round < 300; round++) {
    const before = Array.from({ length: fixture(30) }, () => fixtureWords[fixture(fixtureWords.length)]).join("\n")
      + (fixture(2) === 0 ? "\n" : "");
    const lines = before.split("\n");
    for (let n = fixture(6); n > 0; n--) {
      const at = fixture(lines.length + 1);
      if (fixture(2) === 0) lines.splice(at, 1);
      else lines.splice(at, 0, fixtureWords[fixture(fixtureWords.length)]);
    }
    compare(before, lines.join("\n"));
  }
  let seed = 0x4a138b29;
  const random = (limit) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % limit;
  };
  const words = ["\0", "\r", "", "beta", "beta", "gamma", "👩‍🔧", "\ud800", "\ufffd", "\udfff", "  ", "é", "é"];
  for (let i = 0; i < 10_000; i++) {
    const before = Array.from({ length: random(120) }, () => words[random(words.length)]).join("\n")
      + (random(2) === 0 ? "\n" : "");
    const lines = before.split("\n");
    for (let n = random(23); n > 0; n--) {
      const at = random(lines.length + 1);
      if (random(2) === 0) lines.splice(at, 1);
      else lines.splice(at, 0, words[random(words.length)]);
    }
    compare(before, lines.join("\n"));
  }
  compare("", "");
  compare("\n", "");
  compare("one\n\ntwo\r\n", "one\n\ntwo\n");
  compare("last", "last\n");
  for (const size of [499, 500, 501]) compare(repeated("old", 500), repeated("new", size));
  for (const size of [20, 1200, 4800, 12000]) {
    const rows = Array.from({ length: size }, (_, i) => `const item${i} = readTitle(document, "row-${i} / Café");\n`);
    const before = rows.join("");
    compare(before, before.replace(`"row-${size >> 1} / Café"`, '"new label"'));
    compare(before, rows.map((row, i) => i % 11 === 0 ? row.replace("readTitle", "readLabel") : row).join(""));
  }
  process.stdout.write(`${compared} source diffs matched\n`);
} else {
  assert.equal(mode, undefined);
  const run = (outcome, loads) => execFileSync(process.execPath, [script, "compare", outcome, String(loads)], {
    stdio: "inherit",
    env: { ...process.env, POMERADO_SOURCE_DIFF_SHADOW: outcome === "off" ? "0" : "1" },
  });
  const good = readFileSync(wasmPath);
  run("off", 0);
  run("match", 1);
  try {
    writeFileSync(wasmPath, "not a Wasm module");
    run("unavailable", 1);
    unlinkSync(wasmPath);
    run("off", 0);
    run("unavailable", 0);
  } finally {
    writeFileSync(wasmPath, good);
  }
}
