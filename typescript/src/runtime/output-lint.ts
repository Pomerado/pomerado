/**
 * One deterministic check of a tool's output, shared by every place that looks at one: the
 * minter's tests, publication and hosted runs. It reads values only, never the page, and knows no
 * site: each finding names a field path (array positions folded to `[]`), a check, how many
 * values it matched and, when asked, one short sample.
 *
 * Some checks block publication (`blockingOutputChecks`): code, styles, markup and template
 * leftovers in a string are never what a page shows a person. The rest are flags for the reviewer:
 * a value read while collapsed or cut short, a field that never varies or is always empty,
 * repeated entries, records or item IDs, very long strings, text read in the wrong character set,
 * one field restating its siblings (a whole card's text), a date or timestamp not in the form its
 * field declares, a timestamp with no offset or a clock time in a record that names no zone, and
 * one value written in two letter cases in one list, and a `*_label` or `*_text` field that shows a
 * number while the number fields named for it are null. Every finding is a lead,
 * never a verdict: when a flagged value is correct as returned, such as code on a tool that
 * returns code or page text that only resembles code, the minter names its path and check with
 * the reason as an override, and the reviewer sees both.
 *
 * `lintSchemas` adds advisory checks of the declared schemas rather than the values
 * (`loose_text`, `looser_than_input`, `optional_where_input_required`, `unheld_format`,
 * `fixed_field`, `required_item_field`, `optional_field`). `lintOutput` never reports them, so a
 * run's checks and telemetry stay as they were. `lintChoices` checks the choices a refusal lists
 * (`cut_choices`).
 */

export const outputChecks = [
  "script",
  "css",
  "markup",
  "template_residue",
  "json_text",
  "invisible_chars",
  "garbled_text",
  "untrimmed",
  "too_long",
  "collapsed_text",
  "card_text",
  "duplicate_entries",
  "duplicate_records",
  "constant_field",
  "empty_field",
  "format_mismatch",
  "case_variant",
  "unread_number",
  "cut_choices",
  "loose_text",
  "looser_than_input",
  "optional_where_input_required",
  "unheld_format",
  "fixed_field",
  "required_item_field",
  "optional_field",
] as const;
export type OutputCheck = (typeof outputChecks)[number];

/** Checks that refuse publication unless the minter overrides them with a reason. */
export const blockingOutputChecks: ReadonlySet<OutputCheck> = new Set([
  "script",
  "css",
  "markup",
  "template_residue",
]);

export interface OutputFinding {
  /** The field, such as `results[].description`; `$` is the whole output. */
  readonly path: string;
  readonly check: OutputCheck;
  /** How many values matched: strings, records or, for a field check, 1. */
  readonly count: number;
  readonly blocking: boolean;
  /** One matched value, at most 80 characters; only when samples were asked for. */
  readonly sample?: string;
  /**
   * Why the finding does not block: the minter's reason, or the field's declared
   * `contentMediaType` when that type holds such text on purpose. The reviewer judges both.
   */
  readonly override?: string;
  /** The check stopped at its work budget, so `count` covers only the values it reached. */
  readonly partial?: true;
}

/** A minter's statement that a flagged value is intended, and why. */
export interface OutputOverride {
  readonly path: string;
  readonly check: OutputCheck;
  readonly reason: string;
}

export interface OutputLintOptions {
  /** The output's JSON Schema: `contentMediaType`, `maxLength` and `enum` adjust the checks. */
  readonly outputSchema?: unknown;
  /**
   * The names of the controls on the page the output was read from, best from
   * `controlLabelsFromAriaSnapshot`. Only those that expand text ("Show more", "Read more") count,
   * and not one that is also a whole value in the output. A value that ends with one, or holds one
   * on its own line, may have been read collapsed, with its "more" control never used; an ending
   * ellipsis counts only when the page offered such a control.
   */
  readonly controlLabels?: readonly string[];
  /** Adds one short sample per finding. Off for telemetry, which never carries page text. */
  readonly samples?: boolean;
  /**
   * The `fieldFill` of each other tested run of the same tool on the same source, such as its live
   * test cases. A field empty in this output and in all of them, at least one of which holds it,
   * is flagged `empty_field`: outside a list, such as a detail record's, even in one record; in a
   * list, once the runs hold three of its records. A true or false or number field of a list's
   * records is `constant_field` when it holds one value in three or more records across this output
   * and them, and not when any of them returned another. Without them, only the per-list checks run.
   */
  readonly alsoTested?: readonly FieldFill[];
}

/**
 * For each field of an output, by the path `lintOutput` names it, how many records held its key
 * and how many of those held a value that is not empty, and, for a field whose schema lists its
 * values or a true or false field, which of them it returned, and for a number field of a list's
 * records, up to two of its numbers, enough to tell whether they differ. It carries no other value,
 * so a host can keep one for each tested run.
 */
export type FieldFill = Readonly<
  Record<
    string,
    { readonly records: number; readonly filled: number; readonly values?: readonly unknown[] }
  >
>;

type Json = Readonly<Record<string, unknown>>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.trim() === "") ||
  (Array.isArray(value) && value.length === 0);

/** A path for a record's field, `$` being the whole output. */
const fieldPath = (path: string, key: string) => (path === "$" ? key : `${path}.${key}`);

/**
 * An output's `FieldFill`: its records' fields at any depth, array positions as `[]`, with the
 * true or false values each returned, up to two numbers each list field returned, and the listed
 * values each returned when `outputSchema` is given.
 */
export const fieldFill = (output: unknown, outputSchema?: unknown): FieldFill => {
  const listed = listedValues(outputSchema);
  type Entry = { records: number; filled: number; values?: Set<unknown> };
  const fill = new Map<string, Entry>();
  const visit = (value: unknown, path: string, depth: number) => {
    if (depth > 32) return;
    if (Array.isArray(value)) for (const item of value) visit(item, `${path}[]`, depth + 1);
    else if (isRecord(value))
      for (const [key, child] of Object.entries(value)) {
        const at = fieldPath(path, key);
        const entry: Entry = fill.get(at) ?? { records: 0, filled: 0 };
        entry.records++;
        if (!isEmpty(child)) entry.filled++;
        const values = listed.get(at);
        if (values !== undefined) {
          entry.values ??= new Set();
          if (values.has(child)) entry.values.add(child);
        }
        if (typeof child === "boolean") (entry.values ??= new Set()).add(child);
        else if (typeof child === "number" && at.includes("[]") && values === undefined) {
          entry.values ??= new Set();
          if (entry.values.size < 2) entry.values.add(child);
        }
        fill.set(at, entry);
        visit(child, at, depth + 1);
      }
  };
  visit(output, "$", 0);
  return Object.fromEntries(
    [...fill].map(([path, { values, ...counts }]) => [
      path,
      values === undefined ? counts : { ...counts, values: [...values] },
    ]),
  );
};

/**
 * The paging fields every list tool returns (`listOutputFields`), null by design on a last page,
 * and `missing`, what a read could not return (the core skill's Partial results), empty by design
 * when it read everything.
 */
const listPagingFields = new Set([
  "next_cursor",
  "next_cursor_expires_at",
  "has_more",
  "total_results",
  "list_changed",
  "next_cursor_unavailable",
  "missing",
]);

/**
 * A record's own key: its ID, SKU, product code or link, as `id`, `sku`, `url`, `product_id` or
 * `listingUrl`. A related record's ID, such as a seller's, and an image's link are not.
 */
const itemKey =
  /^(?:id|sku|upc|gtin|ean|isbn|mpn|url|link|href|permalink|(?:item|product|listing|offer|result)(?:id|sku|url|link|href|number|code))$/u;
const isItemKey = (key: string) => itemKey.test(key.toLowerCase().replace(/[\s_-]/gu, ""));

const sampleLength = 80;
/** Sibling comparisons the whole-card check makes in one output, about a tenth of a second. */
const recordCheckBudget = 400_000;
/** Word comparisons the repeated-words check makes in one output. */
const repeatCheckBudget = 2_000_000;
/** A string in a list's record longer than this is flagged; anywhere else, `longValue`. */
const longRowValue = 1_000;
const longValue = 8_000;

/**
 * The blocking checks need strong signals, so a page's own text never trips them: code tokens
 * that prose does not write (a function or arrow body, a call or assignment on a DOM global, a
 * statement ending in a semicolon), style rules in a selector block or with style property names
 * and values, real HTML tags, and unreplaced placeholders. Specs, prices, policies, citations and
 * nutrition lines, which run long with parentheses and semicolons, hold none of them.
 *
 * Every pattern's work per character is bounded by a constant: each repetition is bounded or can
 * split its input only one way, so no page text makes one backtrack without end. They read at
 * most the first `scannedLength` characters of a value; a longer value is flagged too_long anyway.
 */
