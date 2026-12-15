import { Schema } from "effect";
import { formatDate } from "../browser/form-controls.js";
import { DateOfBirthFormat } from "./autofill-contracts.js";

/** A date of birth an owner typed, year first, as the ISO date a record keeps; undefined if none. */
export const parseDateOfBirth = (value: string): string | undefined => {
  const parts = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*$/u.exec(value);
  if (parts === null) return undefined;
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return undefined;
  return date.toISOString().slice(0, 10);
};
/** The formats that write the whole date, rather than one part of a split date. */
const wholeDates = DateOfBirthFormat.literals.filter(
  (format) => format.includes("Y") && format.includes("M") && format.includes("D"),
);
/**
 * An ISO date of birth in each whole-date layout a page may show it in, which masking registers;
 * never one part alone, such as a month's "4", which is no secret to mask everywhere.
 */
export const wholeDateLayouts = (iso: string) =>
  parseDateOfBirth(iso) === undefined
    ? []
    : [...new Set(wholeDates.map((format) => formatDate(iso, format)))];

/** The country calling codes one or two digits long; every other code is three. */
const shortCallingCodes = new Set([
  ...["1", "7", "20", "27", "30", "31", "32", "33", "34", "36", "39"],
  ...["40", "41", "43", "44", "45", "46", "47", "48", "49"],
  ...["51", "52", "53", "54", "55", "56", "57", "58"],
  ...["60", "61", "62", "63", "64", "65", "66", "81", "82", "84", "86"],
  ...["90", "91", "92", "93", "94", "95", "98"],
]);

/** A phone number written in international form: its digits after the `+` or `00`. */
const internationalDigits = (number: string) => {
  const written = number.trim();
  const lead = /^(?:\+|00)/u.exec(written)?.[0];
  return lead === undefined ? undefined : written.slice(lead.length).replaceAll(/[^0-9]/gu, "");
};

/**
 * A phone number's country calling code, digits only, when the number is written in international
 * form, after `+` or `00`; undefined for a number written another way, which does not say it.
 */
export const callingCode = (number: string) => {
  const digits = internationalDigits(number);
  if (digits === undefined || digits.length < 4 || digits.startsWith("0")) return undefined;
  const short = [digits.slice(0, 1), digits.slice(0, 2)].find((code) => shortCallingCodes.has(code));
  return short ?? digits.slice(0, 3);
};

/**
 * A phone number as a field that takes only the local number takes it (`PhoneFormat` `national`):
 * the digits after its country calling code (`callingCode`). Undefined for a number that does not
 * say its calling code, such as one saved without `+` or `00`, which the host types as saved.
 */
export const nationalDigits = (number: string) => {
  const code = callingCode(number);
  return code === undefined ? undefined : internationalDigits(number)?.slice(code.length);
};

/**
 * What the host read of a live field a phone number may go into, as it inspected the screen,
 * before anything was typed: its markup's own attributes, lower case and trimmed, its `pattern` as
 * written, its `maxLength` when it sets one, and `picker`, a separate country calling code picker
 * in its form, with the calling code its choice shows, digits only, or null when it shows none.
 * Never a value. Inspection-only, never a recipe value.
 */
export const PhoneFieldRead = Schema.Struct({
  type: Schema.NullOr(Schema.String),
  inputmode: Schema.NullOr(Schema.String),
  autocomplete: Schema.NullOr(Schema.String),
  pattern: Schema.NullOr(Schema.String),
  maxLength: Schema.NullOr(Schema.Number),
  picker: Schema.NullOr(Schema.Struct({ code: Schema.NullOr(Schema.String) })),
});
export type PhoneFieldRead = typeof PhoneFieldRead.Type;

/** The longest `pattern` the host tests a phone number against; a longer one counts as none. */
const longestPattern = 256;
/**
 * The longest text the host tests against a page's `pattern`, which a page may write to backtrack
 * for long; a longer one fits no field with a pattern. A number has at most 15 digits.
 */
const longestPatternText = 20;

/**
 * Whether a text fits the field: within its `maxLength`, digits only where the field takes nothing
 * else (`type="number"`, or `inputmode="numeric"`, whose keyboard has no `+`), and matching its
 * `pattern` whole, as the browser checks it. A pattern the browser would not compile counts as
 * none, as the browser ignores it, and a text over `longestPatternText` matches no pattern.
 */
const fitsField = (field: PhoneFieldRead) => {
  let pattern: RegExp | undefined;
  if (field.pattern !== null && field.pattern.length <= longestPattern)
    try {
      pattern = new RegExp(`^(?:${field.pattern})$`, "v");
    } catch {
      pattern = undefined;
    }
  const digitsOnly = field.type === "number" || field.inputmode === "numeric";
  return (text: string) =>
    (field.maxLength === null || text.length <= field.maxLength) &&
    (!digitsOnly || /^[0-9]+$/u.test(text)) &&
    (pattern === undefined || (text.length <= longestPatternText && pattern.test(text)));
};

/**
 * Whether a field's own markup says it takes a phone number: `type="tel"`, `inputmode="tel"`, or
 * an `autocomplete` token of `tel` or one of its parts, such as `tel-national`.
 */
export const declaresPhone = (field: PhoneFieldRead) =>
  field.type === "tel" ||
  field.inputmode === "tel" ||
  (field.autocomplete ?? "").split(/\s+/u).some((token) => token.startsWith("tel"));

/**
 * A phone number as the host types it into a field it read (`PhoneFieldRead`); the saved number
 * itself never changes. A field the host did not read takes the number as saved, or, with
 * `national` (`PhoneFormat`), the digits after its calling code (`nationalDigits`), as before.
 * A field it read takes the first of these forms that fits it (`fitsField`), else the first:
 * - the number as a field it did not read takes it;
 * - the number written in international form, `+` and its digits alone (`+14155550134`);
 * - its digits alone, after any `+` or `00` (`14155550134`, or `4155550134` for a number saved
 *   as `(415) 555-0134`);
 * - its digits after its calling code (`4155550134`), only for a number that says its calling
 *   code, written with `+` or `00`.
 * Beside a country calling code picker whose choice shows the number's own calling code, the
 * field takes the digits after it first. Beside a picker that shows another code, or none the
 * host reads, a number that says its calling code goes in as saved, as before, since the site
 * would read any shorter form as a number of the picker's country; the read-back then finds what
 * the field kept. No digit is ever added, and no digit of a number saved without its calling code
 * is ever dropped, since nothing says which digits a calling code would be.
 */
export const phoneAsFieldTakes = (
  number: string,
  field: PhoneFieldRead | undefined,
  national = false,
) => {
  const saved = national ? (nationalDigits(number) ?? number) : number;
  if (field === undefined) return saved;
  const international = internationalDigits(saved);
  const local = nationalDigits(number);
  const code = callingCode(number);
  if (local !== undefined && field.picker !== null && field.picker.code !== code) return saved;
  const forms = [
    ...(local !== undefined && field.picker !== null ? [local] : []),
    saved,
    ...(international === undefined ? [] : [`+${international}`]),
    international ?? saved.replaceAll(/[^0-9]/gu, ""),
    ...(local === undefined ? [] : [local]),
  ];
  const fits = fitsField(field);
  return forms.find((form) => form !== "" && fits(form)) ?? saved;
};
