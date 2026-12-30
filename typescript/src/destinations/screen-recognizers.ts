import { createHash } from "node:crypto";
import { Option, Schema } from "effect";
import { consentBanners } from "../browser/consent-banners.js";
import { optionalScreenRegExps } from "../browser/optional-screens.js";

// A site's screens as a library of recognizers: a screen the site shows only sometimes, how to tell
// it, what to do there and where it may show. A build or repair adds a recognizer for a screen it
// saw, and only appends, each entry keyed by a hash of its own content, so two writers never collide
// and no entry is ever changed; an entry is removed only to keep a library within its cap
// (`appendScreenRecognizers`). A run closes, or fails on, only the screens its library recognizes;
// a screen it doesn't recognize is never clicked by that check (`screensCode`, `unknown_screen`),
// short of the one try `optionalScreens` gives a dialog with only an acknowledgement that keeps a
// step from ending.
//
// A recognizer is the site's, never a person's: whoever records one stores only what every visit
// shows, never a name, an address, an account or order number, an email or any other personal or
// account text the screen holds. `checkScreenRecognizer` refuses what it can tell holds a value (a
// digit, an at sign, a currency sign, a query, text past its length), but cannot tell a person's
// name from other words.

/**
 * The roles a recognizer's landmark may name: a dialog's, which the runtime's look before each
 * action finds by itself.
 */
export const ScreenLandmarkRole = Schema.Literal("dialog", "alertdialog");
export type ScreenLandmarkRole = typeof ScreenLandmarkRole.Type;

/** A landmark: an element's role and its accessible name, as the page names it. */
export const ScreenLandmark = Schema.Struct({ role: ScreenLandmarkRole, name: Schema.String });
export type ScreenLandmark = typeof ScreenLandmark.Type;

/**
 * A page address a screen shows on: its origin alone, matched exactly, and a bare path it starts
 * with. A site that gives each account its own subdomain needs a recognizer per subdomain, or one
 * told by its landmark and phrases with no address.
 */
export const ScreenUrl = Schema.Struct({ origin: Schema.String, path: Schema.optional(Schema.String) });
export type ScreenUrl = typeof ScreenUrl.Type;

/**
 * How a screen is told: by the page's address (`url`), its landmark (`landmark`), phrases it shows
 * (`text`, each as the page shows it, value-free), or a consent platform's own banner (`vendor`,
 * the platform's name in `consentBanners`). A site's recognizer needs two of `url`, `landmark` and
 * `text`; only the shared library's recognizes a screen by its vendor alone.
 */
export const ScreenMatch = Schema.Struct({
  url: Schema.optional(ScreenUrl),
  landmark: Schema.optional(ScreenLandmark),
  text: Schema.optional(Schema.Array(Schema.String)),
  vendor: Schema.optional(Schema.String),
});
export type ScreenMatch = typeof ScreenMatch.Type;

/** A control by its role and accessible name, or a consent platform's own reject control. */
export const ScreenControl = Schema.Union(
  Schema.Struct({ role: Schema.Literal("button", "link"), name: Schema.String }),
  Schema.Struct({ vendor: Schema.Literal("reject") }),
);
export type ScreenControl = typeof ScreenControl.Type;

/**
 * What a run does on a screen: close it through a control that dismisses it (`dismiss`) or turns
 * down what it offers (`decline`), or fail the step with a reason (`fail`), such as a screen that
 * says the site is closed for maintenance.
 */
export const ScreenHandler = Schema.Union(
  Schema.Struct({ kind: Schema.Literal("dismiss", "decline"), control: ScreenControl }),
  Schema.Struct({ kind: Schema.Literal("fail"), reason: Schema.String }),
);
export type ScreenHandler = typeof ScreenHandler.Type;

/** Where a screen may show: at any step, or only after one of the named steps. */
export const ScreenWhere = Schema.Union(
  Schema.Struct({ any: Schema.Literal(true) }),
  Schema.Struct({ after: Schema.Array(Schema.String) }),
);
export type ScreenWhere = typeof ScreenWhere.Type;

