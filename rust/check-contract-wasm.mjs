import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { boundedContractWasm } from "./contract-wasm.mjs";

export function checkBoundedContractWasm(wasmPath, exportName, input) {
  const require = createRequire(import.meta.url);
  const bindings = fileURLToPath(new URL(wasmPath, pathToFileURL(`${process.cwd()}/`)));
  const wasm = boundedContractWasm(() => require(bindings)[exportName]);
  let memory;
  const Instance = WebAssembly.Instance;
  WebAssembly.Instance = new Proxy(Instance, { construct(target, args) {
    const instance = Reflect.construct(target, args);
    memory = instance.exports.memory;
    return instance;
  } });
  try {
    for (const oversized of [
      " ".repeat(512 * 1024 + 1),
      "\n".repeat(16 * 1024 + 1),
    ]) {
      assert.throws(() => wasm(oversized), { name: "RangeError", message: "Contract input exceeds the WebAssembly budget" });
      assert.equal(memory, undefined);
    }
    const result = wasm(input);
    assert.equal(wasm(input.padEnd(512 * 1024)), result);
    assert.equal(wasm("\n".repeat(16 * 1024 - 1) + input), result);
    assert.ok(memory instanceof WebAssembly.Memory);
    assert.throws(() => memory.grow(257 - memory.buffer.byteLength / 65536), RangeError);
  } finally {
    WebAssembly.Instance = Instance;
  }
  return wasm;
}
