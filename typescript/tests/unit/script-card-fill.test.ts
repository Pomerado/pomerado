import { Effect, Either } from "effect";
import { describe, expect, it } from "vitest";
import {
  type CardFillOutcome,
  makeRunCardHandles,
  scriptCardFillAnswer,
} from "../../src/destinations/card-fill.js";
import type { CardSlot } from "../../src/destinations/payment-frames.js";
import { createLocalWorkspace } from "../../src/execution/local-workspace.js";
import {
  LocalOperationFailure,
  type LocalOperationOptions,
  runLocalOperation,
} from "../../src/execution/local-operation.js";
import { makeInputAsker } from "../../src/inputs/callback.js";
import {
  cardReadback,
  cardReadbackRefusal,
  cardReadbackRule,
} from "../../src/mint/card-readback.js";
import { failureDetail } from "../../src/runtime/failure-detail.js";
import type { ScriptCardFillRequest } from "../../src/runtime/script-card-fill.js";
import type { ScriptQuestionDeclarations } from "../../src/runtime/script-input.js";

const operation = (contract: string, body: string) => `import { Schema } from "effect";
import { defineOperation } from "../runtime/index.js";
export default defineOperation(${contract}, ${body});`;

const card = "4242424242424242";
const questions = {
  card: { type: "secret", secretKind: "card_number", prompt: "Card number?" },
  cvc: { type: "secret", secretKind: "card_cvc", prompt: "Security code?" },
  code: { type: "secret", secretKind: "one_time_code", prompt: "Code the site sent?" },
} as const satisfies ScriptQuestionDeclarations;
const booking = operation(
  `{name:"book",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(questions)}}`,
  `async ({ ask, fillCard }) => {
    const answer = await ask(["card", "cvc", "code"]);
    const filled = await fillCard({ fields: [
      { selector: "#number", handle: answer.card },
      { selector: "#cvc", handle: answer.cvc },
    ] });
    return { answer, filled };
  }`,
);

const filledOutcome = (slots: readonly CardSlot[]): CardFillOutcome => ({
  status: "filled",
  observations: JSON.stringify({ cardFill: "filled" }),
  report: {
    outcome: "filled",
    fields: slots.map((slot) => ({ slot, status: "filled" })),
    submit: "none",
    url: "https://shop.example.test/checkout",
    typed: true,
  },
  typed: true,
});

/** One run of `source` on a live page that takes no call, with the host's card fill `cardFill`. */
const run = (
  source: string,
  cardFill?: LocalOperationOptions["cardFill"],
  declared: ScriptQuestionDeclarations = questions,
) => {
  const asked: unknown[] = [];
  const ask = makeInputAsker((request) =>
    Effect.sync(() => {
      asked.push(request);
      const given: Record<string, unknown> = {
        card,
        cvc: "123",
        code: "551204",
        confirm_order: { confirmed: true },
      };
      return Object.fromEntries(request.questions.map(({ id }) => [id, given[id] ?? ""]));
    }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        return yield* Effect.either(
          runLocalOperation({
            workspace,
            entrypoint: "src/tool.mjs",
            sources: [["src/tool.mjs", source]],
            input: {},
            browser: {
              sessionId: "session_1",
              executeResponse: () => Effect.fail(new Error("The script made no page call")),
            },
            siteOrigin: "https://shop.example.test",
            target: "browser",
            ask,
            declaredQuestions: declared,
            ...(cardFill === undefined ? {} : { cardFill }),
          }),
        );
      }),
    ),
  ).then((result) => ({ result, asked }));
};

