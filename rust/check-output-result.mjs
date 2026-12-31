import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect, JSONSchema, Schema } from "effect";
import { checkBoundedContractWasm } from "./check-contract-wasm.mjs";

const [wasmPath, ...pins] = process.argv.slice(2);
const wasm = checkBoundedContractWasm(wasmPath, "check_output_result", JSON.stringify({
  version: "0.4.0-canary.1615", kind: "facts", outputSchema: {},
}));
const base = new URL("../dist/typescript/src/", import.meta.url);
const load = async (version, directory) => ({
  version,
  cases: await import(new URL("standalone/run-report.js", directory)),
  facts: await import(new URL("runtime/run-outcome.js", directory)),
  validate: (await import(new URL("runtime/kernel-operation-validation.js", directory))).validateKernelOperationOutput,
});
const targets = [await load("0.4.0-canary.1615", base)];
for (const pin of pins) {
  const [version, path] = pin.split("=", 2);
  targets.push(await load(version, pathToFileURL(`${path}/`)));
}

const receipt = (await import(new URL("runtime/operation.js", base))).orderPlacedReceiptUnreadable;
const missing = Schema.Struct({
  key: Schema.String,
  part: Schema.optional(Schema.String),
  cause: Schema.Literal("site", "read"),
  reason: Schema.String,
});
const partialShape = Schema.Struct({
  records: Schema.Array(Schema.Struct({ id: Schema.String, detail: Schema.NullOr(Schema.String) })),
  missing: Schema.Array(missing),
});
const partial = {
  records: [{ id: "example", detail: null }],
  missing: [{ key: "example", part: "detail", cause: "read", reason: "Could not read this detail." }],
};
const placed = Schema.Struct({ status: Schema.Literal("placed"), order_id: Schema.String });
const refusal = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.Literal("limit", "not_found") });
const refused = { status: "refused", reason: "limit" };
const writeShape = Schema.Union(placed, refusal, Schema.Struct({
  status: Schema.Literal(receipt.status), message: Schema.Literal(receipt.message),
}));
const schema = (shape) => JSONSchema.make(shape);
const partialSchema = schema(partialShape);
const writeSchema = schema(writeShape);
const success = { status: "placed", order_id: "example" };
const refs = {
  anyOf: [{ $ref: "#/$defs/ok" }, { allOf: [{ $ref: "#/$defs/no" }] }],
  $defs: { ok: schema(placed), no: schema(refusal) },
};
const recursive = {
  anyOf: [schema(placed), { ...schema(refusal), properties: { ...schema(refusal).properties, data: { $ref: "#/$defs/node" } } }],
  $defs: { node: { properties: { children: { items: { $ref: "#/$defs/node" } } } } },
};
const ambiguous = { anyOf: [schema(refusal), { type: "object", properties: { status: { type: "string" } } }] };
const patterned = (pattern) => ({ anyOf: [schema(refusal), { type: "object", properties: { status: { type: "string", pattern } } }] });
const factsCases = [
  {}, false, writeSchema, partialSchema, refs, recursive, ambiguous,
  patterned("^(?!refused$).+$"), patterned(".+"), patterned("^(?!refused$)\\-?.+$"),
  { anyOf: [schema(placed), { $ref: "#/$defs/missing" }] },
  { anyOf: [schema(placed), { properties: { status: { const: "refused" }, reason: { const: "Not_valid" } }, required: ["status", "reason"] }] },
  { anyOf: [schema(placed), { description: "Alternative", oneOf: [schema(refusal), schema(refusal)] }] },
  { anyOf: [schema(placed), { $ref: "#/$defs/ref~1usal" }], $defs: { "ref/usal": schema(refusal) } },
  { anyOf: [{ $ref: "#/$defs/shape", properties: { status: { const: "refused" } } }, schema(placed)], $defs: { shape: schema(refusal) } },
];
const tagged = Schema.Union(placed, Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }));
const wide = Schema.Struct(Object.fromEntries(Array.from({ length: 23 }, (_, i) => [`field_${i}`, Schema.String])));
const shapeCases = [
  [partialShape, partial], [partialShape, { ...partial, extra: "ignored" }],
  [partialShape, { records: [{ id: 3, detail: true }, { detail: null }], missing: [{ key: "x", cause: "unknown" }] }],
  [partialShape, null], [partialShape, []],
  [partialShape, { records: [], missing: [{ key: "example", cause: "site", reason: "Not available." }] }],
  [tagged, { status: "unknown" }], [tagged, {}], [tagged, { status: "refused" }],
  [tagged, { ...success, extra: "ignored" }], [wide, {}],
  [Schema.Struct({ "signed amount": Schema.Number, "field[77]": Schema.Boolean }), {}],
  [Schema.Struct({ status: Schema.Literal(receipt.status), message: Schema.Literal(receipt.message) }), receipt],
];
const result = (output, outputSchema, evidence = {}) => ({
  output, schemas: { input: {}, output: outputSchema }, effect: "not_sent", commits: [], ...evidence,
});
const ok = (output, outputSchema) => Schema.is(outputSchema)(output);
assert.equal(ok(partial, partialShape), true);
const badPartial = { ...partial, missing: [{ ...partial.missing[0], cause: "guess" }] };
assert.equal(ok(badPartial, partialShape), false);
const resultCases = [
  { result: result(partial, partialSchema) },
  { result: result(badPartial, partialSchema, { outputDrift: true }) },
  { result: result(badPartial, partialSchema, { outputDrift: true }), unanswered: true },
];
for (const [output, outputSchema] of [[success, writeSchema], [refused, writeSchema], [refused, ambiguous], [receipt, writeSchema]]) {
  for (const effect of ["not_sent", "possible", "verified"]) {
    for (const confirmation of [undefined, "readback"]) {
      for (const commits of [
        [], [{ name: "save", state: "not_sent" }], [{ name: "save", state: "sent" }],
        [{ name: "setting", state: "confirmed", setting: true }, { name: "save", state: "not_sent" }],
        [{ name: "first", state: "confirmed" }, { name: "save", state: "not_sent" }],
      ]) {
        for (const write of [undefined, { confirmation: "message" }, { confirmation: "unverifiable" }, { confirmation: "readback", optional: ["save"] }]) {
          resultCases.push({ declared: "write", result: result(output, outputSchema, { effect, confirmation, commits, write }) });
        }
      }
    }
  }
}
for (const effect of ["not_sent", "possible", "verified"]) {
  for (const unanswered of [false, true]) {
    resultCases.push({
      declared: "write", unanswered, result: result({ status: "placed" }, writeSchema, {
        effect, confirmation: "readback", outputDrift: true, commits: [{ name: "save", state: "not_sent" }],
      }),
    });
  }
}