/**
 * One stored recognizer, format 1. `source` says whether a build or repair recorded it from a
 * screen it saw (`recorded`) or it is the shared library's (`shared`). `limit` bounds its closes in
 * one call. `safety` is the one class format 1 knows, `dismiss_only`: its control never submits a
 * form, accepts, buys, places, pays, confirms or deletes, which a run checks again on the page.
 */
export const ScreenRecognizerEntry = Schema.Struct({
  format: Schema.Literal(1),
  kind: Schema.Literal("screen"),
  key: Schema.String,
  source: Schema.Literal("recorded", "shared"),
  name: Schema.String,
  match: ScreenMatch,
  handler: ScreenHandler,
  where: ScreenWhere,
  limit: Schema.Int.pipe(Schema.between(1, 5)),
  safety: Schema.Literal("dismiss_only"),
});
export type ScreenRecognizerEntry = typeof ScreenRecognizerEntry.Type;

/** What a recognizer is made from: every field of an entry but its format, kind and key. */
export type ScreenRecognizerFields = Omit<ScreenRecognizerEntry, "format" | "kind" | "key">;

/** Code-unit order, the same on every host whatever its locale. */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** JSON with every object's keys sorted and undefined dropped: the same value is the same bytes. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner)
            .filter(([, field]) => field !== undefined)
            .sort(([a], [b]) => byCodeUnit(a, b)),
        )
      : inner,
  );
const keyOf = (content: unknown) => createHash("sha256").update(canonical(content)).digest("hex").slice(0, 32);

/** A phrase as recognizers compare it: spaces folded, case ignored. */
export const screenPhrase = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The entry for a recognizer, keyed by its content: built from its named fields only, so nothing
 * else a caller's object holds is keyed or stored.
 */
export const screenRecognizerEntry = (fields: ScreenRecognizerFields): ScreenRecognizerEntry => {
  const { url, landmark, vendor } = fields.match;
  const text = fields.match.text?.map(screenPhrase).filter((phrase) => phrase !== "");
  const match: ScreenMatch = {
    ...(url === undefined ? {} : { url: { origin: url.origin, ...(url.path === undefined ? {} : { path: url.path }) } }),
    ...(landmark === undefined ? {} : { landmark: { role: landmark.role, name: landmark.name } }),
    ...(text === undefined || text.length === 0 ? {} : { text: [...new Set(text)].sort(byCodeUnit) }),
    ...(vendor === undefined ? {} : { vendor }),
  };
  const { handler: given } = fields;
  const handler: ScreenHandler =
    given.kind === "fail"
      ? { kind: given.kind, reason: given.reason }
      : {
          kind: given.kind,
          control: "vendor" in given.control ? { vendor: given.control.vendor } : { role: given.control.role, name: given.control.name },
        };
  const content = {
    source: fields.source,
    name: fields.name,
    match,
    handler,
    where: "after" in fields.where ? { after: [...new Set(fields.where.after)].sort(byCodeUnit) } : { any: true as const },
    limit: fields.limit,
    safety: fields.safety,
  } satisfies ScreenRecognizerFields;
  return { format: 1, kind: "screen", key: keyOf(content), ...content };
};

/** The longest name, phrase or step a recognizer holds, and the most phrases and steps. */
export const screenRecognizerLimits = { text: 120, phrases: 8, steps: 16 } as const;

/**
 * Why a recognizer may not be stored, if it may not:
 * - `too_few_signals`: a site's recognizer tells its screen by fewer than two of its address, its
 *   landmark and its phrases, or names a vendor;
 * - `unknown_vendor`: a shared one names no consent platform `consentBanners` holds, or a control
 *   is the vendor's reject control on a screen not told by its vendor;
 * - `not_value_free`: a name, a phrase, a step, its path or its reason holds a digit, an at sign or
 *   a currency sign, which may be a person's or an order's own value; its origin is not an origin
 *   alone, or its path not a bare path; or it holds more phrases or steps, or longer text, than
 *   `screenRecognizerLimits` allows;
 * - `unsafe_control`: a dismiss or decline control whose name does not start by closing or
 *   declining, or acts or decides (`optionalScreens`'s name checks);
 * - `bad_reason`: a fail reason that is no lowercase code of letters and underscores.
 */