describe("a script's card questions and fillCard", () => {
  it("hands the script a handle for each card answer and has the host type the card", async () => {
    const seen: {
      step: ScriptCardFillRequest;
      kinds: (CardSlot | undefined)[];
      values: readonly string[] | undefined;
    }[] = [];
    const { result, asked } = await run(booking, ({ step, handles }) =>
      Effect.sync(() => {
        const named = step.fields.flatMap((field) => ("handle" in field ? [field.handle] : []));
        seen.push({ step, kinds: named.map(handles.kindOf), values: handles.cardValues(named) });
        return filledOutcome(["card_number", "card_cvc"]);
      }),
    );
    expect(asked).toHaveLength(1);
    expect(Either.isRight(result)).toBe(true);
    if (Either.isLeft(result)) return;
    // The script holds handles for the card's parts; another secret reaches it as ever.
    expect(result.right.output).toEqual({
      answer: { card: "{{card.c1}}", cvc: "{{card.c2}}", code: "551204" },
      filled: {
        outcome: "filled",
        fields: [
          { slot: "card_number", status: "filled" },
          { slot: "card_cvc", status: "filled" },
        ],
      },
    });
    expect(JSON.stringify(result.right)).not.toContain(card);
    // The host types the values behind exactly the handles the script named.
    expect(seen).toEqual([
      {
        step: {
          fields: [
            { selector: "#number", handle: "{{card.c1}}" },
            { selector: "#cvc", handle: "{{card.c2}}" },
          ],
        },
        kinds: ["card_number", "card_cvc"],
        values: [card, "123"],
      },
    ]);
  });

  it("checks a card answer's declared length on the host, not against its handle", async () => {
    // A handle such as {{card.c2}} is longer than a security code's declared 4 characters.
    const short = {
      card: { type: "secret", secretKind: "card_number", prompt: "Card number?", maxLength: 19 },
      cvc: { type: "secret", secretKind: "card_cvc", prompt: "Security code?", maxLength: 4 },
    } as const satisfies ScriptQuestionDeclarations;
    const source = operation(
      `{name:"book",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(short)}}`,
      `async ({ ask }) => ({ answer: await ask(["card", "cvc"]) })`,
    );
    const { result } = await run(source, () => Effect.succeed(filledOutcome(["card_number"])), short);
    if (Either.isLeft(result)) throw result.left;
    expect(result.right.output).toEqual({
      answer: { card: "{{card.c1}}", cvc: "{{card.c2}}" },
    });
  });

  it("fails the run with the host's reason, as not sent, when the host typed nothing", async () => {
    const { result } = await run(booking, () =>
      Effect.succeed({
        status: "refused",
        observations: JSON.stringify({
          cardFill: "refused",
          message: "The host typed nothing: the page's top document is not on this site.",
        }),
      }),
    );
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isRight(result)) return;
    expect(result.left).toBeInstanceOf(LocalOperationFailure);
    expect(result.left.message).toBe(
      "The host typed nothing: the page's top document is not on this site.",
    );
    expect(result.left.message).not.toContain(card);
  });

  it("keeps the card out of a run with no card fill, whose fillCard throws", async () => {
    const { result } = await run(booking);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isRight(result)) return;
    expect(result.left.message).toBe("This run has no card fill");
  });

  it("refuses a step that names a handle twice or is not a card handle, before the host", async () => {
    let called = false;
    const twice = booking.replace(`handle: answer.cvc`, `handle: answer.card`);
    const { result } = await run(twice, () =>
      Effect.sync(() => {
        called = true;
        return filledOutcome(["card_number"]);
      }),
    );
    expect(called).toBe(false);
    expect(Either.isLeft(result) && result.left.message).toBe(
      "fillCard takes one to five fields, each its own selector and a card handle ask returned, each handle once; or fields that each name their own selector and a card slot, each slot once, at least one a part of the card besides the billing details, with the checkout's total, and savedCard only beside the card_cvc slot alone",
    );
    const plain = booking.replace(`handle: answer.cvc`, `handle: answer.code`);
    const second = await run(plain, () =>
      Effect.sync(() => {
        called = true;
        return filledOutcome(["card_number"]);
      }),
    );
    expect(called).toBe(false);
    expect(Either.isLeft(second.result)).toBe(true);
  });

  const slots = {
    fields: [
      { selector: "#number", slot: "card_number" },
      { selector: "#cvc", slot: "card_cvc" },
    ],
    total: { amount: "1234.56", currency: "USD" },
  };
  const filling = (request: unknown) =>
    operation(
      `{name:"pay",input:Schema.Unknown,output:Schema.Unknown}`,
      `async ({ fillCard }) => fillCard(${JSON.stringify(request)})`,
    );

  it("passes a slot request with the checkout's total to the host as the script sent it", async () => {
    const seen: ScriptCardFillRequest[] = [];
    const { result } = await run(filling(slots), ({ step }) =>
      Effect.sync(() => {
        seen.push(step);
        return filledOutcome(["card_number", "card_cvc"]);
      }),
    );
    if (Either.isLeft(result)) throw result.left;
    expect(result.right.output).toEqual({
      outcome: "filled",
      fields: [
        { slot: "card_number", status: "filled" },
        { slot: "card_cvc", status: "filled" },
      ],
    });
    expect(seen).toEqual([slots]);
  });

  // The host words the order's card, so a yes to a card saved on the site approves no card the
  // host fills, until a later confirm names that one.
  const siteCardRefusal =
    "The host filled nothing: the last purchase confirm named a card saved on the site, so the caller never approved a card the host fills. Ask that confirm again with its order's card set to host_filled before filling one, or to site_saved_code before typing only that saved card's security code.";
  it.each<[string, readonly string[], { called: boolean; message?: string }]>([
    ["a card saved on the site", ["site_saved"], { called: false, message: siteCardRefusal }],
    ["the card the host fills", ["host_filled"], { called: true }],
    ["a saved card, then the card the host fills", ["site_saved", "host_filled"], { called: true }],
  ])("fills a card only after the latest purchase confirm named one the host fills: %s", async (_, cards, expected) => {
    const confirm = { confirm_order: { type: "confirm", prompt: "Book under the terms shown?" } };
    let called = false;
    const { result } = await run(
      operation(
        `{name:"pay",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(confirm)}}`,
        `async ({ ask, fillCard }) => {
          for (const card of ${JSON.stringify(cards)})
            await ask({ confirm_order: { order: { currency: "USD", items: [{ name: "Synthetic table", quantity: 1, price: "0" }], total: "0", card } } });
          return fillCard(${JSON.stringify(slots)});
        }`,
      ),
      () =>
        Effect.sync(() => {
          called = true;
          return filledOutcome(["card_number", "card_cvc"]);
        }),
      confirm as ScriptQuestionDeclarations,
    );
    expect({
      called,
      ...(Either.isLeft(result) ? { message: result.left.message } : {}),
    }).toEqual(expected);
  });

  // A site may ask for the security code of the card saved on the caller's account. After a
  // confirm naming that card with its code from the payment card the host fills, the host types
  // that code and nothing else, into the one field the step names.
  const codeOnly = {
    fields: [{ selector: "#cvc", slot: "card_cvc" }],
    total: { amount: "0", currency: "USD" },
    savedCard: { brand: "Visa", last4: "1002" },
  };
  const savedCardCodeRefusal =
    "The host filled nothing: the last purchase confirm named a card saved on the site with its security code from the payment card the host fills, so the host types only that code. Name only the security code's field (card_cvc) in the step, with savedCard, the saved card's last four and any brand as the page shows them.";
  it.each<[string, unknown, { called: boolean; message?: string }]>([
    ["only the security code's field", codeOnly, { called: true }],
    ["only the security code's field, with the saved card's last four alone", { ...codeOnly, savedCard: { last4: "1002" } }, { called: true }],
    ["only the security code's field, with no saved card", { ...codeOnly, savedCard: undefined }, { called: false, message: savedCardCodeRefusal }],
    ["every card field", slots, { called: false, message: savedCardCodeRefusal }],
    [
      "the security code and a billing detail",
      { ...codeOnly, savedCard: undefined, fields: [...codeOnly.fields, { selector: "#zip", slot: "billing_postal_code" }] },
      { called: false, message: savedCardCodeRefusal },
    ],
  ])("after a confirm naming the saved card with its code, fills a step that names %s only if it is the code alone", async (_, step, expected) => {
    const confirm = { confirm_order: { type: "confirm", prompt: "Book under the terms shown?" } };
    let called = false;
    const { result } = await run(
      operation(
        `{name:"pay",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(confirm)}}`,
        `async ({ ask, fillCard }) => {
          await ask({ confirm_order: { order: { currency: "USD", items: [{ name: "Synthetic table", quantity: 1, price: "0" }], total: "0", card: "site_saved_code" } } });
          return fillCard(${JSON.stringify(step)});
        }`,
      ),
      () =>
        Effect.sync(() => {
          called = true;
          return filledOutcome(["card_cvc"]);
        }),
      confirm as ScriptQuestionDeclarations,
    );
    expect({
      called,
      ...(Either.isLeft(result) ? { message: result.left.message } : {}),
    }).toEqual(expected);
  });

  // A security code alone goes into the card the site holds, which still pays, so a later confirm
  // may name that card again.
  it("asks a confirm naming the saved card with its code after the host typed only that code", async () => {
    const confirm = { confirm_order: { type: "confirm", prompt: "Book under the terms shown?" } };
    const order = `{ currency: "USD", items: [{ name: "Synthetic table", quantity: 1, price: "0" }], total: "0", card: "site_saved_code" }`;
    const { result, asked } = await run(
      operation(
        `{name:"pay",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(confirm)}}`,
        `async ({ ask, fillCard }) => {
          await ask({ confirm_order: { order: ${order} } });
          await fillCard(${JSON.stringify(codeOnly)});
          await ask({ confirm_order: { order: ${order} } });
          return "asked";
        }`,
      ),
      () => Effect.succeed(filledOutcome(["card_cvc"])),
      confirm as ScriptQuestionDeclarations,
    );
    if (Either.isLeft(result)) throw result.left;
    expect([result.right.output, asked.length]).toEqual(["asked", 2]);
  });

  it("passes the saved card the page shows to the host with a code-only step", async () => {
    const confirm = { confirm_order: { type: "confirm", prompt: "Book under the terms shown?" } };
    const seen: ScriptCardFillRequest[] = [];
    const { result } = await run(
      operation(
        `{name:"pay",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(confirm)}}`,
        `async ({ ask, fillCard }) => {
          await ask({ confirm_order: { order: { currency: "USD", items: [{ name: "Synthetic table", quantity: 1, price: "0" }], total: "0", card: "site_saved_code" } } });
          return fillCard(${JSON.stringify(codeOnly)});
        }`,
      ),
      ({ step }) =>
        Effect.sync(() => {
          seen.push(step);
          return filledOutcome(["card_cvc"]);
        }),
      confirm as ScriptQuestionDeclarations,
    );
    if (Either.isLeft(result)) throw result.left;
    expect(seen).toEqual([codeOnly]);
  });

  // The caller approves typing a saved card's code only at a confirm that names it so: after one
  // naming the payment card the host fills, or before any, a step naming a saved card fills nothing.
  it.each<[string, string]>([
    ["a confirm naming the payment card the host fills", `await ask({ confirm_order: { order: { currency: "USD", items: [{ name: "Synthetic table", quantity: 1, price: "0" }], total: "0", card: "host_filled" } } });`],
    ["no confirm", ""],
  ])("refuses a step naming a saved card after %s", async (_, asking) => {
    const confirm = { confirm_order: { type: "confirm", prompt: "Book under the terms shown?" } };
    let called = false;
    const { result } = await run(
      operation(
        `{name:"pay",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(confirm)}}`,
        `async ({ ask, fillCard }) => {
          ${asking}
          return fillCard(${JSON.stringify(codeOnly)});
        }`,
      ),
      () =>
        Effect.sync(() => {
          called = true;
          return filledOutcome(["card_cvc"]);
        }),
      confirm as ScriptQuestionDeclarations,
    );
    expect([called, Either.isLeft(result) ? result.left.message : "filled"]).toEqual([
      false,
      "The host filled nothing: the step names a card saved on the site (savedCard), but the last purchase confirm didn't name that card with its security code from the payment card the host fills. Ask that confirm again with its order's card set to site_saved_code before typing that code.",
    ]);
  });

  // Once the host typed a card, a confirm naming a card saved on the site would misstate in the
  // host's words the card that pays, so it reaches nobody and the tool's code is at fault.
  it.each<[string, unknown]>([
    [
      "site_saved",
      {
        code: "InvalidOptions",
        message:
          "Script question confirm_order could not be asked because its order names a card saved on the site after the host typed a card; name that card host_filled.",
      },
    ],
    [
      "site_saved_code",
      {
        code: "InvalidOptions",
        message:
          "Script question confirm_order could not be asked because its order names a card saved on the site after the host typed a card; name that card host_filled.",
      },
    ],
    ["host_filled", "asked"],
  ])("asks a purchase confirm naming %s after the host typed a card only if it names that card", async (card, expected) => {
    const confirm = { confirm_order: { type: "confirm", prompt: "Book under the terms shown?" } };
    const { result, asked } = await run(
      operation(
        `{name:"pay",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(confirm)}}`,
        `async ({ ask, fillCard }) => {
          await fillCard(${JSON.stringify(slots)});
          try {
            await ask({ confirm_order: { order: { currency: "USD", items: [{ name: "Synthetic table", quantity: 1, price: "0" }], total: "0", card: ${JSON.stringify(card)} } } });
            return "asked";
          } catch (error) {
            return { code: error.code, message: error.message };
          }
        }`,
      ),
      () => Effect.succeed(filledOutcome(["card_number", "card_cvc"])),
      confirm as ScriptQuestionDeclarations,
    );
    if (Either.isLeft(result)) throw result.left;
    expect([result.right.output, asked.length]).toEqual([expected, expected === "asked" ? 1 : 0]);
  });

  it.each([
    ["mixes a handle with a slot", { ...slots, fields: [slots.fields[0], { selector: "#cvc", handle: "{{card.c1}}" }] }],
    ["names slots without the total", { fields: slots.fields }],
    ["names a slot twice", { ...slots, fields: [slots.fields[0], slots.fields[0]] }],
    ["names only the payer's billing details", { ...slots, fields: [{ selector: "#name", slot: "cardholder_name" }, { selector: "#zip", slot: "billing_postal_code" }] }],
    ["names an expiry month without its year", { ...slots, fields: [...slots.fields, { selector: "#month", slot: "card_expiry_month" }] }],
    ["names an expiry year without its month", { ...slots, fields: [...slots.fields, { selector: "#year", slot: "card_expiry_year" }] }],
    [
      "names a whole expiry with its month and year",
      {
        ...slots,
        fields: [
          { selector: "#expiry", slot: "card_expiry" },
          { selector: "#month", slot: "card_expiry_month" },
          { selector: "#year", slot: "card_expiry_year" },
        ],
      },
    ],
    ["gives a total with a thousands separator", { ...slots, total: { amount: "1,234.56", currency: "USD" } }],
    ["names a saved card beside the card's other fields", { ...slots, savedCard: { brand: "Visa", last4: "1002" } }],
    ["names a saved card with more than its last four", { fields: [{ selector: "#cvc", slot: "card_cvc" }], total: slots.total, savedCard: { brand: "Visa", last4: "41111002" } }],
    ["names a saved card's digits in its brand", { fields: [{ selector: "#cvc", slot: "card_cvc" }], total: slots.total, savedCard: { brand: "Visa 4111 1111", last4: "1002" } }],
    ["names a saved card's full-width digits in its brand", { fields: [{ selector: "#cvc", slot: "card_cvc" }], total: slots.total, savedCard: { brand: "Visa ４１１１", last4: "1002" } }],
  ])("refuses a request that %s, before the host", async (_, request) => {
    let called = false;
    const { result } = await run(filling(request), () =>
      Effect.sync(() => {
        called = true;
        return filledOutcome(["card_number"]);
      }),
    );
    expect(called).toBe(false);
    expect(Either.isLeft(result)).toBe(true);
  });
});