const inputs = [];
const expected = [];
const capture = (input, decision, label) => {
  const text = JSON.stringify(input);
  const normalized = JSON.parse(JSON.stringify(decision));
  assert.deepEqual(JSON.parse(wasm(text)), normalized, label);
  inputs.push(text);
  expected.push({ decision: normalized, label });
};
for (const { version, cases, facts, validate } of targets) {
  for (const [index, outputSchema] of factsCases.entries()) {
    capture({ version, kind: "facts", outputSchema }, {
      declaredRefusalReasons: facts.declaredRefusalReasons === undefined ? undefined : [...facts.declaredRefusalReasons(outputSchema)],
      unreadableRefusal: facts.unreadableRefusal?.(outputSchema),
    }, `${version} schema facts ${index}`);
  }
  for (const [index, [shape, output]] of shapeCases.entries()) {
    const answer = Effect.runSync(Effect.either(validate({ name: "example", output: shape }, output)));
    capture({ version, kind: "shape", shape: schema(shape), output }, answer._tag === "Right"
      ? { accepted: answer.right }
      : { refused: { issues: answer.left.issues, more: answer.left.moreIssues, message: answer.left.message } },
    `${version} portable output shape ${index}`);
  }
  for (const [index, item] of resultCases.entries()) {
    const answer = Effect.runSync(Effect.either(cases.returnedRun(item.declared, item.result, item.unanswered)));
    const decision = answer._tag === "Right"
      ? { accepted: { output: answer.right } }
      : { refused: { outcome: answer.left.outcome, message: answer.left.message, unconfirmed: answer.left.unconfirmed } };
    capture({ version, kind: "result", ...item }, decision, `${version} whole result ${index}`);
  }
}
assert.throws(() => wasm(JSON.stringify({ version: "0.4.0-canary.0", kind: "facts", outputSchema: {} })),
  { message: "Unsupported output contract version" });
assert.throws(() => wasm(JSON.stringify({
  version: "0.4.0-canary.1615", kind: "shape", output: "example",
  shape: schema(Schema.String.pipe(Schema.pattern(/^example$/))),
})), { message: "The declared output schema needs the host" });
assert.throws(() => wasm(JSON.stringify({
  version: "0.4.0-canary.1615", kind: "facts", outputSchema: patterned("a{190}"),
})), { message: "The output status pattern needs the host" });
assert.throws(() => wasm('{"version":"0.4.0-canary.1615","kind":"shape","shape":{},"output":"\\ud800"}'),
  { message: "Invalid output-result wire value" });
const native = execFileSync("cargo", ["run", "--quiet", "--locked", "-p", "output-result-contract", "--example", "check_output_result"], {
  cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8",
  input: `${inputs.join("\n")}\n`,
  maxBuffer: 16 * 1024 * 1024,
}).trimEnd().split("\n");
assert.equal(native.length, expected.length);
for (const [i, { decision, label }] of expected.entries()) assert.deepEqual(JSON.parse(native[i]), decision, label);
process.stdout.write(`${native.length} output decisions or schema facts matched in native Rust and WebAssembly (${targets.length} targets)\n`);
