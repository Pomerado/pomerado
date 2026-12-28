import { Effect, Either } from "effect";
import { describe, expect, it } from "vitest";
import { makeRunSecrets, registerSecretAnswer } from "../../src/inputs/secrets.js";

const secret = "  correct  horse\tbattery  ";
const registered = (value = secret) => {
  const secrets = makeRunSecrets();
  secrets.register(value);
  return secrets;
};

describe("makeRunSecrets", () => {
  it.each([
    ["as given", secret],
    ["URL-encoded", encodeURIComponent(secret)],
    ["JSON-escaped", JSON.stringify(secret).slice(1, -1)],
    ["trimmed", "correct  horse\tbattery"],
    ["with its whitespace collapsed, as a page snapshot shows it", "correct horse battery"],
    [
      "form-encoded, with + for each space, as a query string carries it",
      "++correct++horse%09battery++",
    ],
    ["trimmed and form-encoded", "correct++horse%09battery"],
    ["collapsed and URL-encoded", "correct%20horse%20battery"],
    ["base64-encoded", Buffer.from(secret).toString("base64")],
  ])("redacts a secret %s", (_, shown) => {
    expect(registered().redact(`before ${shown} after`)).toBe("before [private] after");
    expect(Either.isLeft(Effect.runSync(Effect.either(registered().assertAbsent(shown))))).toBe(
      true,
    );
  });

  // An accessibility snapshot single-quotes a key that needs it and doubles each ' in it; a key
  // holds the name JSON-stringified. A quoted value writes other control characters as \xNN.
  it.each([
    [
      "with each ' doubled, as a quoted snapshot key shows it",
      "o'brien@example.com",
      "o''brien@example.com",
    ],
    ["JSON-escaped with each ' doubled", 'say "o\'hi"', "say \\\"o''hi\\\""],
    [
      "with control characters written as \\xNN, as a quoted snapshot value shows it",
      "ctl\u0007bell\u0085",
      "ctl\\x07bell\\x85",
    ],
    ["percent-encoded in lowercase hex", "a/b=c", "a%2fb%3dc"],
    ["as a URL's query carries it", "o'brien {x}", "o%27brien%20{x}"],
    ["as a URL's path carries it", "o'brien {x}", "o'brien%20%7Bx%7D"],
    ["with | encoded as a URL's path carries it", "a$b|c", "a$b%7Cc"],
    ["with ^ encoded as a URL's path carries it", "user@x^y", "user@x%5Ey"],
    ["with \\ turned into / as a URL's path carries it", "a\\b$c", "a/b$c"],
    ["without its tab, which a URL drops", "a\tb|c", "ab%7Cc"],
    ["as a URL's fragment carries it", "o'brien `x`", "o'brien%20%60x%60"],
  ])("redacts a secret %s", (_, value, shown) => {
    expect(registered(value).redact(`before ${shown} after`)).toBe("before [private] after");
  });

  it("keeps every form it can encode for a secret holding a lone surrogate", () => {
    const secrets = makeRunSecrets();
    expect(() => secrets.register("ab\ud800cd")).not.toThrow();
    expect(secrets.redact("x ab\ud800cd y")).toBe("x [private] y");
    expect(secrets.redact("x ab\\ud800cd y")).toBe("x [private] y");
  });

  it("collapses whitespace as the page snapshot does, dropping zero-width characters", () => {
    expect(registered("one​ two­\nthree").redact("one two three")).toBe("[private]");
  });

  it("adds no empty form for a secret of whitespace alone", () => {
    expect(registered("   ").redact("a b")).toBe("a b");
  });

  const absent = (secrets: ReturnType<typeof registered>, text: string) =>
    Either.isRight(Effect.runSync(Effect.either(secrets.assertAbsent(text))));

  // Redaction feeds everything a model sees, so it masks every form wherever it appears: a short
  // code that page code glued to letters, in a field's value or a URL path, is masked too, even
  // at the cost of masking a short answer inside longer words.
  it("redacts a short secret wherever it appears, glued to other text included", () => {
    const code = registered("123456");
    expect(code.redact('textbox "Code" value="A123456"')).toBe('textbox "Code" value="A[private]"');
    expect(code.redact("/verify/otp123456/next")).toBe("/verify/otp[private]/next");
    expect(registered("red").redact("required credit")).toBe("requi[private] c[private]it");
    expect(registered("red").redactCut("from her")).toBe("from he");
  });

  // Source a model wrote, or host-redacted captures, holds a short secret only by chance, so the
  // source-read check counts one only as a whole token, as the submission guard finds a code: an
  // all-digit form where no digit adjoins it, any other where no letter, mark or digit does.
  it("refuses source with a short secret only where it stands as a token", () => {
    const answer = registered("red");
    expect(absent(answer, "required ordered shared credit Ordered")).toBe(true);
    for (const shown of [
      "my answer is red",
      "red",
      '{"answer":"red"}',
      "/login?answer=red&next=1",
      'textbox "Answer": red',
    ])
      expect(absent(answer, shown)).toBe(false);
    const code = registered("482913");
    expect(absent(code, "ts=1759482913123")).toBe(true);
    expect(absent(code, "otp=482913;")).toBe(false);
    expect(absent(code, "const id = 'A482913';")).toBe(false);
    expect(absent(code, "/verify/otp482913/next")).toBe(false);
  });

  it("still refuses source with a longer secret inside other text", () => {
    const secrets = registered("hunter22");
    expect(secrets.redact("xhunter22y")).toBe("x[private]y");
    expect(absent(secrets, "xhunter22y")).toBe(false);
  });

  it("drops the prefix of a secret that a cut split at the end of the text", () => {
    const secrets = registered("fixture-private-value");
    expect(secrets.redactCut("page text fixture-priv")).toBe("page text ");
    expect(secrets.redactCut("page fixture-private-value tail")).toBe("page [private] tail");
    expect(secrets.redactCut("ends fixture-private-value")).toBe("ends [private]");
    // A collapsed form split by the cut leaves nothing of itself either.
    expect(
      registered("correct  horse  battery").redactCut('textbox "Code": correct horse ba'),
    ).toBe('textbox "Code": ');
  });

  const publishable = (secrets: ReturnType<typeof registered>, text: string) =>
    Either.isRight(Effect.runSync(Effect.either(secrets.assertPublishable(text))));
  const withTaxId = (value: string) => {
    const secrets = makeRunSecrets();
    secrets.registerTaxId(value);
    return secrets;
  };

  it.each([
    ["zxy-240101-ab1", "ZXY240101AB1"],
    ["ZXY240101AB1", "zxy-240101-ab1"],
    ["ZXY240101AB1", "q=zxy%2D240101%2Dab1"],
    ["ZXY240101AB1", "q=%20ZXY 240101 AB1"],
    ["12-3456789", "id = 123456789;"],
    ["123456789", "q=%2012-3456789"],
    ["12.345.678/0001-95", "12345678000195"],
    ["12345678000195", "12.345.678%2F0001-95"],
    ["ES B12345678", "ESB12345678"],
    ["ES B12345678", "B-12345678"],
    ["ESB12345678", "B12345678"],
    ["EIN 12-3456789", "id = 123456789;"],
    ["12-3456789", "EIN: 123456789"],
    ["Tax ID: 12-3456789", "id = 123456789;"],
    ["VAT no. (EU): ESB12345678", "b-12345678"],
    ["(12-3456789).", "id = 123456789;"],
    ['Tax ID: "ZXY240101AB1"', "zxy-240101-ab1"],
    ["[12-345].", "id = 12345;"],
    ["A&B-010101-XY1", "a&amp;b010101xy1"],
    ["12-345", "id = 12345;"],
  ])("keeps the billing tax ID %s out of a published file that writes %s", (typed, shown) => {
    const secrets = withTaxId(typed);
    expect(publishable(secrets, shown)).toBe(false);
    expect(secrets.redact(shown)).toBe(shown);
  });

  it("leaves innocent code publishable beside a tax ID question's answer", () => {
    const code = "const none = 0; if (1) return 'same'; // no, skip 2024 N/A";
    for (const answer of ["none", "no", "skip", "same", "N/A", "0", "1", "2024"])
      expect(publishable(withTaxId(answer), code)).toBe(true);
    for (const answer of ["9".repeat(6_000), `1${"\u00f1".repeat(4_000)}`, `12345${" ".repeat(200)}67`])
      expect(publishable(withTaxId(answer), answer)).toBe(true);
    for (const answer of ["9".repeat(64), `1${"\u00f1".repeat(63)}`, `1${"&".repeat(100)}2345`])
      expect(publishable(withTaxId(answer), answer)).toBe(false);
    for (const [answer, text] of [
      ["ES12345", "id = 12345;"],
      ["Not until later: 2024", "const year = 2024;"],
      ["Same as before: 12345", "id = 12345;"],
      ["(none for 2024).", "none; 2024"],
    ] as const)
      expect(publishable(withTaxId(answer), text), answer).toBe(true);
    const short = withTaxId("12-345");
    for (const text of ["123456", "12.345", "x12345", "1.2345"])
      expect(publishable(short, text)).toBe(true);
    expect(publishable(withTaxId("12-34567"), "t = 1712345678;")).toBe(true);
  });

  it("opens only a private text the caller also gives as a tax ID, whichever comes first", () => {
    const value = "4111111111111111";
    const masks = (...kinds: readonly string[]) => {
      const secrets = makeRunSecrets();
      for (const kind of kinds)
        if (kind === "tax_id") secrets.registerTaxId(value);
        else registerSecretAnswer(secrets, kind, value);
      return secrets.redact(value) !== value;
    };
    expect(masks("private_text", "tax_id")).toBe(false);
    expect(masks("tax_id", "private_text")).toBe(false);
    for (const kind of ["one_time_code", "totp", "card_number"])
      for (const order of [
        [kind, "tax_id"],
        ["tax_id", kind],
        ["private_text", kind, "tax_id"],
        [kind, "private_text", "tax_id"],
        ["private_text", "tax_id", kind],
      ])
        expect(masks(...order), order.join()).toBe(true);
  });
});
