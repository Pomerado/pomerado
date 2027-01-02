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

/** A phone number written in international form: its digits after the `+`, `00` or `0011`. */
const internationalDigits = (number: string) => {
  const written = number.trim();
  const lead = /^(?:\+|0011|00)/u.exec(written)?.[0];
  return lead === undefined ? undefined : written.slice(lead.length).replaceAll(/[^0-9]/gu, "");
};

/**
 * A phone number's country calling code, digits only, when the number is written in international
 * form, after `+`, `00` or `0011`; undefined for a number written another way, which does not say it.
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
 * say its calling code, such as one saved without `+`, `00` or `0011`, which the host types as saved.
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


/** The longest `pattern` the host reads; a longer one counts as none. */
const longestPattern = 256;
/** The most pieces a `pattern` the host reads may have (`readPattern`). */
const mostPatternPieces = 24;
/** The most times a bounded quantifier of a `pattern` the host reads may repeat its piece. */
const mostRepeats = 32;

/** One piece of a `pattern` the host reads: any digit, or one `character`, `min` to `max` times. */
interface PatternPiece {
  readonly digit: boolean;
  readonly character: string;
  readonly min: number;
  readonly max: number;
}

/**
 * A page's `pattern` as the host reads it, never compiled or run, since a page may write one that
 * backtracks for hours: a run of up to `mostPatternPieces` pieces between an optional `^` and `$`,
 * each a digit (`\d`, `[0-9]` or `[\d]`) or one character (a digit, a space, `-` or `\+`), with at
 * most one quantifier: `?`, `{n}` or `{n,m}` up to `mostRepeats`, or, on one piece only, the
 * open-ended `*`, `+` or `{n,}`. Undefined for any other pattern, such as one with a group, an
 * alternation, a letter or another class, which the host reads as no pattern.
 */
export const readPattern = (pattern: string): readonly PatternPiece[] | undefined => {
  if (pattern.length > longestPattern) return undefined;
  let rest = pattern.replace(/^\^/u, "").replace(/(?<!\\)\$$/u, "");
  const pieces: PatternPiece[] = [];
  let openEnded = false;
  while (rest.length > 0) {
    const atom = /^(?:\\d|\[0-9\]|\[\\d\]|\\\+|[0-9 -])/u.exec(rest)?.[0];
    if (atom === undefined) return undefined;
    rest = rest.slice(atom.length);
    const quantifier = /^(?:[?*+]|\{([0-9]{1,2})(,([0-9]{1,2})?)?\})/u.exec(rest);
    let [min, max] = [1, 1];
    if (quantifier !== null) {
      rest = rest.slice(quantifier[0].length);
      const [written, least, comma, most] = quantifier;
      const open = written === "*" || written === "+" || (comma !== undefined && most === undefined);
      if (open && openEnded) return undefined;
      openEnded ||= open;
      min = written === "?" || written === "*" ? 0 : written === "+" ? 1 : Number(least);
      max = open ? Number.POSITIVE_INFINITY : written === "?" ? 1 : Number(most ?? least);
      if (min > mostRepeats || (!open && (max > mostRepeats || min > max))) return undefined;
    }
    const digit = atom === "\\d" || atom.startsWith("[");
    pieces.push({ digit, character: digit ? "" : atom.slice(-1), min, max });
    if (pieces.length > mostPatternPieces) return undefined;
  }
  return pieces;
};

/**
 * Whether the whole text matches a pattern's pieces (`readPattern`): every place the text may
 * reach after each piece, in turn, so the work grows with the pieces and the text's length alone.
 */
const matchesPieces = (pieces: readonly PatternPiece[], text: string) => {
  let reached = new Set([0]);
  for (const piece of pieces) {
    const next = new Set<number>();
    for (const start of reached)
      for (let count = 0, at = start; ; count++, at++) {
        if (count >= piece.min) next.add(at);
        const character = text[at];
        if (count >= piece.max || character === undefined) break;
        if (piece.digit ? !/^[0-9]$/u.test(character) : character !== piece.character) break;
      }
    reached = next;
  }
  return reached.has(text.length);
};

/**
 * Whether a text fits the field: within its `maxLength`, digits only in a `type="number"` field,
 * and matching its `pattern` whole when the host reads it (`readPattern`). A pattern the host
 * can't read counts as none. `inputmode` only picks a keyboard, so it limits nothing.
 */
