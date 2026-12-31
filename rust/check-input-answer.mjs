import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkBoundedContractWasm } from "./check-contract-wasm.mjs";

const [wasmPath, ...pins] = process.argv.slice(2);
const current = await import("../dist/typescript/src/runtime/input-request.js");
const { Schema } = await import("effect");
const request = (questions) => ({
  id: "11111111-1111-4111-8111-111111111111",
  source: "system",
  questions,
});
const question = (id, type, fields = {}) => ({ id, type, prompt: "Example question", ...fields });
const options = [{ id: "blue", label: "Blue sky", maskedLabel: "Blue" }, { id: "green", label: "Gréen leaves" }];
const choice = question("item", "choice", { options, allowOther: true, allowNote: true });
const multi = question("items", "multi_choice", { options, minSelections: 1, maxSelections: 2, allowOther: true, allowNote: true });
const text = question("code", "text");
const secret = question("value", "secret", { secretKind: "private_text" });
const wasm = checkBoundedContractWasm(wasmPath, "check_input_answer", JSON.stringify({
  version: "0.4.0-canary.1615", request: request([text]), answers: { code: "example" },
}));
const confirm = question("confirm", "confirm");
const credential = question("login", "credential", {
  fields: "username_password", reason: "missing_credentials", allowSave: true, siteOrigin: "https://example.org",
});
const withAnswers = (questions, answerList) => answerList.map((answers) => ({ request: request(questions), answers }));
const defaultCases = [
  ...withAnswers([text, confirm], [
    null, [], "text", {}, { code: null }, { code: "text", confirm: { confirmed: false } },
    { code: "text", confirm: { confirmed: true, other: false } },
    { code: "text", confirm: { confirmed: true, text: "" } },
    { z: 1, a: 2 }, { "bad-id": 1, z: 2 }, JSON.parse('{"__proto__":null}'),
  ]),
  ...withAnswers([{ ...text, maxLength: 2 }], [{ code: "🌱" }, { code: "🌱x" }, { code: "" }]),
  ...withAnswers([secret], [{ value: "🌱".repeat(8192) }, { value: "🌱".repeat(8193) }, { value: 12 }]),
  ...withAnswers([choice], [
    { item: "blue" }, { item: "unknown" }, { item: { other: "GREEN\uFEFFleaves" } },
    { item: { other: " blue (Blue) " } }, { item: { other: "\u0085Blue" } },
    { item: { other: "blue" } }, { item: { other: "blüe" } },
    { item: { option: "blue", note: "a note" } }, { item: { option: "blue", other: "wrong" } },
    { item: { other: "Blue\u00A0sky" } }, { item: { option: "blue" } }, { item: { option: "blue", note: null } },
  ]),
  ...withAnswers([{ ...choice, allowNote: false, allowOther: false }], [
    { item: { option: "green", note: "x" } }, { item: { other: "Blue" } }, { item: { option: "unknown", note: "x" } },
  ]),
  ...withAnswers([multi], [
    { items: ["blue", "green"] }, { items: ["blue", "blue"] }, { items: ["not_offered"] },
    { items: { options: [] } }, { items: { options: [], other: "own" } },
    { items: { options: ["blue", "green"], other: "own", note: "x" } },
    { items: { options: ["green"], extra: true } },
  ]),
  ...withAnswers([credential], [
    { login: { username: "example", password: "example", saveLogin: true } },
    { login: { username: "example", saveLogin: false } },
    { login: { username: "example", saveLogin: true } },
    { login: { saveLogin: false } },
    { login: { username: "example", identifierKind: "phone", saveLogin: false } },
    { login: { username: "example", saveLogin: false, extra: "test" } },
    { login: { declined: "public_only", saveLogin: false } },
  ]),
  ...withAnswers([{ ...credential, fields: "password", allowSave: false }], [
    { login: { username: "example", password: "example", saveLogin: false } },
    { login: { password: "example", saveLogin: true } },
    { login: { password: "example", saveLogin: false } },
  ]),
  ...withAnswers([{ ...credential, currentStep: { identifierKinds: ["phone"], password: false } }], [
    { login: { username: "example", saveLogin: false } },
    { login: { username: "example", identifierKind: "username", saveLogin: false } },
    { login: { username: "example", password: "example", saveLogin: false } },
  ]),
];
const declineCases = withAnswers([{ ...credential, allowDecline: true }], [
  { login: { declined: "public_only", saveLogin: false } },
  { login: { declined: "no_account", saveLogin: true } },
  { login: { declined: "no_account", username: "example", saveLogin: false } },
]);
const currentCases = [
  ...withAnswers([{ ...text, optional: true }, confirm], [{ confirm: { confirmed: true } }, {}, { code: null }]),
  ...withAnswers([{ ...secret, allowDecline: true }, text], [
    { value: { declined: true } }, { value: { declined: true, extra: false } }, { code: "x" },
  ]),
  ...withAnswers([question("handle", "file")], [{ handle: "upload" }, { handle: "a".repeat(2049) }, {}]),
  ...withAnswers(
    [question("handoff", "browser_handoff", { show_inputs: [] })],
    [{ handoff: { done: true } }, { handoff: { done: false } }],
  ),
];