export type ScreenRecognizerRefusal =
  | "too_few_signals"
  | "unknown_vendor"
  | "not_value_free"
  | "unsafe_control"
  | "bad_reason";

const valueFree = (text: string) => text.length <= screenRecognizerLimits.text && !/[\p{N}@\p{Sc}]/u.test(text);
// An origin alone, as the URL standard writes it, and a bare path with no query or fragment.
const originAlone = (origin: string) => {
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
};
const barePath = (path: string) => /^\/[^?#\s]*$/.test(path) && valueFree(path);
const declines = (name: string) => {
  if (optionalScreenRegExps.glyph.test(name)) return true;
  const rest = name.replace(optionalScreenRegExps.without, "");
  return optionalScreenRegExps.decline.test(name) && !optionalScreenRegExps.acts.test(rest) &&
    !optionalScreenRegExps.decides.test(rest);
};

/** Why a recognizer may not be stored (`ScreenRecognizerRefusal`), or undefined when it may. */
export const checkScreenRecognizer = (entry: ScreenRecognizerEntry): ScreenRecognizerRefusal | undefined => {
  const { match, handler } = entry;
  const signals = [match.url, match.landmark, match.text].filter((signal) => signal !== undefined).length;
  if (entry.source === "shared") {
    if (match.vendor === undefined || !consentBanners.some((banner) => banner.provider === match.vendor)) return "unknown_vendor";
  } else if (match.vendor !== undefined || signals < 2) return "too_few_signals";
  const steps = "after" in entry.where ? entry.where.after : [];
  const names = [entry.name, match.landmark?.name ?? "", ...(match.text ?? []), ...steps];
  if (handler.kind !== "fail" && "name" in handler.control) names.push(handler.control.name);
  if (handler.kind === "fail") names.push(handler.reason);
  if (
    !names.every(valueFree) ||
    (match.text?.length ?? 0) > screenRecognizerLimits.phrases ||
    steps.length > screenRecognizerLimits.steps ||
    (match.url !== undefined && (!originAlone(match.url.origin) || (match.url.path !== undefined && !barePath(match.url.path))))
  )
    return "not_value_free";
  if (handler.kind === "fail") return /^[a-z][a-z_]{2,47}$/.test(handler.reason) ? undefined : "bad_reason";
  if ("vendor" in handler.control) return match.vendor === undefined ? "unknown_vendor" : undefined;
  return declines(handler.control.name) ? undefined : "unsafe_control";
};

/** An entry's stored bytes. */
export const screenRecognizerEntryText = (entry: ScreenRecognizerEntry) => canonical(entry);

/**
 * A stored entry read back: undefined for a format this host does not know, a malformed entry, one
 * whose key is not its content's, or one `checkScreenRecognizer` refuses.
 */
export const decodeScreenRecognizerEntry = (stored: unknown): ScreenRecognizerEntry | undefined => {
  const value =
    typeof stored === "string" ? Option.getOrUndefined(Schema.decodeUnknownOption(Schema.parseJson())(stored)) : stored;
  const entry = Option.getOrUndefined(Schema.decodeUnknownOption(ScreenRecognizerEntry)(value));
  if (entry === undefined) return undefined;
  const { format: _format, kind: _kind, key, ...fields } = entry;
  return screenRecognizerEntry(fields).key === key && checkScreenRecognizer(entry) === undefined ? entry : undefined;
};

/** Stored entries read back, and how many this host could not read and left out (`dropped`). */
export const decodeScreenRecognizerEntries = (stored: readonly unknown[]) => {
  const entries = stored.flatMap((entry) => decodeScreenRecognizerEntry(entry) ?? []);
  return { entries, dropped: stored.length - entries.length };
};

/** The most recognizers a site's library holds. */
export const maximumScreenRecognizers = 32;

/**
 * The library with new recognizers appended after every existing one, which stay as they are, and
 * those it added (`added`), none when it knew them all. A library that would pass
 * `maximumScreenRecognizers` drops its least recently used recognizers (`lastUsed`, by key; one
 * never used is oldest), never one it adds now, and names their keys (`retired`) for a host to drop
 * from what it stores. Refused: an entry that is no recognizer of format 1 (`malformed`, with its
 * key when it holds one as text), or one `checkScreenRecognizer` refuses, with its key. Each is
 * read as stored entries are and rebuilt from its named fields, so the library holds nothing else.
 */
export const appendScreenRecognizers = (
  library: readonly ScreenRecognizerEntry[],
  incoming: readonly unknown[],
  lastUsed: ReadonlyMap<string, number> = new Map(),
):
  | {
      readonly library: readonly ScreenRecognizerEntry[];
      readonly added: readonly ScreenRecognizerEntry[];
      readonly retired: readonly string[];
    }
  | { readonly refused: ScreenRecognizerRefusal | "malformed"; readonly key: string } => {
  const entries: ScreenRecognizerEntry[] = [];
  for (const given of incoming) {
    const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(ScreenRecognizerEntry)(given));
    if (decoded === undefined) {
      const key = given !== null && typeof given === "object" && "key" in given ? given.key : undefined;
      return { refused: "malformed", key: typeof key === "string" ? key : "" };
    }
    const { format: _format, kind: _kind, key: _key, ...fields } = decoded;
    const entry = screenRecognizerEntry(fields);
    const refused = checkScreenRecognizer(entry);
    if (refused !== undefined) return { refused, key: entry.key };
    entries.push(entry);
  }
  const known = new Set(library.map((entry) => entry.key));
  const added = entries.filter((entry) => !known.has(entry.key) && known.add(entry.key));
  const over = library.length + added.length - maximumScreenRecognizers;
  const retired =
    over <= 0
      ? []
      : library
          .map((entry, index) => ({ key: entry.key, used: lastUsed.get(entry.key) ?? -Infinity, index }))
          .sort((a, b) => a.used - b.used || a.index - b.index)
          .slice(0, over)
          .map(({ key }) => key);
  const dropped = new Set(retired);
  return { library: [...library.filter((entry) => !dropped.has(entry.key)), ...added], added, retired };
};