const fitsField = (field: PhoneFieldRead) => {
  const pieces = field.pattern === null ? undefined : readPattern(field.pattern);
  return (text: string) =>
    (field.maxLength === null || text.length <= field.maxLength) &&
    (field.type !== "number" || /^[0-9]+$/u.test(text)) &&
    (pieces === undefined || matchesPieces(pieces, text));
};

/**
 * Whether a field's own markup says it takes a phone number: `type="tel"`, `inputmode="tel"`, or
 * an `autocomplete` token of `tel` or one of its parts, such as `tel-national`.
 */
export const declaresPhone = (field: PhoneFieldRead) =>
  field.type === "tel" ||
  field.inputmode === "tel" ||
  (field.autocomplete ?? "").split(/\s+/u).some((token) => token.startsWith("tel"));

/** How a phone number goes in: with `national` (`PhoneFormat`), or as a login's `username`. */
export interface PhoneTyping {
  readonly national?: boolean | undefined;
  readonly username?: boolean | undefined;
}

/**
 * The parts of a phone number the host may type it by: its digits after `+`, `00` or `0011` and the
 * digits after its calling code, for a number that says its calling code. A username says it only
 * with `+`, since a username that starts with `00` may be no number dialed abroad.
 */
const phoneParts = (number: string, username: boolean) => {
  const stated = !username || number.trim().startsWith("+");
  return {
    international: stated ? internationalDigits(number) : undefined,
    local: stated ? nationalDigits(number) : undefined,
  };
};

/**
 * A phone number as the host types it into a field it read (`PhoneFieldRead`); the saved number
 * itself never changes. A field the host did not read takes the number as saved, or, with
 * `national` (`PhoneFormat`), the digits after its calling code (`nationalDigits`), as before.
 * A field it read takes the first of these forms that fits it (`fitsField`), else the first:
 * - the number as a field it did not read takes it;
 * - the number written in international form, `+` and its digits alone (`+14155550134`);
 * - its digits alone, after any `+`, `00` or `0011` (`14155550134`, or `4155550134` for a number saved
 *   as `(415) 555-0134`).
 * The digits after the calling code (`4155550134`) come first only beside a native country
 * calling code picker whose choice shows the number's own calling code. Beside a picker that
 * shows another code, or none the host reads, a number that says its calling code goes in as
 * saved, since the site would read any shorter form as a number of the picker's country; the
 * read-back then finds what the field kept. With no picker the host reads, the calling code is
 * never dropped, since a picker the host can't read may show another country: a box too short
 * for the number stays for the read-back and `format: "national"`. No digit is ever added, and
 * no digit of a number saved without its calling code, or of a username, is ever dropped.
 */
export const phoneAsFieldTakes = (
  number: string,
  field: PhoneFieldRead | undefined,
  typing: PhoneTyping = {},
) => {
  const parts = phoneParts(number, typing.username === true);
  const saved = typing.national === true ? (parts.local ?? number) : number;
  if (field === undefined) return saved;
  const { local } = parts;
  const international = saved === number ? parts.international : undefined;
  if (local !== undefined && field.picker !== null && field.picker.code !== callingCode(number))
    return saved;
  const forms = [
    ...(local !== undefined && field.picker !== null ? [local] : []),
    saved,
    ...(international === undefined ? [] : [`+${international}`]),
    international ?? saved.replaceAll(/[^0-9]/gu, ""),
  ];
  const fits = fitsField(field);
  return forms.find((form) => form !== "" && fits(form)) ?? saved;
};

/**
 * Every form `phoneAsFieldTakes` may type a phone number in besides the number as saved, which
 * the host masks as it masks the number, as it masks a date of birth in each layout
 * (`wholeDateLayouts`).
 */
export const phoneTypedForms = (number: string, username = false) => {
  const { international, local } = phoneParts(number, username);
  const forms = [
    local,
    international === undefined ? undefined : `+${international}`,
    international ?? number.replaceAll(/[^0-9]/gu, ""),
  ];
  return [...new Set(forms)].filter(
    (form): form is string => form !== undefined && form !== "" && form !== number,
  );
};