const mixedCases = [];
for (const code of [undefined, null, "", "🌱", "🌱x"]) {
  for (const item of [undefined, "blue", { option: "green" }, { other: "  GREEN leaves  " }, { other: "custom" }]) {
    for (const confirmation of [undefined, { confirmed: true }, { confirmed: true, text: "" }]) {
      for (const extra of [{}, { unmatched: true }, { "not-valid": true }]) {
        mixedCases.push({
          request: request([{ ...text, maxLength: 2 }, choice, { ...confirm, followUp: { prompt: "Example follow-up" } }]),
          answers: JSON.parse(JSON.stringify({ code, item, confirm: confirmation, ...extra })),
        });
      }
    }
  }
}

const targets = [{ module: current, version: "0.4.0-canary.1615", label: "current" }];
for (const pin of pins) {
  const [version, path] = pin.split("=", 2);
  targets.push({ module: await import(pathToFileURL(path)), version, label: version });
}
const unknownVersion = JSON.stringify({ version: "0.4.0-canary.0", request: request([text]), answers: {} });
assert.throws(() => wasm(unknownVersion),
  { message: "Unsupported input-answer contract version" });
const nonScalarJson = '{"version":"0.4.0-canary.1615","request":{"questions":[]},"answers":{"code":"\\ud800"}}';
assert.throws(() => wasm(nonScalarJson), { message: "Invalid input-answer wire value" });
const inputs = [];
const expected = [];
for (const { module, version, label } of targets) {
  const cases = [...defaultCases, ...declineCases, ...mixedCases, ...currentCases];
  let checked = 0;
  let accepted = 0;
  for (const [index, { request, answers }] of cases.entries()) {
    const decode = Schema.decodeUnknownEither(module.InputRequest);
    const decoded = decode(request);
    if (decoded._tag === "Left") {
      assert.ok(label !== "current" && index >= cases.length - currentCases.length, `${label} rejected request fixture ${index}`);
      continue;
    }
    const encoded = Schema.encodeSync(module.InputRequest)(decoded.right);
    const roundTrip = JSON.parse(JSON.stringify(encoded));
    const normalized = Schema.decodeUnknownSync(module.InputRequest)(roundTrip);
    const probe = module.validateAnswer(normalized, answers);
    const decision = probe._tag === "Right"
      ? { accepted: probe.right }
      : { refused: { reason: probe.left.reason, questionId: probe.left.questionId, message: probe.left.message } };
    accepted += Number(probe._tag === "Right");
    const input = JSON.stringify({ version, request: normalized, answers });
    assert.deepEqual(JSON.parse(wasm(input)), JSON.parse(JSON.stringify(decision)), `${label} WebAssembly case ${index}`);
    checked++;
    inputs.push(input);
    expected.push({ decision: JSON.parse(JSON.stringify(decision)), label, index });
  }
  process.stdout.write(`${label}: ${checked} whole-answer decisions matched via WebAssembly (${accepted} accepted, ${checked - accepted} refused)\n`);
}

const native = execFileSync("cargo", ["run", "--quiet", "--locked", "-p", "input-answer-contract", "--example", "check"], {
  cwd: fileURLToPath(new URL(".", import.meta.url)),
  encoding: "utf8",
  input: `${inputs.join("\n")}\n`,
  maxBuffer: 8 * 1024 * 1024,
}).trimEnd().split("\n");
assert.equal(native.length, expected.length);
for (const [i, { decision, label, index }] of expected.entries())
  assert.deepEqual(JSON.parse(native[i]), decision, `${label} native case ${index}`);
process.stdout.write(`${native.length} decisions also matched via native Rust\n`);