/**
 * A screen as a run reads it: the page's address, the landmarks that show, the phrases the screen
 * shows (`screenPhrase`), the consent platform whose banner shows, if one does, and the last step
 * the run took.
 */
export interface ObservedScreen {
  readonly url: string;
  readonly landmarks: readonly ScreenLandmark[];
  readonly text: readonly string[];
  readonly vendor?: string;
  readonly step?: string;
}

/**
 * Whether a recognizer recognizes a screen: every signal it names agrees (the origin, and the path
 * it starts with; a landmark of its role and name; each of its phrases; its vendor), and the screen
 * shows where it may (`where`).
 */
export const matchScreen = (observed: ObservedScreen, entry: ScreenRecognizerEntry): boolean => {
  const { match } = entry;
  if ("after" in entry.where && (observed.step === undefined || !entry.where.after.includes(observed.step))) return false;
  if (match.url !== undefined) {
    let url: URL;
    try {
      url = new URL(observed.url);
    } catch {
      return false;
    }
    if (url.origin !== match.url.origin) return false;
    if (match.url.path !== undefined && !url.pathname.startsWith(match.url.path)) return false;
  }
  if (
    match.landmark !== undefined &&
    !observed.landmarks.some(
      (landmark) => landmark.role === match.landmark?.role && screenPhrase(landmark.name) === screenPhrase(match.landmark.name),
    )
  )
    return false;
  const shown = observed.text.map(screenPhrase);
  if (match.text !== undefined && !match.text.every((phrase) => shown.some((text) => text.includes(phrase)))) return false;
  return match.vendor === undefined || observed.vendor === match.vendor;
};

/** The shared library: each consent platform's banner, declined through the platform's own reject control. */
export const sharedScreenRecognizers: readonly ScreenRecognizerEntry[] = consentBanners.map((banner) =>
  screenRecognizerEntry({
    source: "shared",
    name: `consent banner (${banner.provider})`,
    match: { vendor: banner.provider },
    handler: { kind: "decline", control: { vendor: "reject" } },
    where: { any: true },
    limit: 2,
    safety: "dismiss_only",
  }),
);