const scannedLength = 16_384;
const identifier = "[A-Za-z_$][\\w$]{0,63}";
const scriptPatterns: readonly RegExp[] = [
  /<script\b/iu,
  new RegExp(`\\bfunction\\b\\s*(?:${identifier}\\s*)?\\([^()]{0,300}\\)\\s*\\{`, "u"),
  // An arrow function whose body is a block or a call: `() => init()`, `(e) => {`.
  new RegExp(
    `\\(\\s*(?:${identifier}\\s*(?:,\\s*${identifier}\\s*){0,10})?\\)\\s*=>\\s*(?:\\{|${identifier}(?:\\.${identifier}){0,6}\\s*\\()`,
    "u",
  ),
  new RegExp(`\\b${identifier}\\s*=>\\s*\\{`, "u"),
  /\}\s*catch\s*\(/u,
  // A call or an assignment on a DOM global, not a file or domain name such as document.final.pdf.
  new RegExp(`\\b(?:window|document|self|globalThis)(?:\\.${identifier}){1,8}\\s*(?:\\(|=(?!=))`, "u"),
  /\b(?:window|self|globalThis)\.__[\w$]/u,
  // A declaration that ends as a statement does: `const total = 1;`, never "let x = 5 and ...".
  new RegExp(`\\b(?:var|let|const)\\s+${identifier}\\s*=[^;=\\n][^;\\n]{0,200};`, "u"),
  // A call with a quoted argument, or none, that ends as a statement: `gtag('config', 'G-1');`.
  new RegExp(
    `\\b${identifier}(?:\\.${identifier}){0,6}\\((?:\\s*(["'])[^"'\\n]{0,200}\\1\\s*(?:,[^;\\n]{0,200})?)?\\)\\s*;`,
    "u",
  ),
  // A call taking an object or array literal: `load({async:true})`, `push([1,"a"])`.
  new RegExp(`\\b${identifier}\\.${identifier}\\(\\s*(?:\\[|\\{\\s*["']?${identifier}["']?\\s*:)`, "u"),
  /\btypeof\s{1,10}[A-Za-z_$][\w$]{0,63}\s{0,10}[!=]==?\s{0,10}["']/u,
  // Embedded structured data, such as JSON-LD, inside a longer string.
  /\{\s*"@(?:context|type|id|graph)"\s*:/u,
  /\{\s*"[^"\n]{1,60}"\s*:\s*(?:"[^"\n]{0,2000}"|-?\d{1,20}(?:\.\d{1,20})?|true|false|null|\{|\[)\s*,\s*"[^"\n]{1,60}"\s*:/u,
];
/** Words that are statements or values in script and rarely stand next to code punctuation in prose. */
const scriptKeyword =
  /\b(?:if|else|return|var|let|const|function|new|this|typeof|null|true|false|undefined|for|while)\b/gu;

/** Style properties without a hyphen; hyphenated and custom (`--x`) names count on their shape. */
const cssProperty =
  "(?:--[\\w-]{1,60}|-?[a-z]{1,30}(?:-[a-z]{1,30}){1,5}|color|display|margin|padding|border|width|height|top|left|right|bottom|position|float|clear|overflow|opacity|background|font|content|cursor|outline|transform|transition|animation|flex|grid|gap|order|visibility|filter|fill|stroke|inset|clip|resize|direction|zoom|src)";
/** A value only a style sheet writes: a length, a hex colour, a style function or keyword. */
const cssValue =
  "(?:-?(?:\\d{1,10}(?:\\.\\d{1,10})?|\\.\\d{1,10})(?:px|r?em|%|vh|vw|vmin|vmax|ch|ex|pt|pc|cm|mm|s|ms|deg|fr)|0|#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|var|calc|url|linear-gradient|radial-gradient)\\(|none|auto|block|inline|inline-block|inline-flex|flex|grid|inherit|initial|unset|hidden|visible|absolute|relative|fixed|sticky|solid|dashed|bold|normal|nowrap|pointer|transparent|uppercase|lowercase)";
const cssDeclaration = new RegExp(
  `(?:^|[\\s;{])${cssProperty}[^\\S\\n]{0,10}:[^\\S\\n]{0,10}${cssValue}[^;{}\\n]{0,200}(?:;|(?=\\}))`,
  "gu",
);
const cssPatterns: readonly RegExp[] = [
  // A selector block with a style declaration: `.a{display:flex}`, `:root{--brand:#123}`.
  new RegExp(
    `[^\\s{};][^\\S\\n]{0,10}\\{(?:[^{};]{0,500};){0,50}\\s{0,10}${cssProperty}\\s{0,10}:\\s{0,10}${cssValue}[^{}]{0,500}\\}`,
    "u",
  ),
  // A tight rule, which prose never writes, takes any value: `.x{color:red}`, `a:hover{z-index:2}`.
  new RegExp(`[^\\s{};]\\{(?:[^{};]{0,500};){0,50}${cssProperty}:[^\\s{};][^{}]{0,500}\\}`, "u"),
  /[^\s{};][^\S\n]{0,10}\{\s{0,10}--[\w-]{1,60}\s{0,10}:[^{}]{1,500}\}/u,
  /@media\s{0,10}(?:screen|print|all|only|not|\()/u,
  /@font-face\s{0,10}\{|@keyframes\s{1,10}[\w-]{1,60}\s{0,10}\{|@import\s{1,10}(?:url\(|["'])|@supports\s{0,10}\(/u,
  /:[^;:{}\n]{1,200}!important\b/u,
];
const htmlElement =
  "(?:a|abbr|article|aside|audio|b|blockquote|body|br|button|canvas|center|code|dd|del|div|dl|dt|em|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|label|li|link|main|mark|meta|nav|noscript|ol|option|p|path|picture|pre|section|select|small|source|span|strong|style|sub|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|tr|u|ul|video)";
const markupPatterns: readonly RegExp[] = [
  // An HTML element's tag with only name="value" attributes: `<br/>`, `<a href="/t">`, `</p>`.
  new RegExp(
    `<\\/?${htmlElement}(?:\\s{1,10}[\\w:-]{1,60}\\s{0,10}=\\s{0,10}(?:"[^"<>]{0,500}"|'[^'<>]{0,500}'|[^\\s"'<>=]{1,500})){0,30}\\s{0,10}\\/?>`,
    "iu",
  ),
  // Any element with a quoted attribute, or opened and closed: `<x-price value="12">`.
  /<[a-z][\w-]{0,60}\s{1,10}[\w:-]{1,60}\s{0,10}=\s{0,10}(?:"[^"<>]{0,500}"|'[^'<>]{0,500}')[^<>]{0,500}>/iu,
  /<([a-z][\w-]{0,60})(?![\w-])[^<>]{0,500}>[^<]{0,2000}<\/\1\s{0,10}>/iu,
  /<!--[\s\S]{0,2000}?-->/u,
  /&(?:amp|nbsp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-f]{1,6});/iu,
];
const templateWhole = /^(?:undefined|null|NaN)$/u;
const templateParts: readonly RegExp[] = [
  /\[object Object\]/u,
  /\{\{[^{}]{0,200}\}\}/u,
  /\$\{[^{}]{0,200}\}/u,
  // A label whose value never filled in: "Colour: undefined", "Price: $NaN".
  /(?:^|[\s(,])[\p{L}][\p{L}\p{N} _-]{0,40}:\s{0,10}(?:undefined|[$\u00A3\u20AC]?NaN)\s{0,10}(?:$|[,;)])/u,
];
/**
 * Characters that never carry meaning in text a person reads: zero-width space, word joiner,
 * byte order mark, soft hyphen, and controls other than tab and newline. The zero-width
 * non-joiner and joiner are left alone: they spell words in many scripts and join emoji.
 */
// eslint-disable-next-line no-control-regex
const invisible = /[\u200B\u2060\uFEFF\u00AD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;
/**
 * UTF-8 read as Latin-1 or windows-1252: Ã or Â before what a UTF-8 byte from 0x80 to 0xBF reads
 * as (Ã¶ for ö, ÃŸ for ß), â€ (the start of a quote or dash, â€™ for ’), or the replacement
 * character �, alone or itself read that way (ï¿½).
 */
const garbled =
  /[\u00C2\u00C3][\u0080-\u00BF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013\u2014\u2018-\u201A\u201C-\u201E\u2020-\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]|\u00E2\u20AC|\u00EF\u00BF\u00BD|\uFFFD/u;
const trailingEllipsis = /(?:\u2026|\.\.\.)\s{0,10}$/u;
/**
 * Whether the text says a run of at least two words twice in a row, such as a heading read from
 * two copies, and the word comparisons it took. It compares words, not characters, so a value of
 * W words costs at most W*W/4 comparisons; `budget` stops it early.
 */
const repeatedRun = (text: string, budget: number) => {
  const words = text.split(/\s+/u).filter((word) => word !== "");
  let spent = 0;
  for (let length = 2; length * 2 <= words.length; length++) {
    let matched = 0;
    for (let at = 0; at + length < words.length; at++) {
      if (++spent > budget) return { found: false, spent, stopped: true };
      matched = words[at] === words[at + length] ? matched + 1 : 0;
      if (matched === length) return { found: true, spent, stopped: false };
    }
  }
  return { found: false, spent, stopped: false };
};
/**
 * Media types a field declares to hold code or markup on purpose, and the checks each waives. A
 * waived finding is still reported, never blocking, with the declared type as its override, so
 * the reviewer judges whether the type fits the field.
 */
const codeChecks: readonly OutputCheck[] = ["script", "css", "markup", "template_residue", "json_text"];
const waivedByMediaType: Readonly<Record<string, readonly OutputCheck[]>> = {
  "text/javascript": codeChecks,
  "application/javascript": codeChecks,
  "text/ecmascript": codeChecks,
  "application/ecmascript": codeChecks,
  "application/typescript": codeChecks,
  "text/css": codeChecks,
  "text/x-python": codeChecks,
  "text/x-java-source": codeChecks,
  "text/x-csrc": codeChecks,
  "text/x-c++src": codeChecks,
  "application/x-sh": codeChecks,
  "application/sql": codeChecks,
  "text/html": ["markup"],
  "application/json": ["json_text"],
};
/**
 * The name of a control that opens more of the text beside it: "Show more", "Read more", "See
 * all", "Expand", "+3 more". Navigation, filters and actions such as "Add to cart" are not.
 */
const expandControl =
  /^(?:(?:show|see|read|view|load)\s+(?:more|all|less|full|everything|details|the\s+rest)\b.*|(?:\.\.\.|\u2026)?\s*more\s*(?:\.\.\.|\u2026)?|less|expand(?:\s+all)?|\+\s*\d+\s*more|\d+\s+more|full\s+(?:description|details|text|review)s?)$/iu;

/** A date as `format: "date"` declares it, and a timestamp as `format: "date-time"` does. */
const isoDate = /^\d{4}-\d{2}-\d{2}$/u;
const isoDateTime =
  /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})$/u;
/** A timestamp with no offset, which names no moment. */
const zonelessDateTime = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/u;
/**
 * A bare clock time, or a range of them, as a site writes it: `7:45 PM`, `7 pm`, `12:38-12:59 AM`
 * or `7-9 PM`, and `19:45` alone in a field named for a time (`clockKey`). It names no moment
 * until its day and zone are known.
 */
const clockPart = String.raw`\d{1,2}(?::\d{2}){1,2}\s*(?:[ap]\.?\s?m\.?)?|\d{1,2}\s*[ap]\.?\s?m\.?`;
const meridiemClock = new RegExp(
  String.raw`^(?:${clockPart}|(?:${clockPart}|\d{1,2})\s*[-\u2013\u2014]\s*(?:${clockPart}))$`,
  "iu",
);
const meridiem = /[ap]\.?\s?m\.?$/iu;
// One 24-hour time alone: `07:00-08:00` is a time of day with its offset.
const twentyFourHourClock = /^\d{1,2}:\d{2}(?::\d{2})?$/u;
const clockKey = /(?:^|_)(?:time|eta|at)$|(?:Time|Eta|At)$/u;
// A field named for a length of time, such as `cook_time: "1:30"`, holds a duration, not a clock time.
const durationKey =
  /(?:duration|elapsed|cook|prep|run|wait|travel|drive|transit|total|lead|play|hold|response|turnaround|flight)_?time$/iu;
const bareClock = (text: string, key: string | undefined) =>
  (meridiemClock.test(text) && meridiem.test(text)) ||
  (key !== undefined && clockKey.test(key) && !durationKey.test(key) && twentyFourHourClock.test(text));
/**
 * A 12-hour clock time within text, such as the `8:26 PM` of "Arrives 8:11-8:26 PM", checked only
 * in a field about a time (`aboutTime`), so prose such as a review is left. A price such as
 * `7.99` before "pm" is none.
 */
const clockInText = /(?<![\d:.,$\u00a3\u20ac])(?:1[0-2]|0?\d)(?:[:.][0-5]\d){0,2}\s*[ap]\.?\s?m\.?(?![a-z])/iu;
/**
 * Words of a field's name, or of its description, that say it is about a time, such as `eta`;
 * `time` itself counts only in a name, since a description says "at the time" or "on time".
 */
const timeWords = new Set([
  "eta",
  "arrival",
  "arrivals",
  "arrive",
  "arrives",
  "arriving",
  "delivery",
  "deliveries",
  "delivered",
  "pickup",
  "pickups",
  "window",
  "windows",
  "hours",
]);
const timeNameWords = new Set([...timeWords, "time", "times"]);
/** Words of a field's name that make it prose, whatever else it names, such as `delivery_policy`. */
const proseWords = new Set([
  "review",
  "reviews",
  "comment",
  "comments",
  "description",
  "descriptions",
  "policy",
  "policies",
  "instruction",
  "instructions",
  "note",
  "notes",
  "message",
  "messages",
  "terms",
  "feedback",
  "name",
  "title",
  "address",
]);
const wordsOf = (text: string) =>
  text
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u);
/** A label, which beside a timestamp is the site's wording of a time, such as `start_label`. */
const timeLabel = /(?:_label|Label)$/u;
/**
 * Whether a field is about a time: its name has a time word or is a label beside a timestamp, or
 * its description has one, unless its name is prose's.
 */
const aboutTime = (key: string, description: unknown, besideTimestamp: boolean) => {
  const words = wordsOf(key);
  return (
    !words.some((word) => proseWords.has(word)) &&
    (words.some((word) => timeNameWords.has(word)) ||
      (besideTimestamp && timeLabel.test(key)) ||
      (typeof description === "string" && wordsOf(description).some((word) => timeWords.has(word))))
  );
};
/**
 * A field that names the zone of the times beside it, such as `time_zone`: a bare clock time in
 * its record, or in a record within it, keeps its zone.
 */
const zoneKey = /(?:^|_)(?:time_?zone|tz)$|(?:TimeZone|Timezone|Tz)$|^timeZone$/u;
/**
 * The notations a field's description can promise, each with the values written in it: a date as
 * `YYYY-MM-DD`, ISO 8601 (a date, a timestamp or a time of day with its offset, a month or a
 * duration) and an ISO 4217 currency code. A field named for a currency, such as `currency` or
 * `price_currency`, promises a code too.
 */
const isoTime = /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})$/u;
const isoMonth = /^\d{4}-\d{2}$/u;
const isoDuration =
  /^P(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+W)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?$/u;
const currencyCode = /^[A-Z]{3}$/u;
interface Notation {
  readonly named: RegExp;
  readonly holds: (text: string) => boolean;
}
const iso8601: Notation = {
  named: /\bISO[\s-]?8601\b|YYYY-MM-DDT/iu,
  holds: (text) =>
    [isoDate, isoDateTime, isoTime, isoMonth, isoDuration].some((form) => form.test(text)),
};
const notations: readonly Notation[] = [
  // `YYYY-MM-DD` alone; `YYYY-MM-DDTHH:MM` names a timestamp.
  { named: /YYYY-MM-DD(?![A-Za-z0-9])/u, holds: (text) => isoDate.test(text) },
  iso8601,
  { named: /\bISO[\s-]?4217\b/iu, holds: (text) => currencyCode.test(text) },
];
const currencyName = /^(?:currency(?:_?code)?|[a-z][a-z0-9_]*_currency(?:_code)?|[a-z][a-zA-Z0-9]*Currency(?:Code)?)$/u;
/** The notations `description` names, and a currency code for a field `key` names a currency. */
const promisedNotations = (description: unknown, key: string | undefined) => [
  ...(typeof description === "string"
    ? notations.filter((notation) => notation.named.test(description))
    : []),
  ...(key !== undefined && currencyName.test(key)
    ? [{ named: currencyName, holds: (text: string) => currencyCode.test(text) }]
    : []),
];
/** A field's own name, from a path `lintOutput` names: `currency` in `rows[].currency`. */
const keyOfPath = (path: string) => /([^.[\]]+)(?:\[\])*$/u.exec(path)?.[1];
/**
 * A field that holds the site's own wording beside a typed one, such as `date_label` beside
 * `date`, whose description may name the typed field's notation without promising it.
 */
const siteWordingKey = /(?:_(?:label|text|display)|(?:Label|Text|Display))$/u;

/** The longest value compared for `case_variant`: a status, tag or label, never prose. */
const caseVariantLength = 40;

/**
 * Among short strings, each one that differs only by letter case from one seen before it: a
 * value written two ways, such as `paid` and `Paid`. Returns how many and the first.
 */
const caseVariants = (values: readonly unknown[]) => {
  const seen = new Map<string, Set<string>>();
  let count = 0;
  let sample: string | undefined;
  for (const value of values) {
    if (typeof value !== "string" || value.length > caseVariantLength) continue;
    const folded = value.toLowerCase();
    if (folded === value.toUpperCase()) continue;
    const forms = seen.get(folded) ?? new Set<string>();
    if (forms.size > 0 && !forms.has(value)) {
      count++;
      sample ??= value;
    }
    forms.add(value);
    seen.set(folded, forms);
  }
  return { count, sample };
};

const sampleOf = (text: string) =>
  text.length <= sampleLength ? text : `${text.slice(0, sampleLength - 1)}\u2026`;

const normalizedLabel = (text: string) =>
  text
    .replace(/[\u200B\u2060\uFEFF\u00AD]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();

/**
 * The names of the page's expand controls in a Playwright accessibility snapshot (the YAML
 * `locator.ariaSnapshot()` returns), as `controlLabels` takes them: a control named like "Show
 * more" or "Read more" that is not already expanded and comes right after text, as one that opens
 * a collapsed paragraph does. It is a button, or a link that stays on the page (`#`, a fragment or
 * `javascript:`); a link to another page, navigation, actions and a control after a list, such as
 * "Show more results", are left out.
 */
export const controlLabelsFromAriaSnapshot = (snapshot: string): string[] => {
  const labels = new Set<string>();
  // The last line seen at each indentation, reset when a shallower line closes its children.
  const previous: string[] = [];
  // A link that would count once its `/url` child shows it stays on the page.
  let link: { label: string; depth: number } | undefined;
  for (const line of snapshot.split("\n")) {
    const node = /^( *)- (.*)$/u.exec(line);
    if (node === null) continue;
    const depth = (node[1] ?? "").length;
    const body = node[2] ?? "";
    if (body.startsWith("/")) {
      if (link !== undefined && depth > link.depth && /^\/url: "?(?:#|javascript:)/iu.test(body))
        labels.add(link.label);
      continue;
    }
    link = undefined;
    previous.length = depth + 1;
    const before = previous[depth];
    previous[depth] = body;
    const control = /^(button|link) "((?:[^"\\]|\\.){1,200})"(.*)$/u.exec(body);
    if (control === null || /\[expanded\]/u.test(control[3] ?? "")) continue;
    const label = (control[2] ?? "").replace(/\\(.)/gu, "$1").trim();
    // Text right before it: `- text: ...`, `- paragraph: ...` or another node with inline text.
    const afterText =
      before !== undefined && /^[a-z]{1,30}(?: "(?:[^"\\]|\\.){0,200}")?(?: \[[^\]]{0,60}\]){0,8}: +\S/u.test(before);
    if (!afterText || !isExpandControl(label)) continue;
    if (control[1] === "button") labels.add(label);
    else link = { label, depth };
  }
  return [...labels];
};

const isExpandControl = (label: string) =>
  label.length >= 2 && label.length <= 40 && expandControl.test(normalizedLabel(label));

/**
 * The JSON Schema node for a path's value, following properties, items, local refs and unions. A
 * keyword beside a local ref, such as the field's own description, wins over the ref's.
 */
const schemaResolver = (root: unknown) => {
  const resolve = (node: unknown, depth = 0): Json | undefined => {
    if (!isRecord(node) || depth > 16) return undefined;
    const { $ref: reference, ...beside } = node;
    if (typeof reference === "string" && reference.startsWith("#/")) {
      let target: unknown = root;
      for (const part of reference.slice(2).split("/"))
        target = isRecord(target) ? target[part.replace(/~1/gu, "/").replace(/~0/gu, "~")] : undefined;
      const resolved = resolve(target, depth + 1);
      return resolved === undefined ? undefined : { ...resolved, ...beside };
    }
    return node;
  };
  const branches = (node: Json | undefined): Json[] => {
    if (node === undefined) return [];
    const union = [node["anyOf"], node["oneOf"], node["allOf"]].find(Array.isArray);
    return union === undefined
      ? [node]
      : union.flatMap((branch: unknown) => branches(resolve(branch)));
  };
  return {
    root: resolve(root),
    resolve,
    branches,
    /** The node a local `$ref` names, resolved; undefined when there is none. */
    reference: (node: Json): Json | undefined =>
      typeof node["$ref"] === "string" ? resolve({ $ref: node["$ref"] }) : undefined,
    property: (node: Json | undefined, key: string) =>
      branches(node)
        .map((branch) => (isRecord(branch["properties"]) ? branch["properties"][key] : undefined))
        .map((child) => resolve(child))
        .find((child) => child !== undefined),
    items: (node: Json | undefined) =>
      branches(node)
        .map((branch) => resolve(branch["items"]))
        .find((child) => child !== undefined),
    annotation: (node: Json | undefined, key: string): unknown =>
      branches(node)
        .map((branch) => branch[key])
        .find((value) => value !== undefined),
  };
};

/** The local `$ref` names a node or its unions and intersections use, not its properties'. */
const referencesOf = (node: unknown, depth = 0): string[] =>
  !isRecord(node) || depth > 16
    ? []
    : [
        ...(typeof node["$ref"] === "string" ? [node["$ref"]] : []),
        ...[node["allOf"], node["anyOf"], node["oneOf"]]
          .filter(Array.isArray)
          .flatMap((branches: unknown[]) =>
            branches.flatMap((branch) => referencesOf(branch, depth + 1)),
          ),
      ];

/**
 * The values each field's declared schema allows other than null, by the path `lintOutput` names
 * it, for a field whose every alternative but null is an enum or a const: its listed `values`,
 * and `tag`, whether only some of its record's alternatives declare it, as a field that tells a
 * union's branches apart. A schema that refers to itself is walked once; past `fieldLimit` nodes,
 * none is returned.
 */
const declaredValues = (outputSchema: unknown) => {
  const schema = schemaResolver(outputSchema);
  const fields = new Map<string, { values: Set<unknown>; tag: boolean; open: boolean }>();
  let budget = fieldLimit;
  const visit = (
    node: unknown,
    path: string,
    tag: boolean,
    depth: number,
    references: ReadonlySet<string>,
  ) => {
    const own = referencesOf(node);
    if (depth > 32 || --budget < 0 || own.some((reference) => references.has(reference))) return;
    const inner = new Set([...references, ...own]);
    const field = fields.get(path) ?? { values: new Set<unknown>(), tag: false, open: false };
    fields.set(path, field);
    field.tag ||= tag;
    const alternatives = schema.branches(schema.resolve(node));
    const records = alternatives.flatMap((branch) =>
      isRecord(branch["properties"]) ? [branch["properties"]] : [],
    );
    for (const branch of alternatives) {
      const listed = Array.isArray(branch["enum"])
        ? branch["enum"]
        : "const" in branch
          ? [branch["const"]]
          : undefined;
      if (listed !== undefined) {
        for (const value of listed) if (value !== null) field.values.add(value);
      } else if (branch["type"] !== "null") field.open = true;
      if (isRecord(branch["properties"]))
        for (const [key, child] of Object.entries(branch["properties"]))
          visit(
            child,
            fieldPath(path, key),
            records.some((properties) => !(key in properties)),
            depth + 1,
            inner,
          );
      if ("items" in branch) visit(branch["items"], `${path}[]`, false, depth + 1, inner);
    }
  };
  visit(outputSchema, "$", false, 0, new Set());
  return budget < 0 ? new Map() : new Map([...fields].filter(([, field]) => !field.open));
};

/** The fields of records whose schema lists two or more values, with those values. */
const listedValues = (outputSchema: unknown): ReadonlyMap<string, ReadonlySet<unknown>> =>
  new Map(
    [...declaredValues(outputSchema)].flatMap(([path, field]) =>
      field.values.size > 1 && !path.endsWith("[]") ? [[path, field.values] as const] : [],
    ),
  );

/**
 * The values each record field's schema lists that none of a tool's tested runs returned, by
 * their `fieldFill`s: a recommendation for another test case, never a finding. A field named like
 * an input field echoes the caller's choice, the paging fields are core's own, and a fill that
 * holds the field without its values, taken without the schema, tells nothing.
 */
export const unreturnedValues = (
  fills: readonly FieldFill[],
  outputSchema: unknown,
  inputSchema?: unknown,
) => {
  if (fills.length === 0) return [];
  const inputKeys = new Set(declaredFields(inputSchema).map((field) => field.key));
  return [...listedValues(outputSchema)].flatMap(([path, values]) => {
    const key = keyOfPath(path) ?? path;
    const held = fills.flatMap((fill) => (Object.hasOwn(fill, path) ? [fill[path]] : []));
    if (
      listPagingFields.has(key) ||
      inputKeys.has(key) ||
      held.some((entry) => entry?.values === undefined)
    )
      return [];
    const returned = new Set(held.flatMap((entry) => entry?.values ?? []));
    const unreturned = [...values].filter((value) => !returned.has(value));
    return unreturned.length === 0 ? [] : [{ path, values: unreturned }];
  });
};

/** `json` says whether the whole value, not only the part read here, is JSON. */
const looksLikeScript = (text: string, json: boolean) => {
  if (json) return false;
  if (scriptPatterns.some((pattern) => pattern.test(text))) return true;
  // Code without one telling token: statements, a block and keywords, densely punctuated.
  const statements = text.match(/;/gu)?.length ?? 0;
  if (statements < 2 || !/\{[^{}]*\}/u.test(text)) return false;
  const keywords = text.match(scriptKeyword)?.length ?? 0;
  const punctuation = text.match(/[;{}()=]/gu)?.length ?? 0;
  return keywords >= 2 && punctuation / text.length > 0.1;
};
const looksLikeCss = (text: string) =>
  cssPatterns.some((pattern) => pattern.test(text)) ||
  (text.match(cssDeclaration)?.length ?? 0) >= 3;
const looksLikeMarkup = (text: string) => markupPatterns.some((pattern) => pattern.test(text));
const looksLikeJson = (text: string) => {
  const trimmed = text.trim();
  if (!/^[[{]/u.test(trimmed) || trimmed.length < 2) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null;
  } catch {
    return false;
  }
};
const hasTemplateResidue = (text: string) =>
  templateWhole.test(text.trim()) || templateParts.some((pattern) => pattern.test(text));

/**
 * A value that holds an expand control's label on a line of its own, or ends with one after a
 * sentence's end or an ellipsis, or after a space when the label has two or more words ("...
 * a desk Show more"). A value that is only a label, such as a link's own text, is not flagged.
 */
const holdsControlLabel = (text: string, labels: ReadonlySet<string>) => {
  if (labels.size === 0) return false;
  const whole = normalizedLabel(text);
  if (labels.has(whole)) return false;
  const lines = text.split("\n").map(normalizedLabel);
  if (lines.length > 1 && lines.some((line) => labels.has(line))) return true;
  for (const label of labels)
    if (whole.length > label.length && whole.endsWith(label)) {
      const before = whole.slice(Math.max(0, whole.length - label.length - 20), whole.length - label.length);
      if (/[.!?|\u2026]\s{0,10}$/u.test(before)) return true;
      if (/\s$/u.test(before) && label.includes(" ")) return true;
    }
  return false;
};

/**
 * The phrases of an expand control that a value only ends with when the control's own text was
 * read into it: "Read more", "Show more", "See all", "Show full description", "\u2026 more".
 * Written as a label ("Read more", "READ MORE") after other text, or in any case after an
 * ellipsis or a sentence's end; "you should read more" is prose.
 */
const expandPhrase =
  "(?:read|show|see|view)\\s(?:more|less|all|full(?:\\s\\p{L}{1,20})?)\\s{0,3}(?:\\u2026|\\.\\.\\.|[\\u203A\\u00BB>\\u2192])?$";
const expandPhraseAnyCase = new RegExp(`(?:[.!?|\\u2026]\\s{0,3}${expandPhrase}|(?:\\u2026|\\.\\.\\.)\\s{0,3}more\\s{0,3}$)`, "iu");
const expandPhraseLabel =
  /\s(?:Read|Show|See|View|READ|SHOW|SEE|VIEW)\s(?:more|less|all|full(?:\s\p{L}{1,20})?|MORE|LESS|ALL|FULL(?:\s\p{L}{1,20})?)\s{0,3}(?:\u2026|\.\.\.|[\u203A\u00BB>\u2192])?$/u;
/** A value that ends with an expand phrase after other text, whatever controls the page showed. */
const endsWithExpandPhrase = (text: string) => {
  const tail = text.slice(-200).replace(/\s+/gu, " ").trim();
  const match = expandPhraseAnyCase.exec(tail) ?? expandPhraseLabel.exec(tail);
  return match !== null && /\S/u.test(tail.slice(0, match.index));
};

const numberTypes: ReadonlySet<unknown> = new Set(["number", "integer"]);

/**
 * The `*_label` and `*_text` fields of one record that show a number while every number field
 * named for them, the label's name less `_label` or `_text`, alone or followed by `_` and more, is
 * null in the record: a sign the read never took the number from the label's text.
 */
const unreadNumbers = (
  record: Json,
  node: Json | undefined,
  schema: ReturnType<typeof schemaResolver>,
) =>
  Object.entries(record).flatMap(([key, label]) => {
    const stem = /^(.+)_(?:label|text)$/u.exec(key)?.[1];
    if (stem === undefined || typeof label !== "string" || !/\p{Nd}/u.test(label)) return [];
    const numbers = Object.keys(record).filter(
      (other) =>
        (other === stem || other.startsWith(`${stem}_`)) &&
        schema
          .branches(schema.property(node, other))
          .some((branch) => [branch["type"]].flat().some((type) => numberTypes.has(type))),
    );
    return numbers.length > 0 && numbers.every((other) => record[other] === null)
      ? [[key, label] as const]
      : [];
  });

/**
 * Every finding in `output`. Paths fold array positions to `[]`, so one finding covers a field in
 * every record. Field checks (constant, empty, duplicate records, whole-card text) need a list of
 * at least three records, so a single record is never judged on them, with two exceptions: an item
 * ID that repeats is flagged in a list of two, and a field empty in every record of this output
 * and of the other tested runs in `alsoTested` that hold it is flagged outside a list even in one
 * record, as a detail field read wrong on every run. A true or false field is judged across those
 * runs' records too.
 */
export const lintOutput = (output: unknown, options: OutputLintOptions = {}): OutputFinding[] => {
  const schema = schemaResolver(options.outputSchema);
  // A label that is also a whole value in the output, such as a record's title, is content.
  const values = new Set<string>();
  const collect = (value: unknown, depth: number) => {
    if (depth > 32) return;
    if (typeof value === "string") {
      if (value.length <= 40) values.add(normalizedLabel(value));
    } else if (Array.isArray(value)) for (const item of value) collect(item, depth + 1);
    else if (isRecord(value)) for (const child of Object.values(value)) collect(child, depth + 1);
  };
  if ((options.controlLabels?.length ?? 0) > 0) collect(output, 0);
  const labels = new Set(
    (options.controlLabels ?? [])
      .filter(isExpandControl)
      .map(normalizedLabel)
      .filter((label) => !values.has(label)),
  );
  const found = new Map<
    string,
    { path: string; check: OutputCheck; count: number; sample?: string; override?: string; partial?: true }
  >();
  const flag = (path: string, check: OutputCheck, sample?: string, count = 1, override?: string) => {
    const key = `${check}\u0000${path}`;
    const entry = found.get(key);
    if (entry === undefined)
      found.set(key, {
        path,
        check,
        count,
        ...(options.samples === true && sample !== undefined ? { sample: sampleOf(sample) } : {}),
        ...(override === undefined ? {} : { override }),
      });
    else entry.count += count;
  };
  // Comparisons the whole-card check may make across the output, so a very large output costs a
  // bounded time; past it, the check reports what it found as partial.
  let recordBudget = recordCheckBudget;
  // Word comparisons the repeated-words check may make across the output; past it, the check
  // skips the remaining values and reports what it found as partial.
  let stringBudget = repeatCheckBudget;
  let repeatsPartial = false;
  // Paths where `duplicate_entries` reports a repeated item ID, which the word budget never cuts
  // short.
  const idPaths = new Set<string>();

  const lintString = (
    text: string,
    path: string,
    node: Json | undefined,
    inRow: boolean,
    zoned: boolean,
    besideTimestamp: boolean,
  ) => {
    const mediaType = schema.annotation(node, "contentMediaType");
    const waived = typeof mediaType === "string" ? waivedByMediaType[mediaType.toLowerCase()] : undefined;
    const leak = (check: OutputCheck) =>
      flag(
        path,
        check,
        text,
        1,
        waived?.includes(check) === true ? `the field declares contentMediaType ${String(mediaType)}` : undefined,
      );
    const maxLength = schema.annotation(node, "maxLength");
    const allowedLength =
      typeof maxLength === "number" ? Math.max(maxLength, inRow ? longRowValue : longValue) : undefined;
    const head = text.length > scannedLength ? text.slice(0, scannedLength) : text;
    const json = looksLikeJson(text);
    if (looksLikeScript(head, json)) leak("script");
    else if (looksLikeCss(head)) leak("css");
    if (looksLikeMarkup(head)) leak("markup");
    if (json) leak("json_text");
    if (hasTemplateResidue(head)) leak("template_residue");
    if (invisible.test(text)) flag(path, "invisible_chars", text);
    if (garbled.test(text)) flag(path, "garbled_text", text);
    if (/^\s|\s$/u.test(text) || /\n[^\S\n]*\n[^\S\n]*\n/u.test(text)) flag(path, "untrimmed", text);
    if (text.length > (allowedLength ?? (inRow ? longRowValue : longValue)))
      flag(path, "too_long", text);
    const format = schema.annotation(node, "format");
    // A value in another notation than its field declares, by its format or in its description,
    // a timestamp with no offset whatever its field declares, and a clock time in a record that
    // names no zone, alone or within the text of a field about a time.
    const key = keyOfPath(path);
    const description = schema.annotation(node, "description");
    const promised =
      key !== undefined && siteWordingKey.test(key) ? [] : promisedNotations(description, key);
    const timeField = () => key !== undefined && aboutTime(key, description, besideTimestamp);
    if (
      (format === "date" && !isoDate.test(text)) ||
      (format === "date-time" && !isoDateTime.test(text)) ||
      (promised.length > 0 && !promised.some((notation) => notation.holds(text))) ||
      zonelessDateTime.test(text) ||
      (!zoned && (bareClock(text.trim(), key) || (clockInText.test(text) && timeField())))
    )
      flag(path, "format_mismatch", text);
    // A card_text section is a card's whole text, its controls included. An ending ellipsis
    // counts only when the page offered a control to expand it; a snippet the site cuts short
    // and shows in full elsewhere is not collapsed.
    const section = /(?:^|\.)card_text$/u.test(path);
    if (
      !section &&
      (endsWithExpandPhrase(text) ||
        (labels.size > 0 && (trailingEllipsis.test(text) || holdsControlLabel(text, labels))))
    )
      flag(path, "collapsed_text", text);
    if (text.length <= 2_000 && stringBudget > 0) {
      const run = repeatedRun(text, stringBudget);
      stringBudget -= run.spent;
      if (run.stopped) repeatsPartial = true;
      if (run.found) flag(path, "duplicate_entries", text);
    }
  };

  const lintRecords = (records: readonly Json[], path: string, node: Json | undefined) => {
    if (records.length < 2) return;
    // The same item twice in one list, such as a sponsored copy of an organic result.
    for (const key of new Set(records.flatMap((record) => Object.keys(record)))) {
      if (!isItemKey(key)) continue;
      const ids = new Set<string>();
      let repeated = 0;
      let sample: string | undefined;
      for (const record of records) {
        const value = record[key];
        if (typeof value !== "string" && typeof value !== "number") continue;
        const id = String(value).trim();
        if (id === "") continue;
        if (ids.has(id)) {
          repeated++;
          sample ??= id;
        } else ids.add(id);
      }
      // Reported as `duplicate_entries`, a check every release's records already decode.
      if (repeated > 0) {
        idPaths.add(`${path}[].${key}`);
        flag(`${path}[].${key}`, "duplicate_entries", sample, repeated);
      }
    }
    // One value written in two letter cases across the list's records.
    for (const key of new Set(records.flatMap((record) => Object.keys(record)))) {
      const variants = caseVariants(records.map((record) => record[key]));
      if (variants.count > 0)
        flag(`${path}[].${key}`, "case_variant", variants.sample, variants.count);
    }
    if (records.length < 3) return;
    const seen = new Set<string>();
    let repeated = 0;
    for (const record of records) {
      const text = JSON.stringify(record);
      if (seen.has(text)) repeated++;
      else seen.add(text);
    }
    if (repeated > 0) flag(path, "duplicate_records", undefined, repeated);
    const keys = new Set(records.flatMap((record) => Object.keys(record)));
    const itemNode = schema.items(node);
    for (const key of keys) {
      const values = records.map((record) => record[key]);
      const rowField = `${path}[].${key}`;
      if (values.every(isEmpty)) {
        flag(rowField, "empty_field");
        continue;
      }
      const declared = schema.property(itemNode, key);
      const closedSet =
        Array.isArray(schema.annotation(declared, "enum")) ||
        schema.annotation(declared, "const") !== undefined;
      const scalar = values.every((value) =>
        ["string", "number", "boolean"].includes(typeof value),
      );
      if (scalar && !closedSet && new Set(values).size === 1)
        flag(rowField, "constant_field", String(values[0]));
    }
    // One string field that holds the values of three or more of its siblings, and most of them,
    // is the record's whole text beside its typed fields. Links and paths are not compared. Each
    // record's values are normalized once.
    const restating = new Map<string, { count: number; sample: string }>();
    let cardTextPartial = false;
    for (const record of records) {
      const scalars: { key: string; text: string; string: boolean; raw: unknown }[] = [];
      for (const [key, value] of Object.entries(record)) {
        if (typeof value !== "string" && typeof value !== "number") continue;
        const text = normalizedLabel(String(value));
        if (text.length < 2 || /^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(String(value))) continue;
        scalars.push({ key, text, string: typeof value === "string", raw: value });
      }
      if (scalars.length < 4) continue;
      if (recordBudget <= 0) {
        cardTextPartial = true;
        break;
      }
      // It must hold its longest string sibling, so it is at least as long as the second longest.
      const lengths = scalars
        .filter((entry) => entry.string)
        .map((entry) => entry.text.length)
        .sort((a, b) => b - a);
      const shortest = lengths[1] ?? 0;
      for (const candidate of scalars) {
        if (!candidate.string || candidate.key === "card_text") continue;
        const text = candidate.text;
        if (text.length < shortest) continue;
        // A whole value, not part of a longer word or number: "12" is not in "120".
        const holds = (part: string) => {
          const at = text.indexOf(part);
          return (
            at >= 0 &&
            !/[\p{L}\p{N}]/u.test(text.charAt(at - 1)) &&
            !/[\p{L}\p{N}]/u.test(text.charAt(at + part.length))
          );
        };
        let siblings = 0;
        let contained = 0;
        let longest: string | undefined;
        recordBudget -= scalars.length;
        for (const sibling of scalars) {
          if (sibling === candidate) continue;
          siblings++;
          if (holds(sibling.text)) contained++;
          if (sibling.string && sibling.text.length > (longest?.length ?? -1))
            longest = sibling.text;
        }
        // A title often names a brand, a size and a colour; a whole card holds nearly every
        // field, its longest text, usually the title, included.
        if (contained >= 3 && contained >= siblings * 0.75 && longest !== undefined && holds(longest)) {
          const entry = restating.get(candidate.key);
          if (entry === undefined)
            restating.set(candidate.key, { count: 1, sample: String(candidate.raw) });
          else entry.count++;
        }
      }
    }
    for (const key of keys) {
      const entry = restating.get(key);
      if (entry === undefined) continue;
      flag(`${path}[].${key}`, "card_text", entry.sample, entry.count);
      if (cardTextPartial) {
        const finding = found.get(`card_text\u0000${path}[].${key}`);
        if (finding !== undefined) finding.partial = true;
      }
    }
  };

  const visit = (
    value: unknown,
    path: string,
    node: Json | undefined,
    inRow: boolean,
    depth: number,
    zoned = false,
    besideTimestamp = false,
  ) => {
    if (depth > 32) return;
    if (typeof value === "string") {
      lintString(value, path, node, inRow, zoned, besideTimestamp);
      return;
    }
    if (Array.isArray(value)) {
      const itemNode = schema.items(node);
      const strings = value.filter((item): item is string => typeof item === "string");
      if (strings.length > 1) {
        const duplicates = strings.length - new Set(strings.map(normalizedLabel)).size;
        if (duplicates > 0) flag(`${path}[]`, "duplicate_entries", undefined, duplicates);
      }
      const records = value.filter(isRecord);
      if (records.length > 0) lintRecords(records, path, node);
      for (const item of value) visit(item, `${path}[]`, itemNode, true, depth + 1, zoned);
      return;
    }
    if (isRecord(value)) {
      const keepsZone =
        zoned ||
        Object.entries(value).some(
          ([key, child]) => zoneKey.test(key) && typeof child === "string" && child.trim() !== "",
        );
      const timestamped = Object.values(value).some(
        (child) =>
          typeof child === "string" && (isoDateTime.test(child) || zonelessDateTime.test(child)),
      );
      for (const [key, label] of unreadNumbers(value, node, schema))
        flag(fieldPath(path, key), "unread_number", label);
      for (const [key, child] of Object.entries(value))
        visit(
          child,
          fieldPath(path, key),
          schema.property(node, key),
          inRow,
          depth + 1,
          keepsZone,
          timestamped,
        );
    }
  };

  visit(output, "$", schema.root, false, 0);
  // A field empty in every record this output and the tool's other tested runs hold, judged only
  // when another tested run holds the field too: outside a list, one record per run is enough; in
  // a list, three records across the runs. One run alone is no evidence a read is wrong.
  const others = options.alsoTested ?? [];
  const own = others.length === 0 ? {} : fieldFill(output);
  for (const [path, mine] of Object.entries(own)) {
    if (mine.filled > 0 || listPagingFields.has(path) || found.has(`empty_field\u0000${path}`))
      continue;
    let records = mine.records;
    let filled = 0;
    let elsewhere = 0;
    for (const fill of others) {
      const entry = Object.hasOwn(fill, path) ? fill[path] : undefined;
      elsewhere += entry?.records ?? 0;
      filled += entry?.filled ?? 0;
    }
    records += elsewhere;
    if (elsewhere > 0 && filled === 0 && (!path.includes("[]") || records >= 3))
      flag(path, "empty_field");
  }
  // A true or false or number field of a list's records is judged across every tested run that
  // holds it: one value in three or more records of them all is `constant_field`, and another value
  // in any clears it.
  for (const [path, mine] of Object.entries(own)) {
    if (
      !path.includes("[]") ||
      !mine.values?.some((value) => typeof value === "boolean" || typeof value === "number")
    )
      continue;
    const seen = new Set<unknown>();
    let filled = 0;
    for (const fill of [own, ...others]) {
      const entry = Object.hasOwn(fill, path) ? fill[path] : undefined;
      filled += entry?.filled ?? 0;
      for (const value of entry?.values ?? []) seen.add(value);
    }
    const key = `constant_field\u0000${path}`;
    if (seen.size > 1) found.delete(key);
    else if (filled >= 3 && !found.has(key)) flag(path, "constant_field", String([...seen][0]));
  }
  return [...found.values()].map((entry) => ({
    ...entry,
    ...(repeatsPartial && entry.check === "duplicate_entries" && !idPaths.has(entry.path)
      ? { partial: true as const }
      : {}),
    blocking: entry.override === undefined && blockingOutputChecks.has(entry.check),
  }));
};

/**
 * One way a schema node can be satisfied, its keywords merged from the node, its local `$ref`
 * target and its `allOf` branches. `types` undefined accepts any type.
 */
interface SchemaShape {
  readonly types: ReadonlySet<string> | undefined;
  readonly minLength: number;
  readonly maxLength: number | undefined;
  readonly patterns: readonly string[];
  readonly enum: readonly unknown[] | undefined;
  readonly format: boolean;
  /** The descriptions the node and the nodes merged into it give. */
  readonly descriptions: readonly string[];
  readonly properties: ReadonlyMap<string, readonly unknown[]>;
  readonly required: ReadonlySet<string>;
  readonly items: readonly unknown[];
}

/** The most alternatives one node expands to, so a schema of many unions costs a bounded time. */
const shapeLimit = 32;
/** The most fields one schema's walk records, so a very large schema costs a bounded time. */
const fieldLimit = 2_000;

const ownShape = (node: Json): SchemaShape => {
  const type = node["type"];
  const values = Array.isArray(node["enum"])
    ? node["enum"]
    : "const" in node
      ? [node["const"]]
      : undefined;
  return {
    types:
      typeof type === "string"
        ? new Set([type])
        : Array.isArray(type)
          ? new Set(type.filter((entry): entry is string => typeof entry === "string"))
          : undefined,
    minLength: typeof node["minLength"] === "number" ? node["minLength"] : 0,
    maxLength: typeof node["maxLength"] === "number" ? node["maxLength"] : undefined,
    patterns: typeof node["pattern"] === "string" ? [node["pattern"]] : [],
    enum: values,
    format: typeof node["format"] === "string",
    descriptions: typeof node["description"] === "string" ? [node["description"]] : [],
    properties: new Map(
      Object.entries(isRecord(node["properties"]) ? node["properties"] : {}).map(
        ([key, child]) => [key, [child]] as const,
      ),
    ),
    required: new Set(
      Array.isArray(node["required"])
        ? node["required"].filter((key): key is string => typeof key === "string")
        : [],
    ),
    items: "items" in node ? [node["items"]] : [],
  };
};

/** Both shapes' constraints at once, as `allOf` holds them. */
const bothShapes = (left: SchemaShape, right: SchemaShape): SchemaShape => {
  const properties = new Map(left.properties);
  for (const [key, nodes] of right.properties)
    properties.set(key, [...(properties.get(key) ?? []), ...nodes]);
  return {
    types:
      left.types === undefined
        ? right.types
        : right.types === undefined
          ? left.types
          : new Set([...left.types].filter((type) => right.types?.has(type))),
    minLength: Math.max(left.minLength, right.minLength),
    maxLength:
      left.maxLength === undefined
        ? right.maxLength
        : Math.min(left.maxLength, right.maxLength ?? left.maxLength),
    patterns: [...left.patterns, ...right.patterns],
    enum:
      left.enum === undefined
        ? right.enum
        : right.enum === undefined
          ? left.enum
          : left.enum.filter((value) => right.enum?.includes(value)),
    format: left.format || right.format,
    descriptions: [...left.descriptions, ...right.descriptions],
    properties,
    required: new Set([...left.required, ...right.required]),
    items: [...left.items, ...right.items],
  };
};

const compiledPatterns = new Map<string, RegExp | undefined>();
/** A JSON Schema pattern as a regular expression; undefined when it does not compile here. */
const compiledPattern = (pattern: string) => {
  if (!compiledPatterns.has(pattern)) {
    let compiled: RegExp | undefined;
    for (const flags of ["u", ""])
      try {
        compiled = new RegExp(pattern, flags);
        break;
      } catch {
        compiled = undefined;
      }
    compiledPatterns.set(pattern, compiled);
  }
  return compiledPatterns.get(pattern);
};

const isNullShape = (shape: SchemaShape) =>
  shape.types !== undefined && shape.types.size === 1 && shape.types.has("null");
const isStringShape = (shape: SchemaShape) =>
  shape.types !== undefined && shape.types.size === 1 && shape.types.has("string");
/** Whether a string shape surely accepts `text`. A pattern that does not compile here never does. */
const acceptsText = (shape: SchemaShape, text: string) =>
  !shape.format &&
  text.length >= shape.minLength &&
  (shape.maxLength === undefined || text.length <= shape.maxLength) &&
  (shape.enum === undefined || shape.enum.includes(text)) &&
  shape.patterns.every((pattern) => compiledPattern(pattern)?.test(text) === true);

/** A field as its schema declares it: whether its key is required, and its shapes. */
interface DeclaredField {
  readonly path: string;
  readonly key: string | undefined;
  readonly required: boolean;
  readonly nullable: boolean;
  /** The shapes other than null. */
  readonly shapes: readonly SchemaShape[];
}

/**
 * Every field a JSON Schema declares, at any depth, with the paths `lintOutput` names: properties
 * by name from `$`, array items as `[]`. An array's item is always required.
 */
const declaredFields = (root: unknown): DeclaredField[] => {
  const schema = schemaResolver(root);
  /** `seen` holds the references being expanded, so a definition that refers to itself stops. */
  const expand = (node: unknown, seen: ReadonlySet<string>): SchemaShape[] => {
    if (!isRecord(node) || seen.size > 16) return [ownShape({})];
    let shapes = [ownShape(node)];
    const combine = (alternatives: readonly SchemaShape[]) => {
      shapes = shapes
        .flatMap((shape) => alternatives.map((alternative) => bothShapes(shape, alternative)))
        .slice(0, shapeLimit);
    };
    const reference = node["$ref"];
    const target = schema.reference(node);
    if (target !== undefined && typeof reference === "string" && !seen.has(reference))
      combine(expand(target, new Set([...seen, reference])));
    if (Array.isArray(node["allOf"]))
      for (const branch of node["allOf"]) combine(expand(branch, seen));
    const union = [node["anyOf"], node["oneOf"]].find(Array.isArray);
    if (union !== undefined) combine(union.flatMap((branch: unknown) => expand(branch, seen)));
    return shapes;
  };
  const fields: DeclaredField[] = [];
  /**
   * `references` holds the definitions on the path from the root. A field whose schema names one
   * of them again is recorded but not entered, so a recursive schema is walked once.
   */
  const visit = (
    nodes: readonly unknown[],
    path: string,
    key: string | undefined,
    required: boolean,
    depth: number,
    references: ReadonlySet<string>,
  ) => {
    if (depth > 32 || fields.length >= fieldLimit) return;
    const own = nodes.flatMap((node) => referencesOf(node));
    const repeats = own.some((reference) => references.has(reference));
    const all = expand({ allOf: nodes }, new Set());
    const nullable = all.some(
      (shape) => shape.types?.has("null") === true || shape.enum?.includes(null) === true,
    );
    // Null is recorded once, as `nullable`; the shapes keep the other types and values, and a
    // shape that allowed only null is gone.
    const shapes = all
      .filter((shape) => !isNullShape(shape))
      .map((shape) => ({
        ...shape,
        types:
          shape.types === undefined
            ? undefined
            : new Set([...shape.types].filter((type) => type !== "null")),
        enum: shape.enum?.filter((value) => value !== null),
      }))
      .filter((shape) => shape.enum === undefined || shape.enum.length > 0);
    fields.push({ path, key, required, nullable, shapes });
    if (repeats) return;
    const inner = new Set([...references, ...own]);
    const children = new Map<string, { nodes: unknown[]; required: boolean }>();
    for (const shape of shapes)
      for (const [name, childNodes] of shape.properties) {
        const child = children.get(name);
        if (child === undefined)
          children.set(name, { nodes: [...childNodes], required: shape.required.has(name) });
        else {
          child.nodes.push(...childNodes);
          child.required &&= shape.required.has(name);
        }
      }
    for (const [name, child] of children)
      visit(
        child.nodes,
        path === "$" ? name : `${path}.${name}`,
        name,
        child.required,
        depth + 1,
        inner,
      );
    const items = shapes.flatMap((shape) => shape.items);
    if (items.length > 0) visit(items, `${path}[]`, undefined, true, depth + 1, inner);
  };
  if (isRecord(root)) visit([root], "$", undefined, true, 0, new Set());
  return fields;
};

/**
 * Plain words, which a free-text pattern accepts and a format's pattern does not. The test misses
 * a limited-charset pattern that still accepts plain words, such as letters and spaces only; that
 * is acceptable, since the check is advisory.
 */
const freeText = "plain words";
/** Text a person would read as nothing: empty, or whitespace alone. */
const blankTexts = ["", " ", "\t", "\n"];

/** Whether every shape is a string, so the text checks apply. */
const textField = (field: DeclaredField) =>
  field.shapes.length > 0 && field.shapes.every(isStringShape);

/** A pattern that holds a format, such as a date or a code: one that refuses plain words. */
const holdsFormat = (pattern: string) => compiledPattern(pattern)?.test(freeText) === false;

/**
 * Whether a text field promises a notation, in its description or by a currency's name, that no
 * format, enum or format-holding pattern of its declared schema holds.
 */
const unheldFormat = (field: DeclaredField) =>
  textField(field) &&
  (field.key === undefined || !siteWordingKey.test(field.key)) &&
  field.shapes.some(
    (shape) => promisedNotations(shape.descriptions.join(" "), field.key).length > 0,
  ) &&
  !field.shapes.every(
    (shape) => shape.format || shape.enum !== undefined || shape.patterns.some(holdsFormat),
  );

/** How `output` is looser than `input`, the input field of the same name. */
const looserThan = (output: DeclaredField, input: DeclaredField) => {
  if (!textField(input) || !textField(output)) return false;
  // An enum is held when the output's values are all the input's; a format's pattern when the
  // output repeats it or takes an enum instead. A pattern written another way is a lead to check.
  const inputValues = input.shapes.every((shape) => shape.enum !== undefined)
    ? new Set(input.shapes.flatMap((shape) => shape.enum ?? []))
    : undefined;
  const outputEnum = output.shapes.every((shape) => shape.enum !== undefined);
  if (
    inputValues !== undefined &&
    !(outputEnum && output.shapes.every((shape) => shape.enum?.every((value) => inputValues.has(value))))
  )
    return true;
  // Only a pattern that holds a format, such as a date or a code, must carry over: one that
  // takes plain words, such as one refusing whitespace alone, leaves the field free text.
  const inputPatterns = input.shapes.map((shape) => shape.patterns.filter(holdsFormat));
  if (
    inputValues === undefined &&
    inputPatterns.every((patterns) => patterns.length > 0) &&
    !output.shapes.every(
      (shape) =>
        shape.enum !== undefined ||
        inputPatterns.some((patterns) => patterns.every((pattern) => shape.patterns.includes(pattern))),
    )
  )
    return true;
  const least = (field: DeclaredField) => Math.min(...field.shapes.map((shape) => shape.minLength));
  return least(output) < least(input);
};

/** The last words of a key that name a record's identity, which a list keeps its items by. */
const identityWords: ReadonlySet<string> = new Set([
  "id",
  "key",
  "name",
  "title",
  "number",
  "sku",
  "url",
  "link",
  "href",
]);
/** A key's last word, in lowercase, as `productId` and `product_id` both end in `id`. */
const lastWord = (key: string) =>
  key
    .replace(/([a-z\d])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[_\-\s]+/u)
    .at(-1) ?? "";

/**
 * Advisory checks of a tool's declared JSON Schemas, never of its values, apart from `lintOutput`
 * so a run's output checks and telemetry are unchanged. `loose_text`: a required output string
 * whose schema accepts an empty string or whitespace alone, such as one with no minLength and no
 * pattern. `looser_than_input`: an output field looser than the input field of the same name,
 * found by property name at any depth when only one input field has it: an enum dropped or
 * widened, a format's pattern (one that refuses plain words) neither repeated nor replaced by an
 * enum, or a smaller minLength. `optional_where_input_required`: an output field, found the same
 * way, optional or nullable where the input is required. `unheld_format`: a text field whose
 * description names a notation (`YYYY-MM-DD`, ISO 8601 or ISO 4217), or whose name is a
 * currency's, that no format, enum or pattern refusing plain words holds, so a value in another
 * notation still decodes. `fixed_field`: a field whose schema allows only one value besides null,
 * other than a true or false flag, a field only some of its record's alternatives declare, or one
 * named like an input field. `required_item_field`: a field of a list's items, required and not
 * nullable, other than the item's identity (a name, id, key, title, number or link, by its key's
 * last word), a list, a flag, a field that lists its values or one of `missing`'s entries.
 * `optional_field`: a top-level output field the output may leave out, other than a section the
 * input's `include` lists or whose description starts "Only with `include`", a list's paging
 * field, `missing`, `skipped_items`, `saved_differences` and an input field's `<input>_note`,
 * which the skills make optional. None blocks: whether a field holds a needed value is the
 * publication review's judgment.
 */
export const lintSchemas = (inputSchema: unknown, outputSchema: unknown): OutputFinding[] => {
  const inputs = new Map<string, DeclaredField | undefined>();
  // The sections the `include` input lists, which the core skill makes optional on purpose.
  const sections = new Set<unknown>();
  for (const field of declaredFields(inputSchema)) {
    if (field.key !== undefined)
      inputs.set(field.key, inputs.has(field.key) ? undefined : field);
    if (field.path === "include[]")
      for (const shape of field.shapes) for (const value of shape.enum ?? []) sections.add(value);
  }
  // One finding per path and check, however often a schema reaches the field.
  const findings = new Map<string, OutputFinding>();
  const flag = (path: string, check: OutputCheck) =>
    findings.set(`${check}\u0000${path}`, { path, check, count: 1, blocking: false });
  for (const field of declaredFields(outputSchema)) {
    if (
      field.required &&
      textField(field) &&
      field.shapes.some((shape) => blankTexts.some((text) => acceptsText(shape, text)))
    )
      flag(field.path, "loose_text");
    const input = field.key === undefined ? undefined : inputs.get(field.key);
    if (input?.required && !input.nullable && (!field.required || field.nullable))
      flag(field.path, "optional_where_input_required");
    if (input !== undefined && looserThan(field, input)) flag(field.path, "looser_than_input");
    if (unheldFormat(field)) flag(field.path, "unheld_format");
    if (
      field.required &&
      !field.nullable &&
      field.key !== undefined &&
      field.path.endsWith(`[].${field.key}`) &&
      !field.path.startsWith("missing[]") &&
      !identityWords.has(lastWord(field.key)) &&
      field.shapes.length > 0 &&
      !field.shapes.some(
        (shape) =>
          shape.enum !== undefined || shape.types?.has("array") || shape.types?.has("boolean"),
      )
    )
      flag(field.path, "required_item_field");
    if (
      !field.required &&
      field.key !== undefined &&
      field.path === field.key &&
      !listPagingFields.has(field.key) &&
      !["skipped_items", "saved_differences"].includes(field.key) &&
      !(field.key.endsWith("_note") && inputs.has(field.key.slice(0, -"_note".length))) &&
      !sections.has(field.key) &&
      !field.shapes.some(({ descriptions }) =>
        descriptions.some((text) => text.startsWith("Only with `include")),
      )
    )
      flag(field.path, "optional_field");
  }
  // A true or false flag, a field that tells a union's branches apart and one named like an input
  // field, which holds the caller's choice, may hold one value on purpose.
  for (const [path, field] of declaredValues(outputSchema)) {
    const [value] = field.values;
    if (
      field.values.size === 1 &&
      !field.tag &&
      typeof value !== "boolean" &&
      !inputs.has(keyOfPath(path) ?? path)
    )
      flag(path, "fixed_field");
  }
  return [...findings.values()];
};

/** A finding as the reviewer reads it: with the minter's reason when it overrode it. */
export type ReviewedOutputFinding = OutputFinding;

/**
 * The choices a refusal lists, flagged `cut_choices` when they look like part of the site's list:
 * exactly 50 of them, as a page size makes, or 20 or more that start with a letter in A to Z order
 * and stop before N, as a list read only to its first page or letters does. A list the site really
 * ends there is right as it is, so it never blocks. A refusal keeps at most 100 choices, so 100
 * alone says nothing.
 */
export const lintChoices = (choices: readonly unknown[]): OutputFinding[] => {
  const letters = choices.flatMap((choice) =>
    typeof choice === "string"
      ? (/^[a-z]/u.exec(choice.normalize("NFKD").trimStart().toLowerCase())?.[0] ?? [])
      : [],
  );
  const last = letters.at(-1) ?? "";
  const early =
    letters.length >= 20 &&
    letters.every((letter, index) => index === 0 || letter >= (letters[index - 1] ?? "")) &&
    (letters[0] ?? "") < last &&
    last < "n";
  return choices.length === 50 || early
    ? [{ path: "available", check: "cut_choices", count: 1, blocking: false }]
    : [];
};

/**
 * Applies the minter's overrides: a finding whose path and check an override names keeps its
 * place, with the override's reason, and no longer blocks. `blocking` lists what still refuses
 * publication, and `unmatched` each override that names no finding.
 */
export const applyOutputOverrides = (
  findings: readonly OutputFinding[],
  overrides: readonly OutputOverride[] = [],
) => {
  const reasons = new Map(overrides.map((entry) => [`${entry.check}\u0000${entry.path}`, entry.reason]));
  const reviewed: ReviewedOutputFinding[] = findings.map((finding) => {
    const reason = reasons.get(`${finding.check}\u0000${finding.path}`);
    return reason === undefined ? finding : { ...finding, blocking: false, override: reason };
  });
  const matched = new Set(findings.map((finding) => `${finding.check}\u0000${finding.path}`));
  return {
    findings: reviewed,
    blocking: reviewed.filter((finding) => finding.blocking),
    unmatched: overrides.filter((entry) => !matched.has(`${entry.check}\u0000${entry.path}`)),
  };
};

/** What each check means, in the words the minter and the reviewer read. */
export const outputCheckMeaning: Readonly<Record<OutputCheck, string>> = {
  script: "holds script code",
  css: "holds style rules",
  markup: "holds HTML tags or entities",
  template_residue: "holds a template or serialization leftover such as undefined or [object Object]",
  json_text: "holds JSON as text instead of structured fields",
  invisible_chars: "holds characters that never show, such as a zero-width space, a soft hyphen or a control character",
  garbled_text: "holds text read in the wrong character set, such as \u00C3\u00B6 for \u00F6, \u00E2\u20AC\u2122 for \u2019 or the replacement character \uFFFD",
  untrimmed: "has leading or trailing whitespace or blank lines",
  too_long: "is very long for one field",
  collapsed_text:
    "ends in an ellipsis or holds the label of a control that expands text on its page, so it may have been read collapsed",
  card_text: "repeats most of its sibling fields' values, a whole card's text",
  duplicate_entries:
    "repeats an entry or a run of words, or, on a record's ID, SKU or link field, the same item within one list, such as a sponsored copy of an organic result",
  duplicate_records: "repeats a whole record",
  constant_field:
    "has the same value in every record, and, for a true or false or number field, in the tool's other tested runs' records too when given",
  empty_field:
    "is empty or null in every record checked, this run's and, when given, the tool's other tested runs', so the read may never find it",
  loose_text:
    "is a required string whose declared schema accepts an empty string or whitespace alone",
  format_mismatch:
    "is not in the form its field declares: a format date that is not YYYY-MM-DD, such as a timestamp or the site's own wording, a format date-time that is not ISO 8601 with an offset, a value in another notation than its description names (YYYY-MM-DD, ISO 8601 or ISO 4217), a currency field that is not a three-letter ISO 4217 code, or a timestamp with no offset, or a clock time such as 7:45 PM, alone or within the text of a field about a time such as \"Arrives 8:11-8:26 PM\", or 19:45 in a field named for a time of day, in a record that names no time_zone (a duration such as cook_time 1:30 is not one)",
  case_variant:
    "holds one value in two letter cases across the list, such as paid and Paid, so callers cannot compare it",
  unread_number:
    "holds a number while the same record's number fields whose names begin with its own name less _label or _text are null, so that number's read may have failed",
  cut_choices:
    "lists exactly 50 choices, or 20 or more in A to Z order that stop before N, so it may be only part of the site's list, such as its first page: read the whole list before refusing a value",
  looser_than_input:
    "is declared looser than the input field of the same name: its enum or format pattern dropped, or a smaller minLength",
  optional_where_input_required:
    "is optional or nullable where the input field of the same name is required",
  unheld_format:
    "promises a notation, in its description (YYYY-MM-DD, ISO 8601 or ISO 4217) or as a currency field, that its declared schema does not hold with a pattern, format or enum, so a value in another notation still passes",
  fixed_field: "is declared to hold only one value",
  required_item_field:
    "is a field of a list's items, other than the item's identity, declared required and not nullable",
  optional_field: "is a top-level output field the output may leave out",
};

/**
 * The host's note to the minter after a run returned output with findings: what each one is and
 * how to act on it. Undefined when there are none.
 */
export const outputChecksNotice = (findings: readonly OutputFinding[]) =>
  findings.length === 0
    ? undefined
    : {
        findings: findings.map((finding) => ({
          ...finding,
          meaning: outputCheckMeaning[finding.check],
        })),
        instruction:
          "The host checked every value this run returned. Check each finding against the page. Fix a wrong value at the read in source: read rendered text with visibleText, visibleTexts or readRows, expand collapsed text before reading it and read it back, and scope rows to the main list; never clean a string afterwards. A repeated item ID is often a sponsored copy of an organic result: first check whether the rows are variants or line items that share an ID on purpose, and return a copy once only when it is the same item (pagination skill). A field empty in every record of every tested run was usually read from a collapsed section or a guessed key: check it against a record whose page shows it, then read it from the page's embedded record data or the opened section, or remove it. A check can be wrong: when a value is correct as it is, such as code the tool is meant to return or the page's own text that only resembles code, name its path and check with the reason in finish_build's outputOverrides. A field that holds code or markup on purpose can declare its contentMediaType instead; its findings then name that type and never block. Blocking findings (script, css, markup, template_residue) refuse finish_build until fixed or overridden; publication may also refuse loose_text, looser_than_input, unheld_format, optional_field, empty_field, fixed_field, unread_number and a true or false field's constant_field or a number's 0 until fixed or overridden, and the others never block. format_mismatch and case_variant name a value in another notation than its field promises: convert it in code to the declared form, a date as YYYY-MM-DD, a timestamp as ISO 8601 with an offset, a clock time as a timestamp with its offset (zonedClock), with the zone of the site's own text in time_zone beside it, or, when no zone is known, as the site's local time in a field whose description says it is local time, with an override giving the reason, a currency as its ISO 4217 code, an enum value in lowercase snake_case with the site's wording in a separate *_label field, unless the request states another notation, which an override then names. unheld_format names a field whose description promises a notation its schema does not hold: give it the pattern of that notation, such as Schema.pattern(/^\\d{4}-\\d{2}-\\d{2}$/u) for a date, or a Literal enum. loose_text, looser_than_input, optional_where_input_required and unheld_format judge the declared schema, not a value: type a needed value's field as strictly as the core skill says, and keep a field loose only where the page may genuinely not show its value. required_item_field names a list item's field a site might not show on every item: make it nullable and keep an item that lacks it (core skill, list items). optional_field names a top-level field the output may leave out: declare it required, and nullable where the page may not show it. The publication reviewer reads every finding and every override with its reason.",
      };
