import { expect, it } from "vitest";
import {
  phoneAsFieldTakes,
  type PhoneFieldRead,
} from "../../src/destinations/login-field-formats.js";
import { typedValues } from "../../src/runtime/autofill-values.js";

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
const numeric = (read: Partial<PhoneFieldRead> = {}) => field({ inputmode: "numeric", ...read });

const international = "+1 (415) 555-0134";

it.each<[string, string, PhoneFieldRead | undefined, boolean, string]>([
  ["a field the host did not read takes the number as saved", international, undefined, false, international],
  ["a national field the host did not read takes the digits after the calling code, as before", "+44 7700 900123", undefined, true, "7700900123"],
  ["a phone box with no limit takes the number as saved", international, tel(), false, international],
  ["a digits-only box takes the digits, calling code included", international, numeric({ pattern: "[0-9]*" }), false, "14155550134"],
  ["a box whose pattern fits only the local number takes it", international, numeric({ pattern: "[0-9]{10}" }), false, "4155550134"],
  ["a box of ten characters takes the local number", international, tel({ maxLength: 10 }), false, "4155550134"],
  ["a box of eleven characters takes the digits", international, tel({ maxLength: 11 }), false, "14155550134"],
  ["a box of twelve characters takes the number in international form", international, tel({ maxLength: 12 }), false, "+14155550134"],
  ["a pattern that wants the plus takes the international form", international, tel({ pattern: "\\+?[0-9]{11,12}" }), false, "+14155550134"],
  ["a number box takes the digits", "+1 415 555 0134", field({ type: "number" }), false, "14155550134"],
  ["a number dialed with 00 drops it with its calling code", "0044 20 7946 0000", tel({ pattern: "\\d{10}" }), false, "2079460000"],
  ["a number saved without its calling code loses only its punctuation", "(415) 555-0134", tel({ maxLength: 10 }), false, "4155550134"],
  ["a national digits-only box takes the digits of a number saved without its calling code", "(415) 555-0134", numeric(), true, "4155550134"],
  ["a national box that fits keeps the national digits", "+44 7700 900123", tel({ maxLength: 10 }), true, "7700900123"],
  ["a national box with no limit keeps a number saved without its calling code as saved", "(415) 555-0134", tel(), true, "(415) 555-0134"],
  ["no digit of a number saved without its calling code is dropped", "14155550134", tel({ maxLength: 10 }), false, "14155550134"],
  ["a box no form fits takes the number as saved", international, tel({ maxLength: 8 }), false, international],
  ["a pattern the browser would not compile counts as none", international, tel({ pattern: "[" }), false, international],
  ["a picker that shows the number's calling code takes the local number", international, tel({ picker: { code: "1" } }), false, "4155550134"],
  ["a picker that shows another calling code never has the number's dropped", international, tel({ maxLength: 10, picker: { code: "7" } }), false, international],
  ["a picker that shows another calling code leaves the number as saved", international, numeric({ picker: { code: "7" } }), false, international],
  ["a picker leaves a number saved without its calling code to the field's own limits", "(415) 555-0134", numeric({ picker: { code: "7" } }), false, "4155550134"],
  ["a picker that shows no calling code never has the number's dropped", international, tel({ maxLength: 10, picker: { code: null } }), false, international],
])("%s", (_, number, read, national, typed) => {
  expect(phoneAsFieldTakes(number, read, national)).toBe(typed);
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
  const box = tel({ maxLength: 10, inputmode: "numeric" });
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
  const short = (read: Partial<PhoneFieldRead>) => ({ phoneFields: [field({ maxLength: 10, ...read })] });
  expect(typedValues(step, [international], short({ type: "tel" }))).toEqual(["4155550134"]);
  expect(typedValues(step, [international], short({ autocomplete: "username tel" }))).toEqual([
    "4155550134",
  ]);
  expect(typedValues(step, [international], short({ type: "text" }))).toEqual([international]);
  expect(typedValues(step, ["synthetic-user"], short({ type: "tel" }))).toEqual(["synthetic-user"]);
});
