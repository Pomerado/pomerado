import { Data, Effect } from "effect";
import { expect, it } from "vitest";
import {
  phoneAsFieldTakes,
  readPattern,
  type PhoneFieldRead,
  type PhoneTyping,
} from "../../src/destinations/login-field-formats.js";
import { makeRunSecrets } from "../../src/inputs/secrets.js";
import { makeAutofillValues, typedValues } from "../../src/runtime/autofill-values.js";
import { localSecretBroker } from "../../src/runtime/sign-in-replay.js";

/** A field read with nothing set but `read`. */
const field = (read: Partial<PhoneFieldRead> = {}): PhoneFieldRead => ({
  type: null,
  inputmode: null,
  autocomplete: null,
  pattern: null,
  maxLength: null,
  picker: null,
  ...read,
});
const tel = (read: Partial<PhoneFieldRead> = {}) => field({ type: "tel", ...read });
const digits = (read: Partial<PhoneFieldRead> = {}) => tel({ pattern: "[0-9]*", ...read });
/** A native picker whose choice shows `code`. */
const picker = (code: string | null) => ({ picker: { code } });

const international = "+1 (415) 555-0134";
const national: PhoneTyping = { national: true };
const username: PhoneTyping = { username: true };

it.each<[string, string, PhoneFieldRead | undefined, PhoneTyping, string]>([
  ["a field the host did not read takes the number as saved", international, undefined, {}, international],
  ["a national field the host did not read takes the digits after the calling code, as before", "+44 7700 900123", undefined, national, "7700900123"],
  ["a phone box with no limit takes the number as saved", international, tel(), {}, international],
  ["a digits-only box takes the digits, calling code included", international, digits(), {}, "14155550134"],
  ["a numeric keyboard alone limits nothing", international, field({ inputmode: "numeric" }), {}, international],
  ["a box of eleven characters takes the digits", international, tel({ maxLength: 11 }), {}, "14155550134"],
  ["a box of twelve characters takes the number in international form", international, tel({ maxLength: 12 }), {}, "+14155550134"],
  ["a pattern that wants the plus takes the international form", international, tel({ pattern: "\\+?[0-9]{11,12}" }), {}, "+14155550134"],
  ["a number box takes the digits", "+1 415 555 0134", field({ type: "number" }), {}, "14155550134"],
  ["a number dialed with 00 loses the 00 in a digits-only box", "0044 20 7946 0000", digits(), {}, "442079460000"],
  ["a number saved without its calling code loses only its punctuation", "(415) 555-0134", tel({ maxLength: 10 }), {}, "4155550134"],
  ["a national digits-only box takes the digits of a number saved without its calling code", "(415) 555-0134", digits(), national, "4155550134"],
  ["a national box that fits keeps the national digits", "+44 7700 900123", tel({ maxLength: 10 }), national, "7700900123"],
  ["a national box with no limit keeps a number saved without its calling code as saved", "(415) 555-0134", tel(), national, "(415) 555-0134"],
  ["no digit of a number saved without its calling code is dropped", "14155550134", tel({ maxLength: 10 }), {}, "14155550134"],
  ["a box no form fits takes the number as saved", international, tel({ maxLength: 8 }), {}, international],
  // With no picker the host reads, a custom picker may show another country, so the calling
  // code stays: a box that fits only the local number is left to the read-back and the national
  // format.
  ["a box of ten characters with no picker keeps the calling code", international, tel({ maxLength: 10 }), {}, international],
  ["a pattern that fits only the local number with no picker keeps the calling code", international, tel({ pattern: "[0-9]{10}" }), {}, international],
  ["a number dialed with 00 keeps its calling code in a local box with no picker", "0044 20 7946 0000", tel({ pattern: "\\d{10}" }), {}, "0044 20 7946 0000"],
  ["a picker that shows the number's calling code takes the local number", international, tel(picker("1")), {}, "4155550134"],
  ["a picker that shows the number's calling code takes the local number in a ten-digit box", international, tel({ pattern: "[0-9]{10}", ...picker("1") }), {}, "4155550134"],
  ["a picker that shows another calling code never has the number's dropped", international, tel({ maxLength: 10, ...picker("7") }), {}, international],
  ["a picker that shows another calling code leaves the number as saved", international, digits(picker("7")), {}, international],
  ["a picker leaves a number saved without its calling code to the field's own limits", "(415) 555-0134", digits(picker("7")), {}, "4155550134"],
  ["a picker that shows no calling code never has the number's dropped", international, tel({ maxLength: 10, ...picker(null) }), {}, international],
  ["a pattern the host can't read counts as none", international, tel({ pattern: "[" }), {}, international],
  ["a username that starts with 00 keeps it", "0012 345 678 901", digits(), username, "0012345678901"],
  ["a username with its calling code takes the local number beside a picker showing it", international, tel({ maxLength: 10, ...picker("1") }), username, "4155550134"],
])("%s", (_, number, read, typing, typed) => {
  expect(phoneAsFieldTakes(number, read, typing)).toBe(typed);
});