describe("a run's card handles", () => {
  it("issues a handle per card answer and gives values only for handles it issued", () => {
    const handles = makeRunCardHandles();
    const number = handles.issue(card, "card_number");
    const expiry = handles.issue("12 / 34", "card_expiry");
    expect([number, expiry]).toEqual(["{{card.c1}}", "{{card.c2}}"]);
    expect(handles.kindOf(expiry)).toBe("card_expiry");
    expect(handles.kindOf("{{card.c3}}")).toBeUndefined();
    expect(handles.cardValues([expiry, number])).toEqual(["12 / 34", card]);
    expect(handles.cardValues([number, "{{card.c9}}"])).toBeUndefined();
  });

  it("answers a script with slots and statuses, or the reason with no value", () => {
    expect(scriptCardFillAnswer(filledOutcome(["card_number"]))).toEqual({
      outcome: "filled",
      fields: [{ slot: "card_number", status: "filled" }],
    });
    expect(
      scriptCardFillAnswer({
        status: "uncertain",
        observations: JSON.stringify({ cardFill: "uncertain", reason: "fill_call_failed" }),
        report: {
          outcome: "uncertain",
          reason: "fill_call_failed",
          typed: true,
          failureDetail: failureDetail("autofill_step_failed", { phase: "typing" }),
        },
        typed: true,
      }),
    ).toEqual({
      outcome: "uncertain",
      typed: true,
      message: JSON.stringify({ cardFill: "uncertain", reason: "fill_call_failed" }),
    });
  });
});

