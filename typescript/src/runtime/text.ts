/**
 * Text as a person reads it: characters that never show (zero-width space U+200B, word joiner
 * U+2060, byte order mark U+FEFF and soft hyphen U+00AD) removed, while the zero-width
 * non-joiner and joiner (U+200C, U+200D), which spell words in many scripts and join emoji, stay;
 * a no-break space or any other Unicode space read as a space, runs of spaces and tabs collapsed
 * to one, each line trimmed and empty lines dropped. By default the lines are joined
 * with one space; `lines: true` keeps them, separated by "\n".
 *
 * It is pure and self-contained: the page code of `visibleTextCode` embeds this same function, so a
 * value read over HTTP or from parsed HTML normalizes as one read from the rendered page does.
 */
export const normalizeText = (text: string, options: { readonly lines?: boolean } = {}): string =>
  text
    .replace(/[\u200B\u2060\uFEFF\u00AD]/gu, "")
    .replace(/\r\n?|[\u0085\u2028\u2029]/gu, "\n")
    .replace(/[ \t\v\f\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/gu, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(options.lines === true ? "\n" : " ");

const foldChoice = (text: unknown, keepLeadingDecimalSigns = false): string => {
  const folded = String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .normalize("NFC")
    .replace(/(?<!\p{N})['\u2018\u2019\u02bc](?!\p{N})/gu, "")
    .replace(
      keepLeadingDecimalSigns === true
        ? /(?<!\p{N})(?:[.,](?!\p{N})|[-\u2010-\u2014](?![.,]?\p{N}))/gu
        : /(?<!\p{N})[.,\-\u2010-\u2014](?!\p{N})/gu,
      " ",
    )
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
  return folded === "" ? String(text ?? "").trim() : folded;
};

/**
 * A choice's name folded for matching: case, accents and runs of spaces ignored, apostrophes
 * dropped and the punctuation `.`, `,`, hyphens and dashes read as a space, except next to a
 * digit, so "Joe’s Café" and "joes cafe" name the same option while "-1.5" keeps its sign and
 * point. Text that folds to nothing is kept as written, trimmed.
 *
 * It is pure and self-contained: the page code of `formControlsCode` and `pickerCode` embeds this
 * same function, so every option match folds names alike.
 */
export const foldChoiceText: (text: unknown) => string = foldChoice;

/**
 * A text that is a number followed only by its unit, written one way: the number as written, a
 * space and the unit's short form, so 2 lb, 2lb, 2-lb, 2 LBS. and 2 Pounds are all "2 lb", and
 * .5 lb is ".5 lb", never "5 lb". Any other text is undefined, such as 2, 2 lb bag, Pack of 2,
 * 2-pack or 2 for $5. The units are weights, volumes, lengths, spans of time, counts (ct) and
 * pieces (pc), each by its usual short forms, names and plurals, and the inch and foot marks.
 *
 * It is pure and self-contained: the page code of `formControlsCode` and `pickerCode` embeds this
 * same function, so both pickers read a unit alike.
 */
export const unitAmount = (text: unknown): string | undefined => {
  const units =
    "lb,pound|oz,ounce|fl oz,fluid ounce|mg,milligram|g,gram|kg,kilo,kilogram|ml,milliliter,millilitre|l,liter,litre|" +
    "gal,gallon|qt,quart|pt,pint|mm,millimeter,millimetre|cm,centimeter,centimetre|m,meter,metre|km,kilometer,kilometre|" +
    "in,inch,inches,\",”,″|ft,foot,feet,',’,′|yd,yard|mi,mile|min,minute|h,hr,hour|day|wk,week|mo,month|" +
    "yr,year|night|ct,count|pc,piece";
  const read = String(text ?? "").toLowerCase().replace(/\.(?!\p{N})/gu, " ").replace(/\s+/gu, " ").trim();
  const [, number, unit = ""] = /^(\p{N}*[.,]?\p{N}+)[ -]?(\p{L}+(?: \p{L}+)?|["'”’″′])$/u.exec(read) ?? [];
  const short = (name: string) => units.split("|").find((forms) => forms.split(",").includes(name))?.split(",")[0];
  const known = short(unit) ?? (unit.length > 2 && unit.endsWith("s") ? short(unit.slice(0, -1)) : undefined);
  return number === undefined || known === undefined ? undefined : `${number} ${known}`;
};

const foldOptionText = (text: string, keepLeadingDecimalSigns = false) =>
  foldChoice(text.replace(/″|′′|''|’’/gu, '"'), keepLeadingDecimalSigns);
const unspaceOptionText = (folded: string) => folded.replace(/(?<!\p{N})\s|\s(?!\p{N})/gu, "");

type OptionMatchOptions = {
  readonly aliases?: readonly (readonly string[])[];
  readonly descriptorWords?: readonly string[];
};

/**
 * Every complete match for a value, keeping the site's original labels and order. Unlike
 * `matchOption` without options, this keeps spacing variants alongside an exact spelling and
 * never returns a near match. `aliases` groups complete spellings the site uses for the same
 * value. `descriptorWords` may account for extra words in a label, but cannot drop a word the
 * caller supplied. Select multiple matches together only in a filter where the site supports it.
 */
export const matchEquivalentOptions = (
  value: string,
  labels: readonly string[],
  options: OptionMatchOptions = {},
): readonly string[] => {
  const fold = (text: string) => foldOptionText(text, true);
  const keyOf = (text: string) => unspaceOptionText(fold(text));
  const wanted = keyOf(value);
  if (wanted === "") return [];
  const descriptors = new Set(options.descriptorWords?.map(fold));
  const required = fold(value).split(" ").filter((word) => descriptors.has(word));
  const keys = new Set([wanted]);
  for (const group of options.aliases ?? []) {
    if (!group.some((name) => keyOf(name) === wanted)) continue;
    for (const name of group) {
      let kept = 0;
      for (const word of fold(name).split(" ")) {
        if (word === required[kept]) kept++;
      }
      const key = keyOf(name);
      if (kept === required.length && key !== "") keys.add(key);
    }
  }

  const complete = (key: string, words: readonly string[]) => {
    let offsets = new Set([0]);
    for (const word of words) {
      const next = descriptors.has(word) ? new Set(offsets) : new Set<number>();
      for (const offset of offsets) {
        const part = /^\p{N}/u.test(word) && /\p{N}$/u.test(key.slice(0, offset)) ? ` ${word}` : word;
        if (key.startsWith(part, offset)) next.add(offset + part.length);
      }
      if (next.size === 0) return false;
      offsets = next;
    }
    return offsets.has(key.length);
  };
  return labels.filter((label) => {
    const folded = fold(label);
    if (keys.has(unspaceOptionText(folded))) return true;
    if (descriptors.size === 0) return false;
    const words = folded.split(" ");
    return [...keys].some((key) => complete(key, words));
  });
};

type OptionMatch =
  | { readonly status: "matched"; readonly label: string }
  | { readonly status: "ambiguous" | "missing"; readonly candidates: readonly string[] };

const optionMatchResult = (found: readonly string[], labels: readonly string[]): OptionMatch =>
  found.length === 1 && found[0] !== undefined
    ? { status: "matched", label: found[0] }
    : { status: found.length > 1 ? "ambiguous" : "missing", candidates: found.length > 1 ? found : labels };

/**
 * The one option among `labels`, such as an item's sizes, variants or packs, that the caller's
 * `value` names. A label equal to the value, both read by `foldChoiceText` with an inch mark kept
 * apart from a foot mark, wins, even when longer labels hold it. Otherwise each number, with its
 * sign, point or slash, binds to the unit word right after it, else right before it: a unit as
 * `unitAmount` reads it, or a pack (pk, and the N of pack of N). Next wins a label equal to the
 * value once units are written one way, where a number the value gives with no unit takes the one
 * unit the labels write for that number wherever they hold it, if it is always the same, and also a
 * unit they carry to it, below, when the value carries none. So 3x3 names 3"x3" over 3"x3"
 * (Pack of 2), and 3x3 in over 3x3 in (Pack of 2). Otherwise a label matches when it has each of
 * the value's other words; writes each of the value's amounts, a number with its unit, and holds it
 * at least as often as the value gives it; and has each number the value gives with no unit exactly
 * once, where the value holds it only once, with or without a unit. Beside such a label, a label
 * whose words and amounts the value all holds, at least as often, with symbols such as ™ dropped,
 * and that holds each amount the value gives, matches too, but never alone, so example market finds
 * both Example Market Express and Example™, while no onions never names Onions, and cola zero 12 oz
 * never names Cola Zero. With none, labels equal to the
 * value but for the units of the numbers it gives none, such as 3"x3" and 3'x3' for 3x3, are
 * ambiguous when there are two or more. A length written once, after its number, for numbers an x
 * joins, as in 3x3 in or 3 in x 3, is carried to each of them, in the value and in each label, but
 * otherwise only to rule labels out: a label must hold each amount the value then reads at least as
 * often, and a carried unit never narrows several matches down to one. When none of these match, a
 * label equal to the value once every space not between two digits is removed matches, so 16 oz
 * cold brew names 16oz ColdBrew but 29 59 never names 2959, and two or more such labels are
 * ambiguous. When none match that way either, labels match as above once "&" reads as "and" and
 * symbols such as ™ and stars are dropped, so cheese and macaroni names Macaroni & Cheese™, its
 * words in any order, and with none again, once "w/" reads as "with" and "w/o" or "w/out" as
 * "without", so burger with cheese names Burger w/ Cheese. When all this names no one label and
 * the value names no price, labels match as above with each price they show, a currency sign and
 * its amount such as +$0.50 or (+$0.75), dropped, so cheese names Cheese +$0.50 over Extra Cheese
 * +$0.75, and the labels as given come back. One match is `matched`, with
 * its label; several are `ambiguous`, with them as `candidates`, and none is `missing`, with every
 * label. Passing `options` instead uses only the complete matches from `matchEquivalentOptions`,
 * with the same result shape.
 */
export const matchOption = (
  value: string,
  labels: readonly string[],
  settings?: OptionMatchOptions,
): OptionMatch => {
  if (settings !== undefined) return optionMatchResult(matchEquivalentOptions(value, labels, settings), labels);

  const unit = (word = "") => (/^(?:pack|pk)s?$/u.test(word) ? "pk" : unitAmount(`1 ${word}`)?.slice(2));
  const isNumber = (token: string) => /^[-+]?\.?\p{N}/u.test(token);
  const count = (list: readonly string[], item: string) => list.filter((entry) => entry === item).length;
  const length = /^(?:mm|cm|m|km|in|ft|yd|mi)$/u;
  const read = (text: string) => {
    // "pack of 2" reads as "2 pk", so the 2 binds to the pack and not to a number before it.
    const folded = foldOptionText(text)
      .replace(/\b(?:pack|pk)s? of (\p{N}+(?:[.,]\p{N}+)*)/gu, "$1 pk")
      .replace(/(?<!\p{L})fl(?:uid)? (?:oz|ounces?)(?!\p{L})/gu, "fl oz");
    const tokens =
      folded.match(/(?:(?<![\p{L}\p{N}])[-+]?\.?)?\p{N}+(?:[.,/⁄]\p{N}+)*|fl oz|\p{L}+|(?<=\p{N})["'”’″′]/gu) ?? [];
    const bound = new Set<number>();
    const units = new Map<number, number>();
    for (const [index, token] of tokens.entries()) {
      if (!isNumber(token)) continue;
      const at = [index + 1, index - 1].find((next) => !bound.has(next) && unit(tokens[next]) !== undefined);
      if (at === undefined) continue;
      bound.add(at);
      units.set(index, at);
    }
    const keys = tokens.map((token) => unit(token) ?? token);
    // Each number with its unit, if any, and whether that unit follows it, and each other word, in order.
    const parts = keys.flatMap((key, index) => {
      const at = units.get(index);
      const own = at === undefined ? undefined : keys[at];
      return bound.has(index) ? [] : [{ key, unit: own, carried: own, after: at !== index - 1 }];
    });
    // A length written once after numbers an x joins, as in 3x3 in, is carried to each of them.
    for (const step of [-2, 2]) {
      const order = [...parts.entries()];
      for (const [index, part] of step < 0 ? order : order.reverse()) {
        const across = parts[index + step];
        const joined =
          parts[index + step / 2]?.key === "x" && across?.after === true && length.test(across.carried ?? "");
        if (part.carried === undefined && isNumber(part.key) && joined) part.carried = across.carried;
      }
    }
    const amounts = (field: "unit" | "carried") =>
      parts.flatMap((part) => (part[field] === undefined ? [] : [`${part.key} ${part[field]}`]));
    const bare = parts.flatMap((part) => (part.unit === undefined && isNumber(part.key) ? [part.key] : []));
    const words = keys.filter((key, index) => !isNumber(key) && !bound.has(index));
    // Each word, and each number with its unit, if any.
    const terms = parts.map((part) => (part.unit === undefined ? part.key : `${part.key} ${part.unit}`));
    return { text, tokens, keys, parts, stated: amounts("unit"), carried: amounts("carried"), bare, words, terms };
  };
  // Whether `outer` holds each of the words and amounts in `inner`, at least as often.
  const within = (inner: readonly string[], outer: readonly string[]) =>
    inner.length > 0 && inner.every((term) => count(outer, term) >= count(inner, term));
  const unspaced = (text: string) => unspaceOptionText(foldOptionText(text));
  const plain = (text: string) => text.replace(/&/gu, " and ").replace(/\p{So}/gu, " ");
  const spelled = (text: string) =>
    text
      .replace(/(?<![\p{L}\p{N}])w\/o(?:ut)?(?![\p{L}\p{N}])/giu, " without ")
      .replace(/(?<![\p{L}\p{N}])w\//giu, " with ");
  const price = String.raw`[-+]?\s?\p{Sc}\s?\p{N}+(?:[.,]\p{N}+)*`;
  const unpriced = (text: string) => text.replace(new RegExp(String.raw`\(\s*${price}\s*\)|${price}`, "gu"), " ");
  // The labels that match as above once `change` rewrites the value and each label.
  const rewritten = (change: (text: string) => string) => {
    if (wanted.tokens.length === 0 || [value, ...labels].every((text) => change(text) === text)) return [];
    const inner = matchOption(change(value), labels.map(change));
    const found = inner.status === "matched" ? [inner.label] : inner.status === "ambiguous" ? inner.candidates : [];
    return labels.filter((label) => found.includes(change(label)));
  };
  const result = (matched: readonly string[]) => {
    // With none, the labels equal to the value once every space not between two digits is removed.
    const spaced = matched.length > 0 ? matched : labels.filter((label) => unspaced(label) === unspaced(value));
    // With none, the labels that match once "&" reads as "and" and symbols such as ™ are dropped.
    const anded = spaced.length > 0 ? spaced : rewritten(plain);
    // With none, the labels that match once "w/" reads as "with" and "w/o" or "w/out" as "without".
    const worded = anded.length > 0 ? anded : rewritten(spelled);
    // With no one match and no price in the value, the labels that match with each price they show dropped.
    const priced = worded.length === 1 || unpriced(value) !== value ? [] : rewritten(unpriced);
    return optionMatchResult(priced.length > 0 ? priced : worded, labels);
  };
  const wanted = read(value);
  const options = labels.map(read);
  const same = labels.filter((label) => foldOptionText(label) === foldOptionText(value));
  if (same.length > 0 || wanted.tokens.length === 0) return result(same);
  // The one unit the labels write for a number wherever they hold it, if it is always the same.
  const unitOf = (key: string, field: "unit" | "carried") => {
    const given = new Set(
      options.flatMap((option) => option.parts.filter((part) => part.key === key)).map((part) => part[field]),
    );
    return given.size === 1 ? [...given][0] : undefined;
  };
  // A unit carried to the value only rules labels out: a label must hold each amount the value then
  // reads at least as often, with its own units carried too.
  const fits = (option: (typeof options)[number]) =>
    wanted.carried.every((amount) => count(option.carried, amount) >= count(wanted.carried, amount));
  const alike = (loose: boolean) =>
    options.filter(
      (option) =>
        fits(option) &&
        option.parts.length === wanted.parts.length &&
        wanted.parts.every(
          (part, index) =>
            option.parts[index]?.key === part.key &&
            (part.carried === undefined
              ? loose || option.parts[index]?.carried === unitOf(part.key, "carried")
              : option.parts[index]?.unit === (part.unit ?? unitOf(part.key, "unit"))),
        ),
    );
  const strict = alike(false);
  if (strict.length > 0) return result(strict.map((option) => option.text));
  const holding = options.filter(
    (option) =>
      wanted.stated.every(
        (amount) => count(option.stated, amount) > 0 && count(option.carried, amount) >= count(wanted.stated, amount),
      ) &&
      wanted.bare.every((number) => count(option.tokens, number) === 1 && count(wanted.keys, number) === 1) &&
      wanted.words.every((word) => option.keys.includes(word)),
  );
  // Beside them, never alone, a label whose words and amounts the value all holds, read with symbols
  // such as ™ dropped, and that fits the value's amounts, such as a shorter name.
  const matches =
    holding.length === 0
      ? holding
      : options.filter(
          (option) =>
            holding.includes(option) ||
            (fits(option) && within(read(option.text.replace(/\p{So}/gu, " ")).terms, wanted.terms)),
        );
  // With none, labels equal to the value but for the units of the numbers it gives none fit equally,
  // so two or more are ambiguous, and one alone is never a match.
  const loose = alike(true);
  if (matches.length === 0 && loose.length > 1) return result(loose.map((option) => option.text));
  // A carried unit never narrows several matches down to one.
  const kept = matches.filter(fits);
  return result((kept.length === 1 && matches.length > 1 ? matches : kept).map((option) => option.text));
};

/**
 * Whether `shown`, text read from the page, names what `wanted` names, as a person reads them.
 * Case, accents on Latin, Greek and Cyrillic letters, spacing and apostrophes are ignored, and so
 * are periods, commas and hyphens between letters, while marks that change a word in other scripts,
 * such as Hindi, Thai and Japanese, still count. A set of named character references, for letters
 * with accents and for common punctuation, spaces and symbols, plus numbered ones, read in either
 * text as the characters a browser shows for them, so `&eacute;t&eacute;` matches `été`, `&#x27;`
 * and `&rsquo;` match `'` and `&amp;` matches `&`, while one escaped twice, such as `&amp;eacute;`,
 * decodes once, and any other name stays as written. Left-to-right and right-to-left marks drop.
 * A word `shown` writes short, such as St for Saint or Blvd for Boulevard, matches the full word in
 * `wanted` when it starts with the same letter, keeps its letters in order, is at most half as long
 * and lacks a letter the full word has, so X never stands for XX. This holds only for words of
 * Latin letters, never inside an email, domain or file name. A short word in `wanted` never matches
 * a longer one in `shown`, so a wanted Pen never matches a shown Pencil. Both texts need the same
 * number of words in the same order, and a word holding a digit or another symbol, such as a slash
 * or a bracket, must be the same word, so 12 never matches 123, C++ never matches C and Blue/Green
 * never matches Blue Green. A space, hyphen, dash, slash or parentheses between digits is one
 * separator, whichever it is, so 29 59, 29-59 and 29/59 match, and so do (317) 555-1234 and
 * 317-555-1234, but the groups it separates count: 1/12 never matches 11/2, 1 234 never matches
 * 12 34 and 2959 never matches 29 59. One period or comma between a number's digits is its
 * decimal mark, whichever it is, and zeros after it drop, so 1,5 matches 1.5, 28,0 matches 28 and
 * 8,20 matches 8.2, while 1,5 never matches 15, 1,25 never matches 1.2 and 10.0 never matches 100.
 * Three digits after a lone mark may be thousands, so 1,250 and 1.250 stay as written and never
 * match 1.25, and a number right after a letter is a code, so v2.10 never matches v2.1. Compare
 * dates and amounts with `readBackMatches`, which reads them as values. & reads as and, except
 * with `{ rewrite: true }`.
 *
 * With `{ rewrite: true }`, `shown` is the site's own version of a value the tool typed, `wanted`,
 * such as an address the site standardized as it was entered, and the answer is whether it kept
 * everything the caller gave. It only tells a rewrite that reformatted the value from one that
 * changed it, and never decides whether a write goes on. Every word and number of `wanted` must
 * appear in `shown`, in order. A word may be written short or in full either way, with the same
 * first letter, its letters in order and a short form of two letters or more, at most three fifths
 * as long as the full word, lacking a letter the full word has, and of two letters when it is the
 * full word's start. So Parkway
 * matches PKWY, Suite matches STE and St matches Street, either way, while Main never matches
 * Martin, Mainland or M, Larkspur never matches Lark, Oakwood never matches Oak and Avenue never
 * matches Ave. A number reads as above and keeps its groups, though the site may pad a group of a
 * grouped number with zeros, as 01/12 for 1/12, or add thousands commas to a bare one, as 1,420
 * for 1420, and three or more groups split by periods, as in 555.123.4567, are groups as a hyphen
 * splits them. A bare number of seven digits or more, a phone or account number, may come back
 * grouped, so 5551234567 matches (555) 123-4567, but a shorter one never does and a grouped one
 * never comes back regrouped or bare, so 1420 never matches 14-20 and 29-59 never matches 2959.
 * What the site adds is a change, a word holding a digit, a unit or a place alike, so Apt 4 never
 * matches Apt 4B, and 1420 Larkspur Rd never matches 1420-2 Larkspur Rd or 1420 Larkspur Rd
 * Apt 2, with three exceptions: a word of one or two Latin letters between two of the caller's,
 * as 100 N Main St adds N to 100 Main St; a country code before a number, as +1 before
 * (555) 123-4567; and one more group after a postal code of five digits or more that ends the
 * caller's value, so 46204 matches 46204-1234. Other punctuation is ignored. A dropped or changed
 * word or number fails, so 1420 Oak Road, Springfield never matches 1420 Oak Rd, Riverton, except
 * a country code the caller typed where the site shows none, and the four digits after a ZIP code
 * of five that ends both values, so 46204-1234 matches 46204. An email, domain or file name, or a
 * `wanted` with no letter or digit, compares as it does without the option.
 *
 * With `{ ignoreClockTimes: true }`, each time of day written with a colon or with am or pm, such
 * as 7:21pm, 7 p.m. or 19:21, and each count of minutes or hours, such as 6 min or 25–40 minutes,
 * leaves both texts first, ranges included, so a choice whose time moved with the clock still
 * matches when every other word and number is the same. A number after a currency sign stays,
 * and a range's first number leaves only as an hour from 1 to 12 joined to the second by a dash
 * with no space, so a date before a time stays. Use it only for a choice whose shown time moves
 * with the clock, since two times of day, or two lengths of time, the caller chose between match
 * too.
 *
 * With `{ query: true }`, `shown` is a site's echo of a search query, `wanted`, such as its results
 * heading or search box: double quotation marks leave both texts, and single letters split by
 * periods alone, as in A.B., also match the letters joined, AB, so a query the site echoes only
 * in its own format matches. Use it only for a query's echo, since a name or value a tool checks
 * before acting stays exact on these marks.
 *
 * It is pure and self-contained, so page code can embed it.
 */
export const sameText = (
  shown: string,
  wanted: string,
  options: {
    readonly rewrite?: boolean;
    readonly ignoreClockTimes?: boolean;
    readonly query?: boolean;
  } = {},
): boolean => {
  // Character references read, in one pass, as the characters a browser shows for them: a set of
  // named ones, in any case, and numbered ones, 128 to 159 as Windows-1252 and zero, a surrogate or
  // a number past the last character as U+FFFD. Any other name stays as written. rankByWords holds
  // the same function, so page code can embed either alone.
  const decodeReferences = (text: string): string => {
    if (!text.includes("&")) return text;
    const named: Readonly<Record<string, string>> = {
      amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", ensp: "\u2002",
      emsp: "\u2003", thinsp: "\u2009", shy: "\u00ad", lrm: "\u200e", rlm: "\u200f",
      lsquo: "\u2018", rsquo: "\u2019", sbquo: "\u201a", ldquo: "\u201c", rdquo: "\u201d",
      bdquo: "\u201e", laquo: "\u00ab", raquo: "\u00bb", ndash: "\u2013", mdash: "\u2014",
      hellip: "\u2026", middot: "\u00b7", bull: "\u2022", szlig: "\u00df", aelig: "\u00e6",
      oelig: "\u0153", oslash: "\u00f8", eth: "\u00f0", thorn: "\u00fe", copy: "\u00a9",
      reg: "\u00ae", trade: "\u2122", euro: "\u20ac", pound: "\u00a3", yen: "\u00a5",
      cent: "\u00a2", deg: "\u00b0", times: "\u00d7", iexcl: "\u00a1", iquest: "\u00bf",
    };
    // A name for a letter with an accent, such as eacute or Ccedil, is the letter and its mark.
    const marks: Readonly<Record<string, string>> = {
      grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308",
      ring: "\u030a", caron: "\u030c", cedil: "\u0327",
    };
    // The characters of 128 to 159 in Windows-1252, five of them unassigned and kept.
    const windows1252 =
      "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
      "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";
    return text.replace(
      /&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/giu,
      (reference: string, digits?: string, hexDigits?: string, name = "") => {
        if (digits !== undefined || hexDigits !== undefined) {
          const code = digits !== undefined ? Number(digits) : parseInt(hexDigits ?? "", 16);
          if (code >= 0x80 && code <= 0x9f) return windows1252[code - 0x80] ?? reference;
          const lost = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
          return lost ? "\ufffd" : String.fromCodePoint(code);
        }
        const lower = name.toLowerCase();
        if (Object.hasOwn(named, lower)) return named[lower] ?? reference;
        const mark = lower.slice(1);
        return Object.hasOwn(marks, mark) ? name.slice(0, 1) + (marks[mark] ?? "") : reference;
      },
    );
  };
  shown = decodeReferences(String(shown ?? ""));
  wanted = decodeReferences(String(wanted ?? ""));
  if (options?.ignoreClockTimes === true) {
    // The same times readBackMatches leaves out: a time of day, an hour before am or pm, the
    // first hour of such a range, and a count of minutes or hours.
    const times =
      /(?<![\p{N}\p{Sc}:.,])(?<!\p{Sc}\s)(?:\p{N}{1,2}(?::\p{N}{2}){1,2}(?:\s*[ap]\.?\s?m\.?)?|\p{N}{1,2}\s*[ap]\.?\s?m\.?|(?:1[0-2]|0?[1-9])(?=[-\u2010-\u2014]\p{N}{1,2}(?::\p{N}{2})?\s*[ap]\.?\s?m\.?(?![\p{L}\p{N}]))|\p{N}+(?:\s*[-\u2010-\u2014]\s*\p{N}+)?\s*(?:minutes?|mins?|hours?|hrs?)\.?)(?![\p{L}\p{N}:])/giu;
    shown = String(shown ?? "").replace(times, " ");
    wanted = String(wanted ?? "").replace(times, " ");
  }
  // One period or comma between a number's digits is its decimal mark: the number reads with a
  // point and without the zeros after it, so 1,50 reads 1.5 and 28,0 reads 28. Three digits after
  // a lone mark may be thousands, as in 1,250, and a number right after a letter is a code, as in
  // v2.10, so both stay as written. rankByWords reads numbers the same way.
  const decimal = (number: string, whole: string, fraction: string) => {
    if (fraction.length === 3) return number;
    const kept = fraction.replace(/0+$/u, "");
    return kept === "" ? whole : `${whole}.${kept}`;
  };
  // `joinInitials` reads single letters split by periods alone, as in A.B., as the letters
  // joined, AB.
  const fold = (text: string, joinInitials = false) => {
    const raw = String(text ?? "").replace(/[\u00AD\u200B\u200E\u200F\u2060\uFEFF]/gu, "");
    const quoted =
      options?.query === true
        ? raw
            .normalize("NFKD")
            .replace(/["\u00AB\u00BB\u2039\u203A\u201C-\u201F\u301D-\u301F]/gu, " ")
        : raw;
    const read = joinInitials
      ? quoted.replace(
          /(?<![\p{L}\p{M}\p{N}.])\p{L}\p{M}*(?:\.\p{L}\p{M}*)+\.?(?!\.?[\p{L}\p{M}\p{N}])/gu,
          (initials) => initials.replace(/\./gu, ""),
        )
      : quoted;
    const folded = read
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/gu, "")
      .normalize("NFC")
      .toLowerCase()
      .replace(/&/gu, options?.rewrite === true ? "&" : " and ")
      .replace(/(?<!\p{N})['\u2018\u2019\u02bc](?!\p{N})/gu, "")
      .replace(/(?<!\p{N})[.,\-\u2010\u2011\u2012\u2013\u2014](?!\p{N})/gu, " ")
      .replace(/(?<![\p{L}\p{N}.,])(\p{N}+)[.,](\p{N}+)(?!\p{N}|[.,]\p{N})/gu, decimal)
      .replace(/\s+/gu, " ")
      .trim();
    return folded === "" ? raw.trim() : folded;
  };
  // A space, hyphen, dash, slash or parentheses between digits is one separator, written as a
  // hyphen, and the opening parenthesis of a group such as (317) before more digits goes. The
  // groups stay, so 1/12 never reads as 11/2.
  const groupDigits = (text: string) =>
    text
      .replace(/\((?=\p{N}+\)[\s/\-\u2010-\u2014]*\p{N})/gu, "")
      .replace(/(?<=\p{N})[\s/()\-\u2010-\u2014]+(?=\p{N})/gu, "-");
  // One word writes another short: same first letter, its letters in order in the other word,
  // which holds a letter it lacks, and at most half as long when `halfLength` holds, three fifths
  // otherwise.
  const shortens = (short: string, full: string, halfLength: boolean) => {
    const latin = /^\p{Script=Latin}+$/u.test(short + full);
    if (!latin || short[0] !== full[0] || [...full].every((letter) => short.includes(letter)))
      return false;
    if (halfLength ? short.length * 2 > full.length : short.length * 5 > full.length * 3)
      return false;
    let next = 0;
    for (const letter of full) if (letter === short[next]) next++;
    return next === short.length;
  };
  // An email, domain or file name is a literal: none of its words reads as short for another. A
  // period before two letters marks one; an abbreviation's own periods, as in D.C., do not.
  const both = String(shown ?? "") + " " + String(wanted ?? "");
  const literal = /@|[\p{L}\p{N}]\.\p{L}{2}/u.test(both);
  // Words and numbers, a number keeping a period or comma between its digits and a word holding
  // a digit, such as 4b, staying one word, `mixed`. A number that follows another across
  // separators alone continues it, `joined`, and so does each group of three or more split by
  // periods alone, as in 555.123.4567. `plus` marks a number written after a plus sign.
  type Part = { text: string; number: boolean; mixed: boolean; joined: boolean; plus: boolean };
  const parts = (text: string) => {
    const folded = fold(text);
    const found: Part[] = [];
    let end = 0;
    for (const match of folded.matchAll(
      /(?:\p{N}+(?:[.,]\p{N}+)*|[\p{L}\p{M}\u200C\u200D]+)+/gu,
    )) {
      const gap = folded.slice(end, match.index);
      end = (match.index ?? 0) + match[0].length;
      const number = /^\p{N}+(?:[.,]\p{N}+)*$/u.test(match[0]);
      const mixed = !number && /\p{N}/u.test(match[0]);
      const previous = found[found.length - 1];
      const joined = number && previous?.number === true && /^[\s/()\-\u2010-\u2014]*$/u.test(gap);
      const groups = /^\p{N}+(?:\.\p{N}+){2,}$/u.test(match[0]) ? match[0].split(".") : [match[0]];
      groups.forEach((group, index) =>
        found.push({
          text: group,
          number,
          mixed,
          joined: joined || index > 0,
          plus: number && index === 0 && gap.endsWith("+"),
        }),
      );
    }
    return found;
  };
  // The site's version keeps each of the caller's words and numbers, in order. A number the
  // caller gave starts one of the site's with the same groups, one by one; a bare one of seven
  // digits or more, a phone or account number, may also be the site's whole number, grouped, as
  // 5551234567 is (555) 123-4567. What the site adds is a change, except a word of one or two
  // Latin letters between two of the caller's, a country code before a number, and one more
  // group after a postal code of five digits or more that ends the caller's value.
  const kept = (site: readonly Part[], given: readonly Part[]) => {
    const items: Part[][] = [];
    for (const part of given) {
      const last = items[items.length - 1];
      if (part.joined && last !== undefined) last.push(part);
      else items.push([part]);
    }
    const tail = items[items.length - 1];
    const end = site[site.length - 1];
    if (tail?.length === 2 && /^\p{N}{5}$/u.test(tail[0]?.text ?? "") && /^\p{N}{4}$/u.test(tail[1]?.text ?? "") && end?.joined === false && end.text === tail[0]?.text)
      tail.pop();
    // A country code: one to three digits after a plus sign, before the groups of a number.
    const country = (part: Part | undefined) =>
      part !== undefined && part.plus && !part.joined && /^\p{N}{1,3}$/u.test(part.text);
    const countryAt = (index: number) => country(site[index]) && site[index + 1]?.joined === true;
    // Whether a number starts at the site's part `index`, on its own or after a country code.
    const opens = (index: number) => site[index]?.joined === false || countryAt(index - 1);
    // The site writes a word short or in full, the short form at most three fifths as long. A
    // short form is two letters or more, and one that is the full word's start has two letters,
    // as St for Street, so Oak never stands for Oakwood, nor Main for Mainland.
    const sameWord = (there: string, typed: string) => {
      if (there === typed) return true;
      const [short, full] = there.length < typed.length ? [there, typed] : [typed, there];
      if (short.length < 2 || (short.length > 2 && full.startsWith(short))) return false;
      return shortens(short, full, false);
    };
    // The site writes a bare number with thousands commas, as 1,420 for 1420, or pads a group of
    // a grouped number with zeros, as 01/12 for 1/12.
    const sameNumber = (there: string, typed: string, grouped: boolean) => {
      if (there === typed) return true;
      if (!/^\p{N}+$/u.test(typed)) return false;
      if (grouped) {
        const padding = there.slice(0, there.length - typed.length);
        return there.length > typed.length && /^0+$/u.test(padding) && there.endsWith(typed);
      }
      return /^\p{N}{1,3}(?:,\p{N}{3})+$/u.test(there) && there.replace(/,/gu, "") === typed;
    };
    // How many of the site's parts from `start` the caller's item takes, or 0 when it does not
    // fit there.
    const fits = (item: readonly Part[], start: number): number => {
      const first = item[0];
      if (first === undefined || (first.number && !opens(start))) return 0;
      if (first.number && item.length === 1 && /^\p{N}{7,}$/u.test(first.text)) {
        let end = start + 1;
        while (site[end]?.joined === true) end++;
        const whole = site.slice(start, end).map((there) => there.text);
        if (end - start > 1 && whole.join("") === first.text) return end - start;
      }
      // A country code the caller typed may be left out, as 555-123-4567 for +1 555 123 4567,
      // when the site shows none.
      if (country(first) && item.length > 1 && !country(site[start]) && !countryAt(start - 1))
        return fits(item.slice(1), start);
      const all = item.every((part, offset) => {
        const there = site[start + offset];
        if (there === undefined || there.number !== part.number || there.mixed !== part.mixed)
          return false;
        if (part.number) {
          const grouped = item.length > 1;
          return (offset === 0 || there.joined) && sameNumber(there.text, part.text, grouped);
        }
        return part.mixed ? there.text === part.text : sameWord(there.text, part.text);
      });
      return all ? item.length : 0;
    };
    let at = 0;
    for (const [index, item] of items.entries()) {
      let start = at;
      let taken = 0;
      while (start < site.length && (taken = fits(item, start)) === 0) start++;
      if (taken === 0) return false;
      for (let added = at; added < start; added++) {
        const part = site[added];
        const inserted =
          index > 0 && part !== undefined && /^\p{Script=Latin}{1,2}$/u.test(part.text);
        if (!inserted && !(added === start - 1 && countryAt(added))) return false;
      }
      at = start + taken;
    }
    const last = items[items.length - 1];
    const postal = last?.length === 1 && /^\p{N}{5,}$/u.test(last[0]?.text ?? "");
    const extra = site.slice(at);
    return (
      extra.length === 0 ||
      (extra.length === 1 && postal && extra[0]?.joined === true && /^\p{N}+$/u.test(extra[0].text))
    );
  };
  const compare = (joinInitials: boolean) => {
    if (options?.rewrite === true && !literal && !joinInitials) {
      const given = parts(wanted);
      if (given.length > 0) return kept(parts(shown), given);
    }
    const a = groupDigits(fold(shown, joinInitials)).split(" ");
    const b = groupDigits(fold(wanted, joinInitials)).split(" ");
    return (
      a.length === b.length &&
      a.every(
        (word, index) =>
          word === b[index] || (!literal && !joinInitials && shortens(word, b[index] ?? "", true)),
      )
    );
  };
  // A query's echo may also join letters the query split by periods, or split letters it joined,
  // when every word is then the same.
  return compare(false) || (options?.query === true && !literal && compare(true));
};

/**
 * `text` with its character references read as the characters `sameText` reads them as, each
 * accented letter one character (NFC). Text with none stays exactly as it is.
 */
export const readReferences = (text: string): string => {
  // Character references read as sameText reads them, by the same function.
  const decodeReferences = (text: string): string => {
    if (!text.includes("&")) return text;
    const named: Readonly<Record<string, string>> = {
      amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", ensp: "\u2002",
      emsp: "\u2003", thinsp: "\u2009", shy: "\u00ad", lrm: "\u200e", rlm: "\u200f",
      lsquo: "\u2018", rsquo: "\u2019", sbquo: "\u201a", ldquo: "\u201c", rdquo: "\u201d",
      bdquo: "\u201e", laquo: "\u00ab", raquo: "\u00bb", ndash: "\u2013", mdash: "\u2014",
      hellip: "\u2026", middot: "\u00b7", bull: "\u2022", szlig: "\u00df", aelig: "\u00e6",
      oelig: "\u0153", oslash: "\u00f8", eth: "\u00f0", thorn: "\u00fe", copy: "\u00a9",
      reg: "\u00ae", trade: "\u2122", euro: "\u20ac", pound: "\u00a3", yen: "\u00a5",
      cent: "\u00a2", deg: "\u00b0", times: "\u00d7", iexcl: "\u00a1", iquest: "\u00bf",
    };
    // A name for a letter with an accent, such as eacute or Ccedil, is the letter and its mark.
    const marks: Readonly<Record<string, string>> = {
      grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308",
      ring: "\u030a", caron: "\u030c", cedil: "\u0327",
    };
    // The characters of 128 to 159 in Windows-1252, five of them unassigned and kept.
    const windows1252 =
      "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
      "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";
    return text.replace(
      /&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/giu,
      (reference: string, digits?: string, hexDigits?: string, name = "") => {
        if (digits !== undefined || hexDigits !== undefined) {
          const code = digits !== undefined ? Number(digits) : parseInt(hexDigits ?? "", 16);
          if (code >= 0x80 && code <= 0x9f) return windows1252[code - 0x80] ?? reference;
          const lost = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
          return lost ? "\ufffd" : String.fromCodePoint(code);
        }
        const lower = name.toLowerCase();
        if (Object.hasOwn(named, lower)) return named[lower] ?? reference;
        const mark = lower.slice(1);
        return Object.hasOwn(marks, mark) ? name.slice(0, 1) + (marks[mark] ?? "") : reference;
      },
    );
  };
  const read = decodeReferences(text);
  return read === text ? text : read.normalize("NFC");
};

/**
 * How much of `query`'s words each of `texts` holds, by BM25 (Okapi BM25 with k1 1.2 and b 0.75,
 * and Lucene's word weight), with `texts` as the set that weighs each word: a word few of them
 * hold counts for more. Each score is the text's BM25 score for the query over the query's own
 * score as a text, so a text holding every word of the query once and no other scores 1, it falls
 * as the query's words go missing or the text adds others, and 0 is a text sharing no word with
 * it. A text that repeats the query's words can score above 1, as "Smith Smith Smith" does for
 * Smith. Apart from the numbers rule below, ranking texts by it ranks them by plain BM25.
 *
 * Character references read as `sameText` reads them, and words as `foldChoiceText` reads names:
 * case, accents, apostrophes and periods, commas and hyphens between letters are ignored, and
 * left-to-right and right-to-left marks drop. A whole text that names one date, such as
 * "Nov 5, 2026", "5 November 2026", "2026-11-05" or "25/11/2026", is one word, that date, unless
 * its day and month could be either way round, as in "03/04/2026". A whole text of 7 to 15 digits
 * with only spaces, periods, hyphens, brackets and a leading +, other than a decimal number such
 * as 1500000.00 or 1234567.8, is one word, all its digits, so a phone or account number matches
 * however it is spaced, and 14155551234 never matches 4155551234. Thousands commas and currency
 * symbols are dropped, and one period or comma between a number's digits is its decimal mark, as
 * `sameText` reads it, with the zeros after it dropped, so $1,250.00 matches 1250, ¥1,500,000
 * matches 1500000, 1,50 matches 1.5 and 28,0 matches 28, while 1,250 is 1250 and 1.250 stays as
 * written. An email, domain or file name, a word whose digits are joined by a slash, period or
 * hyphen, such as 1.5 or ACCT-0042, and a number with a sign before or after it, such as -5 or 5+,
 * each stay one word, so 12 never matches 123 or 1.2, 1234567.8 never matches 12345678, and 5
 * never matches -5. A run of single letters is one word, so U.S.A. matches USA. A standalone &
 * reads as and. A word holding a letter of Korean, Chinese, Japanese or Thai, scripts written
 * without spaces between words, also counts as half a word in a text whose words, joined with no
 * space, contain it, so 젤 제거 and 젤제거 match 손젤제거, 손젤제거 matches 손젤 제거, and 大杯
 * still matches 大杯 above 超大杯. A word of any other script matches only whole.
 *
 * Numbers must match exactly: a text whose words holding a digit, read as above, are not the
 * query's, the same ones in the same order, scores 0 whatever else it shares. So 125 Main St never
 * matches 123 Main St, 500000 never matches 300000, "Adults 2 Children 1" never matches
 * "Adults 1 Children 2", and "5 15" never matches 5. The words around them may move, so
 * "Main St 123" matches "123 Main St". Any other word counts only by its BM25 weight, so a
 * negation such as "not" or "non" is one more word.
 *
 * It is pure and self-contained, so page code can embed it.
 */
export const rankByWords = (query: string, texts: readonly string[]): number[] => {
  const months: Readonly<Record<string, number>> = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    sept: 9,
    oct: 10,
    nov: 11,
    dec: 12,
  };
  const weekdays: Readonly<Record<string, number>> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const monthOf = (name: string) => months[name] ?? months[name.slice(0, 3)] ?? 0;
  // The ISO date a whole text names, or "" for none, an impossible date or an unclear order.
  const dateOf = (text: string): string => {
    let rest = text.normalize("NFC").toLowerCase().replace(/,/gu, " ").replace(/\s+/gu, " ").trim();
    let weekday: number | undefined;
    const named = /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s+(.*)$/u.exec(rest);
    if (named !== null) {
      weekday = weekdays[named[1] ?? ""];
      rest = named[2] ?? "";
    }
    let year = 0;
    let month = 0;
    let day = 0;
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(rest);
    const numeric = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/u.exec(rest);
    const monthFirst = /^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\d{4})$/u.exec(rest);
    const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?\s+(\d{4})$/u.exec(rest);
    if (iso !== null) [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    else if (numeric !== null) {
      const first = Number(numeric[1]);
      const second = Number(numeric[2]);
      year = Number(numeric[3]);
      if (first > 12 && second <= 12) [day, month] = [first, second];
      else if ((second > 12 && first <= 12) || first === second) [month, day] = [first, second];
      else return "";
    } else if (monthFirst !== null && monthOf(monthFirst[1] ?? "") > 0)
      [month, day, year] = [monthOf(monthFirst[1] ?? ""), Number(monthFirst[2]), Number(monthFirst[3])];
    else if (dayFirst !== null && monthOf(dayFirst[2] ?? "") > 0)
      [day, month, year] = [Number(dayFirst[1]), monthOf(dayFirst[2] ?? ""), Number(dayFirst[3])];
    else return "";
    const at = new Date(Date.UTC(year, month - 1, day));
    if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return "";
    if (weekday !== undefined && at.getUTCDay() !== weekday) return "";
    return at.toISOString().slice(0, 10);
  };
  const foldCase = (word: string) =>
    word.normalize("NFKD").replace(/[\u0300-\u036f]/gu, "").normalize("NFC").toLowerCase();
  const foldName = (word: string) => {
    const folded = foldCase(word)
      .replace(/(?<!\p{N})['\u2018\u2019\u02bc](?!\p{N})/gu, "")
      .replace(/(?<!\p{N})[.,\-\u2010\u2011\u2012\u2013\u2014](?!\p{N})/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    return folded === "" ? word.trim() : folded;
  };
  // One period or comma between a number's digits is its decimal mark, as sameText reads it:
  // the number reads with a point and without the zeros after it, and three digits after a lone
  // mark, or a number right after a letter, stay as written.
  const decimal = (number: string, whole: string, fraction: string) => {
    if (fraction.length === 3) return number;
    const kept = fraction.replace(/0+$/u, "");
    return kept === "" ? whole : `${whole}.${kept}`;
  };
  // Character references read as sameText reads them, by the same function, so page code can embed
  // either alone.
  const decodeReferences = (text: string): string => {
    if (!text.includes("&")) return text;
    const named: Readonly<Record<string, string>> = {
      amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", ensp: "\u2002",
      emsp: "\u2003", thinsp: "\u2009", shy: "\u00ad", lrm: "\u200e", rlm: "\u200f",
      lsquo: "\u2018", rsquo: "\u2019", sbquo: "\u201a", ldquo: "\u201c", rdquo: "\u201d",
      bdquo: "\u201e", laquo: "\u00ab", raquo: "\u00bb", ndash: "\u2013", mdash: "\u2014",
      hellip: "\u2026", middot: "\u00b7", bull: "\u2022", szlig: "\u00df", aelig: "\u00e6",
      oelig: "\u0153", oslash: "\u00f8", eth: "\u00f0", thorn: "\u00fe", copy: "\u00a9",
      reg: "\u00ae", trade: "\u2122", euro: "\u20ac", pound: "\u00a3", yen: "\u00a5",
      cent: "\u00a2", deg: "\u00b0", times: "\u00d7", iexcl: "\u00a1", iquest: "\u00bf",
    };
    // A name for a letter with an accent, such as eacute or Ccedil, is the letter and its mark.
    const marks: Readonly<Record<string, string>> = {
      grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308",
      ring: "\u030a", caron: "\u030c", cedil: "\u0327",
    };
    // The characters of 128 to 159 in Windows-1252, five of them unassigned and kept.
    const windows1252 =
      "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
      "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";
    return text.replace(
      /&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/giu,
      (reference: string, digits?: string, hexDigits?: string, name = "") => {
        if (digits !== undefined || hexDigits !== undefined) {
          const code = digits !== undefined ? Number(digits) : parseInt(hexDigits ?? "", 16);
          if (code >= 0x80 && code <= 0x9f) return windows1252[code - 0x80] ?? reference;
          const lost = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
          return lost ? "\ufffd" : String.fromCodePoint(code);
        }
        const lower = name.toLowerCase();
        if (Object.hasOwn(named, lower)) return named[lower] ?? reference;
        const mark = lower.slice(1);
        return Object.hasOwn(marks, mark) ? name.slice(0, 1) + (marks[mark] ?? "") : reference;
      },
    );
  };
  const wordsOf = (text: string): string[] => {
    const raw = decodeReferences(String(text ?? ""))
      .replace(/[\u200B\u200E\u200F\u2060\uFEFF\u00AD]/gu, "")
      .replace(/[\s\u0085]+/gu, " ")
      .trim();
    const date = dateOf(raw);
    if (date !== "") return ["date:" + date];
    // A phone or account number is all its digits, the word a bare number or an amount also gives.
    // A decimal number keeps its point.
    if (/^[+\d\s().-]+$/u.test(raw) && !/^\d+\.\d+$/u.test(raw)) {
      const digits = raw.replace(/\D/gu, "");
      if (digits.length >= 7 && digits.length <= 15) return [digits];
    }
    const spaced = raw
      .replace(/(?<![\p{L}\p{N},])(\d{1,3}(?:,\d{3})+)(?!\p{N})/gu, (number) => number.replace(/,/gu, ""))
      .replace(/(?<![\p{L}\p{N}.,])(\p{N}+)[.,](\p{N}+)(?!\p{N}|[.,]\p{N})/gu, decimal)
      .replace(/[$\u20AC\u00A3\u00A5\u20B9]/gu, " ")
      .replace(/(?<![\p{L}\p{N}])[&\uFE60\uFF06](?![\p{L}\p{N}])/gu, " and ");
    const words: string[] = [];
    for (const piece of spaced.split(" ")) {
      const word = piece.replace(/^[("'\u2018\u201C[]+|[)"'\u2019\u201D\].,;:!?\u2026]+$/gu, "");
      if (word === "") continue;
      const literal =
        /@|[\p{L}\p{N}]\.\p{L}{2,}/u.test(word) ||
        (/\p{N}/u.test(word) && /^[+-]?[\p{L}\p{N}]+(?:[/.-][\p{L}\p{N}]+)+$/u.test(word)) ||
        /^[+-]\p{N}|\p{N}[+-]$/u.test(word);
      if (literal) words.push(foldCase(word));
      else words.push(...foldName(word).split(/[^\p{L}\p{N}\p{M}+#&%]+/u).filter(Boolean));
    }
    // A run of single letters, as in U.S.A., is one word.
    const joined: string[] = [];
    for (let at = 0; at < words.length; at++) {
      if (!/^\p{L}$/u.test(words[at] ?? "") || !/^\p{L}$/u.test(words[at + 1] ?? "")) {
        joined.push(words[at] ?? "");
        continue;
      }
      let run = "";
      while (/^\p{L}$/u.test(words[at] ?? "")) run += words[at++];
      joined.push(run);
      at--;
    }
    return joined;
  };
  const docs = texts.map(wordsOf);
  const asked = wordsOf(query);
  // A word holding a letter of a script written without spaces between words, Korean, Chinese,
  // Japanese or Thai, is also held, as half a word, by a text whose words joined with no space
  // contain it, and weighs by the texts that hold it either way.
  const unspacedScript = /[\p{scx=Hang}\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}]/u;
  const spaceless = docs.map((doc) => doc.join(""));
  const k1 = 1.2;
  const b = 0.75;
  const holding = new Map<string, number>();
  let total = 0;
  for (const doc of docs) {
    total += doc.length;
    for (const word of new Set(doc)) holding.set(word, (holding.get(word) ?? 0) + 1);
  }
  for (const word of new Set(asked)) {
    if (unspacedScript.test(word))
      holding.set(word, spaceless.filter((text) => text.includes(word)).length);
  }
  const average = docs.length === 0 ? 1 : Math.max(total / docs.length, 1e-9);
  const weight = (word: string) => {
    const held = holding.get(word) ?? 0;
    return Math.log(1 + (docs.length - held + 0.5) / (held + 0.5));
  };
  const score = (doc: readonly string[]) => {
    if (asked.length === 0 || doc.length === 0) return 0;
    const counts = new Map<string, number>();
    for (const word of doc) counts.set(word, (counts.get(word) ?? 0) + 1);
    const norm = k1 * (1 - b + (b * doc.length) / average);
    const flat = doc.join("");
    let sum = 0;
    for (const word of asked) {
      const part = unspacedScript.test(word) && flat.includes(word) ? 0.5 : 0;
      const count = counts.get(word) ?? part;
      if (count > 0) sum += (weight(word) * count * (k1 + 1)) / (count + norm);
    }
    return sum;
  };
  // The text's numbers, as read above, must be the query's: the same ones in the same order.
  const numbersOf = (words: readonly string[]) => words.filter((word) => /\p{N}/u.test(word));
  const numbers = numbersOf(asked);
  const sameNumbers = (doc: readonly string[]) => {
    const held = numbersOf(doc);
    return held.length === numbers.length && held.every((word, index) => word === numbers[index]);
  };
  const own = score(asked);
  return docs.map((doc) => (own === 0 || !sameNumbers(doc) ? 0 : score(doc) / own));
};

/**
 * Whether text read back from the page, `shown`, confirms `wanted`: `sameText(shown, wanted)`
 * holds, or `shown` holds enough of `wanted`'s words, a `rankByWords` score for `wanted` of 0.7 or
 * more with `shown` as the only text. `wanted` is the label of the option the tool picked when it
 * picked one, and the caller's value otherwise, since California never confirms a caller's CA
 * that the tool picked as California. Case, accents, spacing and punctuation between letters are
 * ignored, and character references read as their characters, on both steps. The second step
 * accepts the wanted words in another order and among other words: a one-word value is confirmed
 * by text that adds up to two words to it, and text that drops one of the wanted words is not,
 * unless the value has eleven words or more. So a wanted name inside a longer one, such as Lakeside in North
 * Lakeside, is confirmed. `shown` must hold the numbers `wanted` holds and no others, in the same
 * order: dates, phone numbers, amounts and decimals as `rankByWords` reads them, so 1,875 confirms
 * 1875 and a site's 1,50 confirms a caller's 1.5, and other numbers the same, so 125 Main St never
 * confirms 123 Main St, 1,5 never confirms 15 and "5 15" never confirms 5.
 * With `{ ignoreClockTimes: true }`, the times `sameText` leaves out with that option leave both
 * texts first, for both steps.
 * It calls `sameText` and `rankByWords`, so page code that embeds it embeds those two first.
 */
export const readBackMatches = (
  shown: string,
  wanted: string,
  options: { readonly ignoreClockTimes?: boolean } = {},
): boolean => {
  if (options?.ignoreClockTimes === true) {
    // The same times sameText leaves out with ignoreClockTimes.
    const times =
      /(?<![\p{N}\p{Sc}:.,])(?<!\p{Sc}\s)(?:\p{N}{1,2}(?::\p{N}{2}){1,2}(?:\s*[ap]\.?\s?m\.?)?|\p{N}{1,2}\s*[ap]\.?\s?m\.?|(?:1[0-2]|0?[1-9])(?=[-\u2010-\u2014]\p{N}{1,2}(?::\p{N}{2})?\s*[ap]\.?\s?m\.?(?![\p{L}\p{N}]))|\p{N}+(?:\s*[-\u2010-\u2014]\s*\p{N}+)?\s*(?:minutes?|mins?|hours?|hrs?)\.?)(?![\p{L}\p{N}:])/giu;
    shown = String(shown ?? "").replace(times, " ");
    wanted = String(wanted ?? "").replace(times, " ");
  }
  return sameText(shown, wanted) || (rankByWords(wanted, [shown])[0] ?? 0) >= 0.7;
};

/**
 * The ways people commonly write `value`, itself first: each word or phrase that has a usual other
 * written form is tried in each of them, such as St for Street or Saint, Ave for Avenue, Intl for
 * International, Ctr for Center or Centre, Mt for Mount, Ft for Fort, 5th for Fifth (First to
 * Twentieth), II for 2 (II to XIX, as I, V, X and XX also stand for letters or sizes, such as
 * X-Large, and never for a number that opens the value or follows Apt, Unit, Suite or #, as a
 * house or unit number does) and & for and, either way. A US state's or Canadian province's code and name, such as
 * IL and Illinois, NY and New York, or DC, D.C. and Washington DC, count only where a place ends
 * the value, alone or before a postal code or country, so the word "in" or "me" inside a name
 * never reads as a state. Every form but the first is folded as
 * `foldChoiceText` folds, lower case and with `.`, `,` and hyphens between letters read as spaces.
 * At most 32 forms: past
 * that, the first words keep the value's own form and the last words' forms are kept, since a
 * place's code, which counts only at the end, is the form a picker most often needs. With
 * `options.places` set to "after-words", a place's code and name are tried only after another word
 * of the value, so a lone Ontario or Washington DC keeps its own form; with "never", never.
 *
 * It is pure and self-contained: the page code of `pickerCode` embeds this same function, so a
 * picker tries each form of the caller's value against the site's options.
 */
export const spellingsOf = (
  value: string,
  options: { readonly places?: "end" | "after-words" | "never" } = {},
): string[] => {
  const placeMode = options.places ?? "end";
  const raw = String(value ?? "").replace(/\s+/gu, " ").trim();
  if (raw === "") return [];
  const words = raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/(?<!\p{N})['‘’ʼ](?!\p{N})/gu, "")
    .replace(/&/gu, " & ")
    .replace(/(?<!\p{N})[.,\-‐‑‒–—](?!\p{N})/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  const ordinals = [
    "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth",
    "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth",
    "eighteenth", "nineteenth", "twentieth",
  ];
  const romans = "i ii iii iv v vi vii viii ix x xi xii xiii xiv xv xvi xvii xviii xix".split(" ");
  const suffix = (n: number) => (n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th");
  // Forms of one word or phrase that read alike anywhere in a value.
  const anywhere: readonly (readonly string[])[] = [
    ["st", "street"],
    ["st", "saint"],
    ["ave", "avenue"],
    ["intl", "international"],
    ["ctr", "center", "centre"],
    ["mt", "mount"],
    ["ft", "fort"],
    ["&", "and"],
    ...ordinals.map((word, index) => [`${index + 1}${suffix(index + 1)}`, word]),
  ];
  const numerals = romans.flatMap((numeral, at) => (numeral.length > 1 ? [[String(at + 1), numeral]] : []));
  // A place's code and names, which read alike only where a place ends the value.
  const places: readonly (readonly string[])[] = [
    "al alabama|ak alaska|az arizona|ar arkansas|ca california|co colorado|ct connecticut|de delaware",
    "fl florida|ga georgia|hi hawaii|id idaho|il illinois|in indiana|ia iowa|ks kansas|ky kentucky",
    "la louisiana|me maine|md maryland|ma massachusetts|mi michigan|mn minnesota|ms mississippi",
    "mo missouri|mt montana|ne nebraska|nv nevada|nh new hampshire|nj new jersey|nm new mexico",
    "ny new york|nc north carolina|nd north dakota|oh ohio|ok oklahoma|or oregon|pa pennsylvania",
    "ri rhode island|sc south carolina|sd south dakota|tn tennessee|tx texas|ut utah|vt vermont",
    "va virginia|wa washington|wv west virginia|wi wisconsin|wy wyoming",
    "dc d c washington dc washington d c district of columbia",
    "ab alberta|bc british columbia|mb manitoba|nb new brunswick|nl newfoundland and labrador",
    "ns nova scotia|nt northwest territories|nu nunavut|on ontario|pe prince edward island",
    "qc quebec|sk saskatchewan|yt yukon",
  ]
    .flatMap((line) => line.split("|"))
    .map((entry) =>
      entry.startsWith("dc ")
        ? ["dc", "d c", "washington dc", "washington d c", "district of columbia"]
        : [entry.slice(0, 2), entry.slice(3)],
    );
  // A place ends the value when only postal codes or a country follow it.
  const tail = /^(?:\p{N}{3,}(?:-\p{N}+)?|[a-z]\p{N}[a-z]|\p{N}[a-z]\p{N}|usa|us|canada)$/u;
  const endsValue = (end: number) => words.slice(end).every((word) => tail.test(word));
  const holds = (at: number, phrase: readonly string[]) =>
    phrase.every((word, offset) => words[at + offset] === word);
  // Each form of the longest word or phrase with other forms that starts at `at`.
  const formsAt = (at: number): { readonly length: number; readonly forms: string[][] } => {
    let best: { length: number; forms: string[][] } = { length: 1, forms: [[words[at] ?? ""]] };
    const consider = (groups: readonly (readonly string[])[], place: boolean, keep: boolean) => {
      for (const group of groups)
        for (const form of group) {
          const phrase = form.split(" ");
          if (phrase.length < best.length || !holds(at, phrase)) continue;
          if (place && !endsValue(at + phrase.length)) continue;
          const others = keep ? group.filter((other) => other !== form).map((other) => other.split(" ")) : [];
          if (phrase.length > best.length) best = { length: phrase.length, forms: [phrase] };
          for (const other of others)
            if (!best.forms.some((known) => known.join(" ") === other.join(" "))) best.forms.push(other);
        }
    };
    consider(anywhere, false, true);
    // A number that opens the value or follows Apt, Unit, Suite or #, as a house or unit number
    // does, keeps its own form.
    const own =
      /^\p{N}+$/u.test(words[at] ?? "") && (at === 0 || /^(?:apt|unit|suite|#)$/u.test(words[at - 1] ?? ""));
    if (!own) consider(numerals, false, true);
    // A place the value opens with keeps its own form after words only, but still spans its words.
    if (placeMode !== "never") consider(places, true, placeMode === "end" || at > 0);
    return best;
  };
  const forms: string[] = [];
  const walk = (at: number, spelled: readonly string[]) => {
    if (forms.length >= 32) return;
    if (at >= words.length) {
      forms.push(spelled.join(" "));
      return;
    }
    const { length, forms: each } = formsAt(at);
    for (const form of each) walk(at + length, [...spelled, ...form]);
  };
  walk(0, []);
  return [...new Set([raw, ...forms.slice(1)])];
};

/**
 * The one option among `options`, a site's own list of US states or Canadian provinces as it
 * labels them, that is the place the caller's `value` names: the option written as the value, or
 * the same state or province by its code or name, as `spellingsOf` reads a place, with case,
 * accents, spaces and punctuation ignored. So MA names Massachusetts and Michigan names MI, while
 * Massachusetts never names Maine and Michigan never names Massachusetts. It never takes a closest
 * option: with none, it returns the refusal `pickRefusal` takes, listing every option as
 * `available`. Options that are one place, such as MA and Massachusetts, take the first listed.
 */
export const matchState = (
  value: string,
  options: readonly string[],
):
  | { readonly picked: true; readonly label: string }
  | {
      readonly picked: false;
      readonly reason: "option_missing";
      readonly wanted: string;
      readonly available: readonly string[];
      readonly matches: readonly string[];
    } => {
  // The ʻokina, as in Hawaiʻi, is a letter to Unicode, so it is dropped here as an apostrophe is.
  const key = (text: string) => foldChoiceText(text).replace(/&/gu, " and ").replace(/[^\p{L}\p{N}]|\u02bb/gu, "");
  // A text's own key and, for a lone US state or Canadian province, its code's and names' keys: the
  // forms `spellingsOf` adds for a place and for nothing else.
  const names = (text: string) => {
    const own = spellingsOf(text, { places: "never" });
    const place = spellingsOf(text).filter((form) => !own.includes(form));
    return [text, ...place].map(key).filter((name) => name !== "");
  };
  const wanted = names(value);
  const label = options.find((option) => names(option).some((name) => wanted.includes(name)));
  return label === undefined
    ? { picked: false, reason: "option_missing", wanted: value, available: options, matches: [] }
    : { picked: true, label };
};
