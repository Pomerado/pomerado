import { describe, expect, it } from "vitest";
import {
  appendScreenRecognizers,
  checkScreenRecognizer,
  decodeScreenRecognizerEntries,
  decodeScreenRecognizerEntry,
  matchScreen,
  maximumScreenRecognizers,
  type ObservedScreen,
  type ScreenRecognizerFields,
  screenRecognizerEntry,
  screenRecognizerEntryText,
  sharedScreenRecognizers,
} from "../../src/destinations/screen-recognizers.js";

const survey: ScreenRecognizerFields = {
  source: "recorded",
  name: "survey",
  match: {
    url: { origin: "https://shop.example", path: "/orders" },
    landmark: { role: "dialog", name: "Tell us how we did" },
    text: ["  How likely are you to recommend us? "],
  },
  handler: { kind: "decline", control: { role: "button", name: "No thanks" } },
  where: { any: true },
  limit: 2,
  safety: "dismiss_only",
};

const seen: ObservedScreen = {
  url: "https://shop.example/orders/recent",
  landmarks: [{ role: "dialog", name: "Tell us how we did" }],
  text: ["How likely are you to recommend us?", "No thanks"],
};

describe("a screen recognizer's entry", () => {
  it("is keyed by its content, whatever order its phrases and steps came in", () => {
    const one = screenRecognizerEntry({ ...survey, where: { after: ["search", "review"] } });
    const other = screenRecognizerEntry({ ...survey, where: { after: ["review", "search", "review"] } });
    expect(one.key).toBe(other.key);
    expect(one.match.text).toEqual(["how likely are you to recommend us?"]);
    expect(screenRecognizerEntry(survey).key).not.toBe(one.key);
  });

  it("keys and stores only its named fields, whatever else the object it is made from holds", () => {
    const extra = {
      ...survey,
      seen: "a value",
      match: { ...survey.match, page: "a value", landmark: { role: "dialog", name: "Tell us how we did", html: "a value" } },
      handler: { kind: "decline", control: { role: "button", name: "No thanks", selector: "a value" } },
    } as ScreenRecognizerFields;
    const entry = screenRecognizerEntry(extra);
    expect(entry).toEqual(screenRecognizerEntry(survey));
    expect(screenRecognizerEntryText(entry)).not.toContain("a value");
    const appended = appendScreenRecognizers([], [{ ...entry, seen: "a value" } as typeof entry]);
    expect(appended).toEqual({ library: [entry], added: [entry], retired: [] });
  });

  it("reads back from its stored bytes, and never with a key that is not its content's", () => {
    const entry = screenRecognizerEntry(survey);
    expect(decodeScreenRecognizerEntry(screenRecognizerEntryText(entry))).toEqual(entry);
    expect(decodeScreenRecognizerEntry({ ...entry, limit: 3 })).toBeUndefined();
    expect(decodeScreenRecognizerEntry({ ...entry, format: 2 })).toBeUndefined();
    expect(decodeScreenRecognizerEntries([entry, { ...entry, key: "other" }, "{"])).toEqual({ entries: [entry], dropped: 2 });
  });

  it("is refused when it tells its screen by one signal, holds a value or names an unsafe control", () => {
    const check = (fields: ScreenRecognizerFields) => checkScreenRecognizer(screenRecognizerEntry(fields));
    expect(check(survey)).toBeUndefined();
    expect(check({ ...survey, match: { landmark: survey.match.landmark } })).toBe("too_few_signals");
    expect(check({ ...survey, match: { ...survey.match, vendor: "OneTrust" } })).toBe("too_few_signals");
    expect(check({ ...survey, match: { ...survey.match, text: ["Your total is $120"] } })).toBe("not_value_free");
    expect(check({ ...survey, match: { ...survey.match, text: ["Sent to someone@example.com"] } })).toBe("not_value_free");
    for (const name of ["Place order", "Accept", "No, empty my cart", "Continue without protection and pay"])
      expect(check({ ...survey, handler: { kind: "decline", control: { role: "button", name } } }), name).toBe("unsafe_control");
    for (const name of ["No thanks", "Fermer", "×", "Continue without accepting"])
      expect(check({ ...survey, handler: { kind: "dismiss", control: { role: "button", name } } }), name).toBeUndefined();
    expect(check({ ...survey, handler: { kind: "decline", control: { vendor: "reject" } } })).toBe("unknown_vendor");
    expect(check({ ...survey, handler: { kind: "fail", reason: "site_closed_for_maintenance" } })).toBeUndefined();
    expect(check({ ...survey, handler: { kind: "fail", reason: "Closed!" } })).toBe("bad_reason");
  });

  it("is refused when its address, steps, reason or text could hold a person's or an order's value", () => {
    const check = (fields: ScreenRecognizerFields) => checkScreenRecognizer(screenRecognizerEntry(fields));
    const at = (origin: string, path?: string) => ({ ...survey, match: { ...survey.match, url: { origin, path } } });
    expect(check(at("https://shop.example", "/account/8812345/orders"))).toBe("not_value_free");
    expect(check(at("https://shop.example", "/orders?email=someone"))).toBe("not_value_free");
    expect(check(at("https://shop.example", "orders"))).toBe("not_value_free");
    expect(check(at("https://shop.example/?ref=mail"))).toBe("not_value_free");
    expect(check(at("https://shop.example/"))).toBe("not_value_free");
    expect(check(at("https://shop.example", "/orders/recent"))).toBeUndefined();
    expect(check({ ...survey, handler: { kind: "fail", reason: "acct_5551234567" } })).toBe("not_value_free");
    expect(check({ ...survey, where: { after: ["call five five five then 5551234567"] } })).toBe("not_value_free");
    expect(check({ ...survey, where: { after: ["mail someone@example"] } })).toBe("not_value_free");
    expect(check({ ...survey, match: { ...survey.match, text: ["a".repeat(6000)] } })).toBe("not_value_free");
    expect(check({ ...survey, match: { ...survey.match, text: Array.from({ length: 9 }, (_, index) => "phrase " + "x".repeat(index + 1)) } })).toBe(
      "not_value_free",
    );
  });

  it("is shared only for a consent platform the library knows", () => {
    expect(sharedScreenRecognizers.map(checkScreenRecognizer).every((refused) => refused === undefined)).toBe(true);
    const shared = sharedScreenRecognizers[0]!;
    const { format: _format, kind: _kind, key: _key, ...fields } = shared;
    expect(checkScreenRecognizer(screenRecognizerEntry({ ...fields, match: { vendor: "Unknown platform" } }))).toBe("unknown_vendor");
  });
});

