/**
 * A billing tax ID the caller gave as text (`TextQuestion`'s `textKind`), found however a site or a
 * tool writes it: a form that takes `12-3456789` may show `123456789`, `12.345.678/0001-95` or a
 * percent-encoded copy. No country's format is matched.
 */

/** Under this many letters and digits, an answer such as `0` or `1` turns up in any code. */
const minimumLength = 5;
/** Under this many, only the ID as typed or unseparated counts, and only as a whole token. */
const separableLength = 7;
const lettersAndDigits = (value: string) => value.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

/** Past either, an answer is no tax ID, and no pattern is built from it. */
const maximumLength = 64;
const maximumCharacters = 128;

/** Whether an answer can be told from ordinary text: words such as `none` are no tax ID. */
export const isTaxId = (answer: string) => {
  if (answer.length > maximumCharacters || !/\p{Nd}/u.test(answer)) return false;
  const length = lettersAndDigits(answer);
  return length >= minimumLength && length <= maximumLength;
};

const opening = /^[\s"'“‘(<[{#]+/u;
/** An answer without the spaces, quotes, brackets and closing punctuation around it. */
const withoutPunctuation = (answer: string) =>
  answer.replace(opening, "").replace(/[\s"'”’)>\]}.,;:]+$/u, "");

/** A label up to its colon (`Tax ID: 12-3456789`), a word (`EIN 12-3456789`), a country code. */
const prefixes = [/^\p{L}[^:\p{N}]*:/u, /^\p{L}+[\s.:#]+/u, /^[A-Za-z]{2}[\s./_-]*/u];
/** `value` without what a site may leave off before it, where enough is left to tell. */
const withoutPrefix = (value: string) =>
  prefixes.reduce((text, prefix) => {
    const rest = text.replace(prefix, "").replace(opening, "");
    return isTaxId(rest) && lettersAndDigits(rest) >= separableLength ? rest : text;
  }, value);

const separator = /[\s\u2010-\u2015\u2212./_+-]/u;
const shownSeparator =
  "(?:[ \\t\\u00a0\\u2010-\\u2015\\u2212./_+\\-]|\\\\/|%(?:20|2[bdef]|5f|c2%a0|e2%80%9[0-5])|&nbsp;|&#160;|&#xa0;)";
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
const percentEncoded = (character: string) =>
  [...new TextEncoder().encode(character)]
    .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
    .join("");

/** A character as written, or as a URL, HTML or JSON writes one that is no ASCII letter or digit. */
const spelled = (character: string) =>
  /[A-Za-z0-9]/u.test(character)
    ? character
    : `(?:${[
        escaped(character),
        ...[character.toUpperCase(), character.toLowerCase()].flatMap((cased) => [
          percentEncoded(cased),
          `\\\\u${cased.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ]),
        ...(character === "&" ? ["&amp;"] : []),
      ].join("|")})`;

/** A pattern of `value`, whose digit at an edge never matches inside a longer number. */
const patternOf = (value: string): RegExp => {
  const typed = Array.from(value);
  const bare = withoutPrefix(value);
  const compact = Array.from(bare).filter((character) => !separator.test(character));
  const separable = lettersAndDigits(value) >= separableLength;
  const between = `${shownSeparator}{0,3}`;
  const body = separable
    ? compact.map(spelled).join(between)
    : [typed, compact].map((form) => form.map(spelled).join("")).join("|");
  const prefix = value.slice(0, value.length - bare.length).match(/\p{L}/gu) ?? [];
  const adjoins = (edge: string | undefined) =>
    separable ? (/[0-9]/u.test(edge ?? "") ? "[0-9]" : undefined) : "[\\p{L}\\p{M}\\p{N}]";
  const before = adjoins(compact.at(0));
  const after = adjoins(compact.at(-1));
  const starts = [
    ...(prefix.length === 0 ? [] : [prefix.map((letter) => spelled(letter) + between).join("")]),
    // A percent escape's own digits are none of the number's.
    ...(before === undefined ? [""] : [`(?<!${before})`, "(?<=%[0-9a-f]{2})"]),
  ];
  return new RegExp(
    `(?:${starts.join("|")})(?:${body})${after === undefined ? "" : `(?!${after})`}`,
    "giu",
  );
};

const nothing = () => /(?!)/gu;
/**
 * Finds the tax ID `value` in any letter case, with any separators or none, and with or without
 * what `withoutPrefix` drops. It never throws, since every live job's log lines are read with it and
 * a pattern's error names its text: for a value that is no tax ID it finds nothing.
 */
export const taxIdPattern = (value: string): RegExp => {
  if (!isTaxId(value)) return nothing();
  try {
    return patternOf(withoutPunctuation(value.toWellFormed()));
    // error-reporting-allow: parse-predicate the engine's error quotes the value, whose exact forms are matched without the pattern
  } catch {
    return nothing();
  }
};