describe("source that could read a typed card back", () => {
  const fills = `const answer = {};\nawait fillCard({ fields: [{ selector: "#number", handle: answer.card }] });`;
  const rule = cardReadbackRule;
  it.each([
    ["inputValue", `return await page.locator("#number").inputValue();`, "reads a field's value"],
    ["getProperty", `return await (await page.$("#number")).getProperty("value");`, "reads a field's value"],
    ["jsonValue", `return await field.jsonValue();`, "reads a field's value"],
    ["getAttribute(\"value\")", `return await page.locator("#number").getAttribute("value");`, "reads a field's value"],
    ["getAttribute of a name built at run time", `return await page.locator("#number").getAttribute(name);`, "reads a field's value"],
    ["a chosen option", `return await page.locator("#month option:checked").textContent();`, "reads a field's value"],
    ["a bare :checked", `return await page.locator("#month :checked").textContent();`, "reads a field's value"],
    ["page.content()", `return await page.content();`, "reads the page's markup"],
    ["innerHTML", `return await page.locator("form").innerHTML();`, "reads the page's markup"],
    ["outerHTML", `return await field.evaluate((e) => e.outerHTML);`, "reads the page's markup"],
    ["$eval", `return await page.$eval("#number", (e) => e.value);`, "runs code in the page"],
    ["evaluate", `return await frame.evaluate(() => 1);`, "runs code in the page"],
    ["waitForFunction", `await page.waitForFunction(() => document.title !== "");`, "runs code in the page"],
    ["addStyleTag", `await page.addStyleTag({ content: "input[value^='4']{background:url(x)}" });`, "plants code in the page"],
    ["newCDPSession", `await page.context().newCDPSession(page);`, "opens a DevTools session"],
    ["newBrowserCDPSession", `await browser.newBrowserCDPSession();`, "opens a DevTools session"],
    ["ariaSnapshot", `return await page.locator("body").ariaSnapshot();`, "reads an accessibility snapshot"],
    ["a screenshot", `return (await page.screenshot()).toString("base64");`, "takes a screenshot"],
    ["page[\"pdf\"]()", `return await page["pdf"]();`, "prints the page"],
    ["files.pdf taken apart", `const { pdf } = context.files;\nawait pdf();`, "prints the page"],
    ["files.pdf in the parameters", `export default async ({ files: { pdf } }) => pdf();`, "prints the page"],
    ["tracing", `await context.tracing.start({ screenshots: true, snapshots: true });`, "records the page"],
    ["startTracing", `await browser.startTracing(page, { screenshots: true });`, "records the page"],
    ["a screencast", `await page.screencast({ path: "pay.webm" });`, "records the page"],
    ["routeFromHAR", `await context.routeFromHAR("pay.har", { update: true });`, "records the page"],
    ["an octal escape", String.raw`return await page["\145valuate"](() => 1);`, "runs code in the page"],
    ["a \\u escape in a name", String.raw`return await page.\u0065valuate(() => 1);`, "runs code in the page"],
    ["a \\x escape in a string-named member", String.raw`return await page["\x70df"]();`, "prints the page"],
    ["a request body", `page.on("request", (r) => r.postData());`, "reads a request body"],
  ])("refuses %s in a file beside a fillCard", (_, code, does) => {
    const files = new Map([
      ["src/tool.mjs", fills],
      ["explore/look.mjs", code],
    ]);
    expect(cardReadback(files, false)).toEqual({ path: "explore/look.mjs", line: 1, does });
    expect(cardReadbackRefusal(files, { target: "liveBrowser" }, false)).toBe(
      `explore/look.mjs line 1 ${does}: ${rule}. Nothing was executed.`,
    );
    expect(cardReadbackRefusal(files, { target: "savedDOM" }, true)).toBeUndefined();
  });

  it.each([
    ["an alias", `const { fillCard: type } = context;\nawait type(step);`],
    ["a string-named member", `await context["fillCard"](step);`],
    ["an escaped name", String.raw`await context["\u0066illCard"](step);`],
  ])("finds a fillCard reached through %s", (_, call) => {
    const files = new Map([
      ["src/tool.mjs", call],
      ["explore/look.mjs", `return await page.content();`],
    ]);
    expect(cardReadback(files, false)?.does).toBe("reads the page's markup");
  });

  it("scans every file Node could run, and no other", () => {
    const fillsAnd = (path: string, code: string) =>
      cardReadback(new Map([["src/tool.mjs", fills], [path, code]]), false);
    expect(fillsAnd("src/helper.cjs", "module.exports = (page) => page.content();")?.path).toBe(
      "src/helper.cjs",
    );
    expect(fillsAnd("explore/look.mts", "await page.evaluate(() => 1);")?.path).toBe("explore/look.mts");
    expect(fillsAnd("scratch/notes.md", "Use page.evaluate to read the total.")).toBeUndefined();
    expect(fillsAnd("src/fixture.json", '{"evaluate": true}')).toBeUndefined();
  });

  it("applies to every live step once the build has the caller's card, fillCard or not", () => {
    const files = new Map([["explore/look.mjs", `return await page.locator("#number").inputValue();`]]);
    expect(cardReadback(files, false)).toBeUndefined();
    expect(cardReadbackRefusal(files, { target: "liveBrowser" }, false)).toBeUndefined();
    expect(cardReadbackRefusal(files, { target: "liveBrowser" }, true)).toBe(
      `explore/look.mjs line 1 reads a field's value: ${rule}. Nothing was executed.`,
    );
  });

  // The host types no card in an explore step, so one may read the page until a card may be on it,
  // even importing the file that fills it.
  it("lets an explore step read the page until a card may be on it", () => {
    const files = new Map([
      ["src/flow.mjs", `export const chooseStore = async () => {};\n${fills}`],
      ["explore/look.mjs", `import { chooseStore } from "../src/flow.mjs";\nreturn await page.locator("main").ariaSnapshot();`],
    ]);
    const refusal = `explore/look.mjs line 2 reads an accessibility snapshot: ${rule}. Nothing was executed.`;
    expect(cardReadbackRefusal(files, { target: "liveBrowser", purpose: "explore" }, false)).toBeUndefined();
    expect(cardReadbackRefusal(files, { target: "liveBrowser", purpose: "explore" }, true)).toBe(refusal);
    expect(cardReadbackRefusal(files, { target: "liveBrowser", purpose: "act" }, false)).toBe(refusal);
    expect(cardReadbackRefusal(files, { target: "liveBrowser" }, false)).toBe(refusal);
  });

  it("refuses nothing in source that never fills a card, or fills one and only acts", () => {
    expect(
      cardReadback(new Map([["src/tool.mjs", `await page.locator("#q").inputValue();`]]), false),
    ).toBeUndefined();
    expect(
      cardReadback(
        new Map([
          [
            "src/tool.mjs",
            `${fills}\nawait page.getByRole("button", { name: "Pay" }).click();\nconst label = await page.locator("#n").getAttribute("aria-label");\nconst receipt = "invoice.pdf";\nconst pickup = await page.locator("input[name=pickup]:checked").isChecked();`,
          ],
        ]),
        false,
      ),
    ).toBeUndefined();
  });

  it("joins a line continuation in a string, and names the line the code starts on", () => {
    const files = new Map([
      ["src/tool.mjs", fills],
      ["explore/look.mjs", `const a = 1;\nconst name = "ev\\\naluate";\nawait page[name](() => 1);`],
    ]);
    expect(cardReadback(files, false)).toEqual({
      path: "explore/look.mjs",
      line: 2,
      does: "runs code in the page",
    });
  });

  // A step or a tool loads every file under src/, its entrypoint and the files they import. A probe
  // nothing imports never runs with the card, so it neither turns the check on nor is refused.
  describe("given the entrypoints a step or a tool loads", () => {
    const script = (body: string, imports = "") =>
      `${imports}export default async (context, page) => {\n${body}\n};`;
    const fillsCard = `await context.fillCard({ fields: [{ selector: "#number", handle: "h" }] });`;
    const tool = script(`${fillsCard}\nreturn total(page);`, `import { total } from "./total.mjs";\n`);
    const totalReader = `export const total = (page) => page.locator("#total").textContent();`;

    it("ignores a probe nothing imports, wherever the fillCard is", () => {
      const besideTool = new Map([
        ["src/tool.mjs", tool],
        ["src/total.mjs", totalReader],
        ["scratch/probe.mjs", script("return page.evaluate(() => document.title);")],
      ]);
      expect(cardReadback(besideTool, false, ["src/tool.mjs"])).toBeUndefined();
      expect(
        cardReadbackRefusal(besideTool, { target: "liveBrowser" }, false, ["src/tool.mjs"]),
      ).toBeUndefined();
      const alone = new Map([
        ["src/tool.mjs", script(`return page.locator("#total").textContent();`)],
        ["scratch/probe.mjs", script(`${fillsCard}\nreturn page.evaluate(() => document.title);`)],
        ["explore/look.mjs", script(`return page.locator("#number").inputValue();`)],
      ]);
      expect(cardReadback(alone, false, ["src/tool.mjs"])).toBeUndefined();
      expect(cardReadback(alone, false, ["explore/look.mjs"])).toBeUndefined();
      // Run as the step's own entrypoint, the probe fills a card and reads the page.
      expect(cardReadback(alone, false, ["scratch/probe.mjs"])).toEqual({
        path: "scratch/probe.mjs",
        line: 3,
        does: "runs code in the page",
      });
    });

    it("refuses a reader in a helper the entrypoint imports, naming that file", () => {
      const files = new Map([
        [
          "explore/pay.mjs",
          script(`${fillsCard}\nreturn summary(page);`, `import { summary } from "./helpers/summary.mjs";\n`),
        ],
        [
          "explore/helpers/summary.mjs",
          `export const summary = (page) =>\n  page.evaluate(() => document.body.innerText);`,
        ],
        ["scratch/other.mjs", script("return page.content();")],
      ]);
      expect(cardReadback(files, false, ["explore/pay.mjs"])).toEqual({
        path: "explore/helpers/summary.mjs",
        line: 2,
        does: "runs code in the page",
      });
      expect(
        cardReadbackRefusal(files, { target: "liveBrowser", purpose: "act" }, false, [
          "explore/pay.mjs",
        ]),
      ).toBe(`explore/helpers/summary.mjs line 2 runs code in the page: ${rule}. Nothing was executed.`);
    });

    it("scans every file when an import cannot be resolved statically", () => {
      const files = new Map([
        ["src/tool.mjs", script(`${fillsCard}\nconst helper = await import(name);\nreturn helper.total(page);`)],
        ["scratch/probe.mjs", script(`return page.locator("#number").inputValue();`)],
      ]);
      expect(cardReadback(files, false, ["src/tool.mjs"])).toEqual({
        path: "scratch/probe.mjs",
        line: 2,
        does: "reads a field's value",
      });
    });

    it("scans every file when an entrypoint is not among the files", () => {
      const files = new Map([
        ["src/tool.mjs", script(fillsCard)],
        ["scratch/probe.mjs", script("return page.content();")],
      ]);
      expect(cardReadback(files, false, ["src/missing.mjs"])?.path).toBe("scratch/probe.mjs");
    });

    it("checks a publication's variant entrypoints with its own", () => {
      const files = new Map([
        ["src/tool.mjs", tool],
        ["src/total.mjs", totalReader],
        [
          "explore/variant.mjs",
          script(`${fillsCard}\nreturn read(page);`, `import { read } from "./read.mjs";\n`),
        ],
        ["explore/read.mjs", `export const read = (page) => page.locator("form").innerHTML();`],
        ["scratch/probe.mjs", script("return page.screenshot();")],
      ]);
      expect(cardReadback(files, false, ["src/tool.mjs"])).toBeUndefined();
      expect(cardReadback(files, false, ["src/tool.mjs", "explore/variant.mjs"])).toEqual({
        path: "explore/read.mjs",
        line: 1,
        does: "reads the page's markup",
      });
    });

    it("still scans the loaded files once the build has the caller's card", () => {
      const files = new Map([
        ["src/tool.mjs", script(`return page.locator("#total").textContent();`)],
        ["scratch/probe.mjs", script(`return page.locator("#number").inputValue();`)],
      ]);
      expect(
        cardReadbackRefusal(files, { target: "liveBrowser" }, true, ["src/tool.mjs"]),
      ).toBeUndefined();
      expect(
        cardReadbackRefusal(files, { target: "liveBrowser" }, true, ["scratch/probe.mjs"]),
      ).toBe(`scratch/probe.mjs line 2 reads a field's value: ${rule}. Nothing was executed.`);
    });
  });

  it("reads only the authored folders, so a skill that names fillCard turns nothing on", () => {
    const files = new Map([
      [".agents/caller-input/SKILL.md", "Pass the handles to the context's `fillCard`."],
      ["explore/look.mjs", `return await page.locator("#number").inputValue();`],
    ]);
    expect(cardReadback(files, false)).toBeUndefined();
    expect(
      cardReadback(new Map([["src/tool.mjs", fills], ["notes/look.mjs", "await page.evaluate(() => 1);"]]), false),
    ).toBeUndefined();
  });
});