it.each([
  ["[0-9]{10}", true],
  ["\\+?[0-9]{11,12}", true],
  ["^\\d{3}-\\d{3}-\\d{4}$", true],
  ["[\\d]+", true],
  ["(\\d+)+", false],
  ["[0-9]{3}|[0-9]{10}", false],
  ["[0-9]*[0-9]*", false],
  ["[a-z0-9]+", false],
])("reads the pattern %s only when it is plain digits and quantifiers: %s", (pattern, read) => {
  expect(readPattern(pattern) !== undefined).toBe(read);
});

it("never runs a page's pattern, so one written to backtrack can't stall the host", () => {
  // Each would backtrack for seconds to hours in a regular expression engine over a number's
  // forms. The first two are outside what the host reads, so they count as no pattern; the
  // third is read and matched place by place.
  const unread = `${"\\d*".repeat(12)}z`;
  const openEnded = `${"\\d*".repeat(12)}\\+`;
  const bounded = `${"\\d{0,32}".repeat(23)}\\+`;
  expect(readPattern(unread)).toBeUndefined();
  expect(readPattern(openEnded)).toBeUndefined();
  expect(readPattern(bounded)).toBeDefined();
  for (const pattern of [unread, openEnded, bounded])
    expect(phoneAsFieldTakes("+1 4155550134 4155550134", tel({ pattern }))).toBe(
      "+1 4155550134 4155550134",
    );
});

it("types each phone number as its inspected field takes it, and every other value as given", () => {
  const step = {
    fields: [
      { selector: "#email", slot: "email" as const },
      { selector: "#phone", slot: "phone" as const },
      { selector: "#user", slot: "username" as const },
    ],
  };
  const values = ["someone@example.test", international, "+1 415 555 0134"];
  const box = tel({ maxLength: 10, ...picker("1") });
  expect(typedValues(step, values, { phoneFields: [null, box, box] })).toEqual([
    "someone@example.test",
    "4155550134",
    "4155550134",
  ]);
  // Without the inspection, as a host on an older core calls it, every value goes in as given.
  expect(typedValues(step, values)).toEqual(values);
});

it("types a username as a phone number only in a field that says it takes one", () => {
  const step = { fields: [{ selector: "#user", slot: "username" as const }] };
  const short = (read: Partial<PhoneFieldRead>) => ({
    phoneFields: [field({ maxLength: 11, ...read })],
  });
  expect(typedValues(step, [international], short({ type: "tel" }))).toEqual(["14155550134"]);
  expect(typedValues(step, [international], short({ autocomplete: "username tel" }))).toEqual([
    "14155550134",
  ]);
  expect(typedValues(step, [international], short({ type: "text" }))).toEqual([international]);
  expect(typedValues(step, ["synthetic-user"], short({ type: "tel" }))).toEqual(["synthetic-user"]);
});

class UnavailableValue extends Data.TaggedError("UnavailableValue")<{
  readonly operation: string;
}> {}

it.each([
  ["a saved phone", "phone" as const, { username: "synthetic-user", phone: international }],
  ["a username that is a phone number", "username" as const, { username: international }],
])("masks %s in each form the host may type it in", async (_, slot, credentials) => {
  const secrets = makeRunSecrets();
  const autofill = makeAutofillValues({
    broker: localSecretBroker(secrets),
    unavailable: (operation) => new UnavailableValue({ operation }),
    site: "example.test",
    given: { current: {} },
  });
  const step = { fields: [{ selector: "#phone", slot }] };
  const filled = await Effect.runPromise(
    autofill.valuesFor(step, {
      credentials: { ...credentials, password: "synthetic-password" },
      ask: () => Effect.dieMessage("The owner was asked"),
    }),
  );
  if (!("values" in filled)) throw new Error("No values");
  // The host registers the saved login itself; the forms the field may take are core's to mask.
  for (const read of [tel({ maxLength: 10, ...picker("1") }), tel({ maxLength: 11 }), tel({ maxLength: 12 })]) {
    const [typed = ""] = typedValues(filled.step, filled.values, { phoneFields: [read] });
    expect(typed).not.toBe(international);
    expect(secrets.redact(`A code was sent to ${typed}.`)).toBe("A code was sent to [private].");
  }
});

it("masks a national field's digits for a saved phone", async () => {
  const secrets = makeRunSecrets();
  const autofill = makeAutofillValues({
    broker: localSecretBroker(secrets),
    unavailable: (operation) => new UnavailableValue({ operation }),
    site: "example.test",
    given: { current: {} },
  });
  const step = { fields: [{ selector: "#phone", slot: "phone" as const, format: "national" as const }] };
  const filled = await Effect.runPromise(
    autofill.valuesFor(step, {
      credentials: { username: "synthetic-user", phone: "+44 7700 900123", password: "synthetic-password" },
      ask: () => Effect.dieMessage("The owner was asked"),
    }),
  );
  if (!("values" in filled)) throw new Error("No values");
  expect(typedValues(filled.step, filled.values)).toEqual(["7700900123"]);
  expect(secrets.redact("Sent to 7700900123")).toBe("Sent to [private]");
});