describe("a library of screen recognizers", () => {
  // Names stay value-free, so each recognizer is told apart by letters.
  const letters = (index: number): string =>
    (index >= 26 ? letters(Math.floor(index / 26) - 1) : "") + String.fromCharCode(97 + (index % 26));
  const many = (count: number, from = 0) =>
    Array.from({ length: count }, (_, index) => screenRecognizerEntry({ ...survey, name: `survey ${letters(from + index)}` }));

  it("appends what it lacks and adds nothing it knows", () => {
    const [first, second] = many(2);
    const once = appendScreenRecognizers([], [first!, first!]);
    expect(once).toEqual({ library: [first], added: [first], retired: [] });
    expect(appendScreenRecognizers([first!], [first!, second!])).toEqual({ library: [first, second], added: [second], retired: [] });
  });

  it("drops its least recently used recognizers past its cap, never one it adds now", () => {
    const library = many(maximumScreenRecognizers);
    const fresh = many(2, maximumScreenRecognizers);
    const lastUsed = new Map(library.map((entry, index) => [entry.key, index === 0 ? 1_000 : index]));
    const result = appendScreenRecognizers(library, fresh, lastUsed);
    if (!("library" in result)) throw new Error("refused");
    expect(result.retired).toEqual([library[1]!.key, library[2]!.key]);
    expect(result.library).toHaveLength(maximumScreenRecognizers);
    expect(result.library.slice(-2)).toEqual(fresh);
  });

  it("refuses a batch holding a recognizer it may not store", () => {
    const unsafe = screenRecognizerEntry({ ...survey, handler: { kind: "decline", control: { role: "button", name: "Buy now" } } });
    expect(appendScreenRecognizers([], [screenRecognizerEntry(survey), unsafe])).toEqual({ refused: "unsafe_control", key: unsafe.key });
    const entry = screenRecognizerEntry(survey);
    expect(appendScreenRecognizers([], [entry, { name: "survey" }])).toEqual({ refused: "malformed", key: "" });
    expect(appendScreenRecognizers([], [null])).toEqual({ refused: "malformed", key: "" });
    expect(appendScreenRecognizers([], [{ ...entry, limit: 9 }])).toEqual({ refused: "malformed", key: entry.key });
  });
});

describe("matching a screen", () => {
  const entry = screenRecognizerEntry(survey);

  it("needs every signal the recognizer names to agree", () => {
    expect(matchScreen(seen, entry)).toBe(true);
    expect(matchScreen({ ...seen, url: "https://other.example/orders" }, entry)).toBe(false);
    expect(matchScreen({ ...seen, url: "https://shop.example/account" }, entry)).toBe(false);
    expect(matchScreen({ ...seen, landmarks: [{ role: "dialog", name: "Get the app" }] }, entry)).toBe(false);
    expect(matchScreen({ ...seen, text: ["No thanks"] }, entry)).toBe(false);
    expect(matchScreen({ ...seen, landmarks: [{ role: "dialog", name: "  TELL us how we did " }] }, entry)).toBe(true);
  });

  it("recognizes a screen only where it may show", () => {
    const after = screenRecognizerEntry({ ...survey, where: { after: ["place order"] } });
    expect(matchScreen(seen, after)).toBe(false);
    expect(matchScreen({ ...seen, step: "search" }, after)).toBe(false);
    expect(matchScreen({ ...seen, step: "place order" }, after)).toBe(true);
  });

  it("tells a consent platform's banner by its vendor", () => {
    const shared = sharedScreenRecognizers.find((each) => each.match.vendor === "OneTrust")!;
    expect(matchScreen({ ...seen, vendor: "OneTrust" }, shared)).toBe(true);
    expect(matchScreen({ ...seen, vendor: "Cookiebot" }, shared)).toBe(false);
    expect(matchScreen(seen, shared)).toBe(false);
  });
});
