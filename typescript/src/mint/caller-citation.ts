import type { ReviewedTaskUpdate } from "../guardian/task-update.js";

/**
 * How many words in a row of the request's own text a `caller_input` report's intent repeats to
 * cite the caller's instruction; a shorter request is cited whole.
 */
const quotedWords = 4;
/**
 * A Chinese, Japanese or Korean character. Chinese and Japanese put no spaces between words, and a
 * Korean word holds several syllables, so each character is its own word and counts as half of
 * one: a quote needs eight in a row.
 */
const cjk = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;
const halves = (word: string) => (cjk.test(word) ? 1 : 2);
/** The most input field names read, and how deep, so a large input stays cheap to check. */
const maximumFields = 2_000;
const maximumDepth = 12;

/**
 * Lowercase words, with a camelCase or snake_case name split into its words and each Chinese,
 * Japanese or Korean character a word of its own.
 */
const words = (text: string): readonly string[] =>
  text
    .normalize("NFKC")
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .replace(new RegExp(cjk.source, "gu"), " $& ")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/** Every field name the input holds, nested ones included, never a value. */
const fieldNames = (input: unknown): readonly string[] => {
  const names: string[] = [];
  const pending: { readonly value: unknown; readonly depth: number }[] = [
    { value: input, depth: 0 },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, depth } = next;
    if (typeof value !== "object" || value === null || depth >= maximumDepth) continue;
    for (const [key, child] of Object.entries(value)) {
      if (!Array.isArray(value)) names.push(key);
      if (names.length >= maximumFields) return names;
      pending.push({ value: child, depth: depth + 1 });
    }
  }
  return names;
};

/** The intent's words, spaced so that a run of words matches whole words only. */
const spoken = (intent: string) => ` ${words(intent).join(" ")} `;

/** Whether the spoken intent holds this run of words, in order. */
const says = (said: string, run: readonly string[]) =>
  run.length > 0 && said.includes(` ${run.join(" ")} `);

/**
 * Whether the spoken intent repeats four words in a row of the text, or all of it when the text is
 * shorter but holds at least `fewest` words, a Chinese, Japanese or Korean character counting as
 * half a word.
 */
const quotes = (said: string, text: string, fewest = 1): boolean => {
  const asked = words(text);
  const total = asked.reduce((sum, word) => sum + halves(word), 0);
  if (total < fewest * 2) return false;
  const needed = Math.min(quotedWords * 2, total);
  for (let start = 0; start < asked.length; start++) {
    let end = start;
    for (let count = 0; count < needed; end++) {
      const word = asked[end];
      if (word === undefined) return false;
      count += halves(word);
    }
    if (says(said, asked.slice(start, end))) return true;
  }
  return false;
};

/**
 * Whether a `caller_input` report's intent cites the caller's own request: it names a field the
 * task's input holds, or repeats four words in a row of the request's text, or all of it when the
 * text is shorter. Case, punctuation, spacing and camelCase or snake_case names are ignored.
 */
export const citesCallerRequest = (
  intent: string | undefined,
  requestText: string,
  input: unknown,
): boolean => {
  if (intent === undefined) return false;
  const said = spoken(intent);
  if (fieldNames(input).some((name) => says(said, words(name)))) return true;
  return quotes(said, requestText);
};

/** The texts an intent may quote to cite an accepted update: its own, and its confirming answers'. */
const updateTexts = (update: ReviewedTaskUpdate): readonly string[] => [
  update.summary,
  ...update.changes.flatMap((change) =>
    "text" in change && change.text !== undefined ? [change.text] : [],
  ),
  ...update.confirmation.flatMap(({ answer, other, note }) => [
    ...(typeof answer === "string"
      ? [answer]
      : "confirmed" in answer
        ? answer.text === undefined
          ? []
          : [answer.text]
        : answer),
    ...(other === undefined ? [] : [other]),
    ...(note === undefined ? [] : [note]),
  ]),
];

/**
 * Whether a `caller_input` report's intent cites a task update the owner confirmed in an answer:
 * an accepted update whose `confirmedBy` named an answered question, so its `confirmation` holds
 * that answer. The intent names its revision, such as "revision 2", or repeats four words in a row
 * of its summary, of a change it makes or of the answer that confirmed it, or all of such a text
 * when it is shorter. A one-word text, such as an answer "Yes", is too short to quote.
 */
export const citesConfirmedUpdate = (
  intent: string | undefined,
  updates: readonly ReviewedTaskUpdate[],
): boolean => {
  if (intent === undefined) return false;
  const said = spoken(intent);
  return updates.some(
    (update) =>
      update.confirmation.length > 0 &&
      (says(said, ["revision", String(update.revision)]) ||
        updateTexts(update).some((text) => quotes(said, text, 2))),
  );
};
