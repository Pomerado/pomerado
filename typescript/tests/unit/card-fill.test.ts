import { Effect, Either, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { inspectAutofillStep, untrustedTarget } from "../../src/destinations/autofill-step.js";
import type { AutofillStep, FillSlot } from "../../src/destinations/autofill-step.js";
import { makeRunCardHandles, runCardFill, scriptAnswers } from "../../src/destinations/card-fill.js";
import type { CardFillFields, CardFillReview } from "../../src/destinations/card-fill.js";
import {
  billingSlots,
  isCardSlot,
  onPaymentFrameOrigin,
  paymentFrameOrigins,
} from "../../src/destinations/payment-frames.js";
import {
  guardianExecutionPolicy,
  nativeExecutionEnvironment,
} from "../../src/guardian/execution-policy.js";
import { ExecutionRequest } from "../../src/mint/contracts.js";
import { makeSecretHandles } from "../../src/mint/secret-handles.js";
import { makeRunSecrets, registerSecretAnswer } from "../../src/inputs/secrets.js";

const site = "https://www.restaurant.example";
const checkout = `${site}/reservations/checkout/?party_size=3`;
const popup = { opener: "primary" as const, origin: site };
const stripeFrame =
  "https://js.stripe.com/v3/elements-inner-accessory-target-0000.html#__shared_params__[version]=v3";

/** A control as the page reports it before typing. */
const target = (ownerUrl: string) => ({
  ownerUrl,
  documentOrigin: new URL(ownerUrl).origin,
  actions: [],
  methods: [],
  editable: true,
  control: "text" as const,
  empty: true,
});
const described = (id: string, label: string, name: string, placeholder: string) => ({
  tag: "INPUT",
  role: null,
  formMethod: null,
  type: "text",
  name,
  id,
  autocomplete: null,
  inputmode: "numeric",
  label,
  placeholder,
  ariaLabel: null,
  text: null,
});
// Stripe's Payment Element as a restaurant checkout shows it: four fields in one js.stripe.com frame.
const stripeFields = [
  { selector: "#payment-numberInput", described: described("payment-numberInput", "Card number", "number", "1234 1234 1234 1234") },
  { selector: "#payment-expiryInput", described: described("payment-expiryInput", "Expiration date", "expiry", "MM / YY") },
  { selector: "#payment-cvcInput", described: described("payment-cvcInput", "Security code", "cvc", "CVC") },
  { selector: "#payment-postalCodeInput", described: described("payment-postalCodeInput", "ZIP code", "postalCode", "12345") },
];

/**
 * A primary tab whose first call answers the inspection, then each field's focus, then the read.
 * `swappedAt`, a call's number, answers that call with every field moved into `swappedTo`'s frame.
 */
const scriptedPage = (
  options: {
    /** From this call on: the inspection of the last `alone` fields, one unless set, each one's focus, then the read. */
    readonly lastAloneAt?: number;
    readonly alone?: number;
    /** The call from which the last field takes typing; before it, the field is disabled. */
    readonly lastEditableAt?: number;
    readonly frameUrl?: string;
    readonly topUrl?: string;
    readonly ancestors?: readonly string[];
    readonly methods?: readonly string[];
    readonly explicitGet?: boolean;
    readonly swappedAt?: number;
    readonly swappedTo?: string;
    readonly swappedActions?: readonly string[];
    /** How many of Stripe's fields the page shows, from the first. */
    readonly fields?: number;
    /** The inspection's answer in place of the one the page gives. */
    readonly inspected?: (answer: object) => object;
    /** The call, by its number, that the page never answers. */
    readonly unansweredAt?: number;
  } = {},
) => {
  const calls: string[] = [];
  const frameUrl = options.frameUrl ?? stripeFrame;
  const topUrl = options.topUrl ?? checkout;
  const targets = (url: string) =>
    stripeFields.slice(0, options.fields).map((field, index, shown) => ({
      target: {
        ...target(url),
        ...(index === shown.length - 1 && calls.length < (options.lastEditableAt ?? 0) ? { editable: false } : {}),
        ...(options.ancestors === undefined ? {} : { ancestors: options.ancestors }),
        ...(options.methods === undefined ? {} : { methods: options.methods }),
        ...(options.explicitGet === undefined ? {} : { explicitGet: options.explicitGet }),
      },
      described: field.described,
    }));
  return {
    calls,
    page: {
      targetId: "primary",
      execute: (code: string) =>
        Effect.sync(() => {
          calls.push(code);
          const alone = calls.length - (options.lastAloneAt ?? Infinity);
          const last = options.alone ?? 1;
          if (alone >= 0)
            return alone === 0
              ? { fields: targets(frameUrl).slice(-last), submit: null, buttons: [], url: topUrl }
              : alone <= last
                ? { focused: true, url: topUrl }
                : { submit: "none", url: topUrl };
          if (calls.length === options.swappedAt)
            return {
              changed: {
                fields: targets(options.swappedTo ?? frameUrl).map(({ target: moved }) => ({
                  ...moved,
                  ...(options.swappedActions === undefined ? {} : { actions: options.swappedActions }),
                })),
                submit: null,
              },
              url: topUrl,
            };
          if (calls.length === 1) {
            const answer = { fields: targets(frameUrl), submit: null, buttons: [], url: topUrl };
            return options.inspected?.(answer) ?? answer;
          }
          return calls.length <= 1 + stripeFields.length
            ? { focused: true, url: topUrl }
            : { submit: "none", url: topUrl };
        }).pipe(
          Effect.filterOrFail(
            () => calls.length !== options.unansweredAt,
            () => new Error("The frame did not answer"),
          ),
        ),
    },
  };
};

const cardAnswers = {
  number: { type: "secret" as const, value: "4242 4242 4242 4242" },
  expiry: { type: "secret" as const, value: "12/34" },
  cvc: { type: "secret" as const, value: "123" },
  zip: { type: "secret" as const, value: "94110" },
  code: { type: "secret" as const, value: "551234" },
};
const cardKinds = {
  number: "card_number",
  expiry: "card_expiry",
  cvc: "card_cvc",
  zip: "billing_postal_code",
  code: "one_time_code",
} as const;
const issued = () => {
  const handles = makeSecretHandles();
  const answers = handles.issue(cardAnswers, cardKinds);
  const handle = (id: keyof typeof cardAnswers) => {
    const answer = answers[id];
    if (answer?.type !== "secret") throw new Error("Not a secret");
    return answer.value;
  };
  return { handles, handle };
};
const stripeStep = (handle: (id: keyof typeof cardAnswers) => string) => ({
  fields: [
    { selector: "#payment-numberInput", handle: handle("number") },
    { selector: "#payment-expiryInput", handle: handle("expiry") },
    { selector: "#payment-cvcInput", handle: handle("cvc") },
    { selector: "#payment-postalCodeInput", handle: handle("zip") },
  ],
});

const run = (
  options: {
    readonly lastAloneAt?: number;
    readonly alone?: number;
    readonly lastEditableAt?: number;
    readonly billingPostalCode?: string;
    readonly billing?: Parameters<typeof runCardFill>[0]["billing"];
    readonly frameUrl?: string;
    readonly topUrl?: string;
    readonly ancestors?: readonly string[];
    readonly methods?: readonly string[];
    readonly explicitGet?: boolean;
    readonly swappedAt?: number;
    readonly swappedTo?: string;
    readonly swappedActions?: readonly string[];
    readonly step?: (handle: (id: keyof typeof cardAnswers) => string) => CardFillFields;
    readonly fillVia?: Parameters<typeof runCardFill>[0]["fillVia"];
    readonly reviewDenies?: boolean;
    readonly checkoutOrigins?: readonly string[];
    readonly inspected?: (answer: object) => object;
    readonly unansweredAt?: number;
    readonly unfillableCheck?: true;
    /** What a phone field keeps once typed and read back, when not the number typed. */
    readonly phoneKept?: "changed" | "cut_short";
  } = {},
) => {
  const { handles, handle } = issued();
  const step = (options.step ?? stripeStep)(handle);
  const { page, calls } = scriptedPage({ ...options, fields: step.fields.length });
  const typed: string[] = [];
  // The target each value was typed into: a pop-up's, or none for the primary tab.
  const typedInto: (string | undefined)[] = [];
  // Each typed value the host asked to read back as a phone number.
  const readBack: string[] = [];
  const reviews: CardFillReview[] = [];
  const fenced: string[] = [];
  // Every card answer the step reads, by handle.
  const read: string[] = [];
  const outcome = Effect.runPromise(
    runCardFill({
      step,
      handles: {
        kindOf: (named) => {
          read.push(named);
          return handles.kindOf(named);
        },
        cardValues: (named) => {
          read.push(...named);
          return handles.cardValues(named);
        },
      },
      ...(options.fillVia === undefined ? {} : { fillVia: options.fillVia }),
      billingPostalCode: options.billingPostalCode,
      billing: options.billing,
      ...(options.checkoutOrigins === undefined ? {} : { checkoutOrigins: options.checkoutOrigins }),
      ...(options.unfillableCheck === undefined ? {} : { unfillableCheck: options.unfillableCheck }),
      page,
      keyboard: {
        insertText: (into, text, insertion) =>
          Effect.sync(() => {
            typed.push(text);
            typedInto.push(into.targetId);
            if (insertion?.phone !== true) return "inserted" as const;
            readBack.push(text);
            return options.phoneKept ?? ("inserted" as const);
          }),
      },
      siteOrigin: site,
      review: (source) =>
        Effect.sync(() => {
          reviews.push(source);
        }).pipe(
          Effect.zipRight(options.reviewDenies === true ? Effect.fail(new Error("denied")) : Effect.void),
        ),
      beforeTyping: () =>
        Effect.sync(() => {
          fenced.push("before typing");
        }),
    }),
  );
  return { outcome, typed, typedInto, readBack, reviews, calls, fenced, read };
};

describe("payment frame origins", () => {
  it("lists https origins only", () => {
    for (const origin of paymentFrameOrigins) {
      const url = new URL(origin);
      expect(url.protocol).toBe("https:");
      expect(url.origin).toBe(origin);
    }
    expect(paymentFrameOrigins).toContain("https://js.stripe.com");
  });

  it.each([
    [stripeFrame, true],
    ["https://web.squarecdn.com/1.0/card.html", true],
    ["https://checkout.pci.shopifyinc.com/build/0000000/number-ltr.html", true],
    ["https://hpc.freedompay.com/api/v1.5/controls/payment", true],
    ["https://hpc.uat.freedompay.com/api/v1.5/controls/payment", false],
    ["https://m.stripe.network/inner.html", false],
    ["https://pay.google.com/gp/p/ui/pay", false],
    ["https://evil.js.stripe.com/v3/elements.html", false],
    ["http://js.stripe.com/v3/elements.html", false],
    ["https://js.stripe.com:8443/v3/elements.html", false],
    ["https://user:pass@js.stripe.com/v3/elements.html", false],
  ])("judges %s on the list: %s", (url, listed) => {
    expect(onPaymentFrameOrigin(url)).toBe(listed);
  });

  it("names the four parts of a card", () => {
    expect(["card_number", "card_expiry", "card_cvc", "billing_postal_code"].every(isCardSlot)).toBe(
      true,
    );
    expect(isCardSlot("password")).toBe(false);
    expect(isCardSlot("zip")).toBe(false);
  });
});

describe("the card branch of the typing guard", () => {
  const trust = { siteOrigin: site, authenticationOrigins: [], paymentFrameOrigins };
  const step = (slot: FillSlot): AutofillStep<FillSlot> => ({
    fields: [{ selector: "#payment-numberInput", slot }],
  });

  it("never trusts a password field in a payment frame", () => {
    expect(
      untrustedTarget({ fields: [target(stripeFrame)], submit: null }, step("password"), trust, 0),
    ).toMatchObject({ outcome: "refused", reason: "credential_target_refused" });
  });

  it("takes a select only for a split expiry's month or year, or a billing country, region or postal code, and a dropdown only for a billing country or region", () => {
    const select = { ...target(stripeFrame), editable: false, control: "select" as "select" | "combobox" };
    const judged = (slot: FillSlot, control = select) =>
      untrustedTarget({ fields: [control], submit: null }, step(slot), trust, 0);
    for (const slot of [
      "card_expiry_month",
      "card_expiry_year",
      "billing_country",
      "billing_country_name",
      "billing_region",
      "billing_postal_code",
    ] as const)
      expect(judged(slot)).toBeUndefined();
    for (const slot of ["card_expiry", "cardholder_name", "billing_city", "billing_address_line1"] as const)
      expect(judged(slot)).toMatchObject({ outcome: "refused", reason: "not_editable" });
    // A custom dropdown takes an option from core only for a billing country or region.
    const combobox = { ...select, control: "combobox" as const };
    for (const slot of ["billing_country", "billing_country_name", "billing_region"] as const)
      expect(judged(slot, combobox)).toBeUndefined();
    for (const slot of ["billing_postal_code", "card_expiry_month", "billing_city"] as const)
      expect(judged(slot, combobox)).toMatchObject({ outcome: "refused", reason: "not_editable" });
  });

  it("refuses a card step whose page's top document is off the site", async () => {
    const { page } = scriptedPage({ topUrl: "https://checkout.stripe.com/c/pay/cs_test" });
    const inspected = await Effect.runPromise(
      inspectAutofillStep({
        step: step("card_number"),
        page,
        siteOrigin: site,
        authenticationOrigins: [],
        paymentFrameOrigins,
      }),
    );
    expect(inspected).toMatchObject({ outcome: "refused", reason: "credential_target_refused" });
    expect("failureDetail" in inspected ? inspected.failureDetail?.phase : undefined).toBe(
      "top_document",
    );
  });
});

describe("a card-fill step", () => {
  it("types each card answer into Stripe's fields, with only handles in the review and result", async () => {
    const { outcome, typed, reviews, fenced } = run();
    const result = await outcome;
    expect(result.status).toBe("filled");
    expect(typed).toEqual(["4242 4242 4242 4242", "12/34", "123", "94110"]);
    expect(fenced).toEqual(["before typing"]);
    expect(reviews).toHaveLength(1);
    const reviewed = JSON.stringify(reviews);
    expect(reviewed).toContain("{{secret.s1}}");
    expect(reviewed).toContain("card_number");
    expect(reviewed).toContain("Card number");
    for (const value of ["4242", "12/34", "94110"]) {
      expect(reviewed).not.toContain(value);
      expect(result.observations).not.toContain(value);
    }
  });

  it("refuses a handle that is not a card answer before any review", async () => {
    const { outcome, typed, reviews, calls } = run({
      step: (handle) => ({ fields: [{ selector: "#payment-numberInput", handle: handle("code") }] }),
    });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(result.observations).toContain("{{secret.s5}} is not a card answer");
    expect(typed).toEqual([]);
    expect(reviews).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("refuses a selector that reaches into another frame", async () => {
    const { outcome, typed, reviews } = run({
      step: (handle) => ({
        fields: [{ selector: "iframe >> internal:control=enter-frame >> #number", handle: handle("number") }],
      }),
    });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(result.observations).toContain("reaches into another frame");
    expect(typed).toEqual([]);
    expect(reviews).toEqual([]);
  });

  it("refuses card fields in a frame that is not a listed payment origin", async () => {
    const { outcome, typed, reviews } = run({ frameUrl: "https://evil-pay.example/card.html" });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(result.observations).toContain("https://evil-pay.example");
    expect(typed).toEqual([]);
    expect(reviews).toEqual([]);
  });

  it("types each card answer into Toast's hosted checkout frame", async () => {
    const { outcome, typed } = run({
      frameUrl: "https://payments.toasttab.com/assets/checkout.production.html",
    });
    expect((await outcome).status).toBe("filled");
    expect(typed).toEqual(["4242 4242 4242 4242", "12/34", "123", "94110"]);
  });

  it("types each card answer into Gr4vy's Secure Fields frame, on its host for one Gr4vy ID", async () => {
    const { outcome, typed } = run({
      frameUrl: "https://secure-fields.merchant.gr4vy.app/fields.html",
    });
    expect((await outcome).status).toBe("filled");
    expect(typed).toEqual(["4242 4242 4242 4242", "12/34", "123", "94110"]);
    // Another Gr4vy host, and one more label in the Gr4vy ID's place, stay off the list.
    const lookalikes = [
      "https://cdn.merchant.gr4vy.app/",
      "https://secure-fields.sandbox.merchant.gr4vy.app/",
    ];
    expect(
      await Promise.all(
        lookalikes.map(async (frameUrl) => (await run({ frameUrl }).outcome).status),
      ),
    ).toEqual(["refused", "refused"]);
  });

  it.each([
    "https://www.toasttab.com/checkout/card.html",
    "https://payments.toasttab.com.evil.example/assets/checkout.production.html",
  ])("refuses card fields in a frame on %s", async (frameUrl) => {
    const { outcome, typed } = run({ frameUrl });
    expect((await outcome).status).toBe("refused");
    expect(typed).toEqual([]);
  });

  it("refuses a payment frame that a frame off the site wraps, naming that frame", async () => {
    const { outcome, typed, reviews } = run({ ancestors: ["https://wrapper.example"] });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(JSON.parse(result.observations)).toEqual({
      cardFill: "refused",
      message: `The host typed nothing: field 1 is in a frame on https://wrapper.example. Card answers go only into this site's own page or a payment frame on ${paymentFrameOrigins.join(", ")}.`,
    });
    expect(typed).toEqual([]);
    expect(reviews).toEqual([]);
    // A frame on the site, or on the payment frame's own origin, may hold it.
    const nested = await run({ ancestors: ["https://js.stripe.com", site] }).outcome;
    expect(nested.status).toBe("filled");
  });

  it("refuses card fields on the site's own page in a form whose attribute says GET", async () => {
    const { outcome, typed } = run({ frameUrl: checkout, methods: ["get"], explicitGet: true });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(result.observations).toContain("field 1's form sends by GET");
    expect(typed).toEqual([]);
    // A bare form reads as GET too, but nothing says so: a page submits it with its own code.
    expect((await run({ frameUrl: checkout, methods: ["get"] }).outcome).status).toBe("filled");
    expect(
      (await run({ frameUrl: checkout, methods: ["post"], explicitGet: false }).outcome).status,
    ).toBe("filled");
    // A payment frame's own form is the processor's, which posts nothing itself.
    expect((await run({ methods: ["get"], explicitGet: true }).outcome).status).toBe("filled");
  });

  it("keeps the reason of a change that moved no frame, such as where a form sends", async () => {
    const { outcome, typed } = run({
      swappedAt: 2,
      swappedActions: [`${site}/reservations/pay`],
    });
    const result = await outcome;
    expect(typed).toEqual([]);
    expect(result.status).toBe("refused");
    const refusal = JSON.parse(result.observations);
    expect(refusal).toMatchObject({ cardFill: "refused", field: 1 });
    expect(refusal.message).toBeUndefined();
  });

  it("types nothing more once a frame off the list is swapped in after the first field", async () => {
    // Call 1 inspects, call 2 types field 1, call 3 finds every field moved to another frame.
    const { outcome, typed } = run({ swappedAt: 3, swappedTo: "https://evil-pay.example/card.html" });
    const result = await outcome;
    expect(typed).toEqual(["4242 4242 4242 4242"]);
    expect(result).toMatchObject({ status: "failed", typed: true });
    expect(JSON.parse(result.observations)).toEqual({
      cardFill: "failed",
      fields: [
        { slot: "card_number", status: "filled" },
        { slot: "card_expiry", status: "failed" },
        { slot: "card_cvc", status: "not_attempted" },
        { slot: "billing_postal_code", status: "not_attempted" },
      ],
    });
  });

  it("names the listed origins when a field moves off the list before anything is typed", async () => {
    // Call 2, the first field's own call, finds every field moved to another frame.
    const { outcome, typed } = run({ swappedAt: 2, swappedTo: "https://evil-pay.example/card.html" });
    const result = await outcome;
    expect(typed).toEqual([]);
    expect(result.status).toBe("refused");
    expect(JSON.parse(result.observations).message).toBe(
      `The host typed nothing: field 1 is in a frame on https://evil-pay.example. Card answers go only into this site's own page or a payment frame on ${paymentFrameOrigins.join(", ")}.`,
    );
  });

  it("refuses when the page's top document is not on the site", async () => {
    const { outcome, typed, reviews } = run({ topUrl: "https://checkout.stripe.com/c/pay/x" });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(result.observations).toContain("top document is not on this site");
    expect(typed).toEqual([]);
    expect(reviews).toEqual([]);
  });

  it.each([
    ["in a payment frame", stripeFrame],
    ["on its own page", "https://shop.storefront.example/checkout"],
  ])("types the card on a checkout origin the owner approved, %s", async (_, frameUrl) => {
    const { outcome, typed } = run({
      topUrl: "https://shop.storefront.example/checkout",
      frameUrl,
      checkoutOrigins: ["https://shop.storefront.example"],
    });
    expect((await outcome).status).toBe("filled");
    expect(typed).toEqual(["4242 4242 4242 4242", "12/34", "123", "94110"]);
  });

  it("refuses a top document on another origin of an approved checkout's registrable domain, naming the approved ones", async () => {
    const { outcome, typed, reviews } = run({
      topUrl: "https://other.storefront.example/checkout",
      checkoutOrigins: ["https://shop.storefront.example"],
    });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(JSON.parse(result.observations).message).toBe(
      "The host typed nothing: the page's top document is not on this site or its approved checkout origins (https://shop.storefront.example). Card answers go only into this site's own page or a payment frame on it, never a provider's page or a pop-up or tab off this site.",
    );
    expect(typed).toEqual([]);
    expect(reviews).toEqual([]);
  });
});

describe("a card-fill step on a checkout the site opened in a pop-up", () => {
  const inPopup = (handle: (id: keyof typeof cardAnswers) => string) => ({
    ...stripeStep(handle),
    popup,
  });

  it("inspects, rechecks and types on the pop-up's own page", async () => {
    const { outcome, typed, typedInto, calls } = run({
      step: inPopup,
      inspected: (answer) => ({ ...answer, popupTargetId: "popup-1" }),
    });
    expect((await outcome).status).toBe("filled");
    expect(typed).toEqual(["4242 4242 4242 4242", "12/34", "123", "94110"]);
    expect(typedInto).toEqual(["popup-1", "popup-1", "popup-1", "popup-1"]);
    // Every call finds the one page the primary tab opened on the pop-up's origin, and each call
    // after the inspection refuses a page other than the one it inspected.
    expect(calls.every((code) => code.includes(`const popupOrigin = ${JSON.stringify(site)};`))).toBe(true);
    expect(calls.slice(1).every((code) => code.includes('if (popupTargetId !== "popup-1")'))).toBe(true);
    // A step that names no pop-up stays on the primary tab.
    const primary = run();
    await primary.outcome;
    expect(primary.calls.some((code) => code.includes("popupOrigin"))).toBe(false);
    expect(primary.typedInto).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("refuses a pop-up off the site before any page call", async () => {
    const { outcome, calls, reviews } = run({
      step: (handle) => ({
        ...stripeStep(handle),
        popup: { opener: "primary", origin: "https://pay.provider.example" },
      }),
    });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(JSON.parse(result.observations).message).toContain("top document is not on this site");
    expect([calls, reviews]).toEqual([[], []]);
  });

  it("names the page and how many frames it searched when it finds no field", async () => {
    const { outcome } = run({
      inspected: () => ({ error: "not_found", target: 0, url: checkout, searched: { frames: 3, matches: [] } }),
    });
    expect(JSON.parse((await outcome).observations)).toEqual({
      cardFill: "refused",
      reason: "not_found",
      field: 1,
      pageOrigin: site,
      framesSearched: 3,
    });
  });

  it("names the call, the field's slot and its frame's kind when the page doesn't answer, never an origin", async () => {
    // The card frame takes no focus: the field's own call goes unanswered before anything is typed.
    const focus = run({ unansweredAt: 2 });
    expect(JSON.parse((await focus.outcome).observations)).toEqual({
      cardFill: "refused",
      reason: "page_unavailable",
      call: "focus",
      slot: "card_number",
      frame: "payment_frame",
    });
    expect(focus.typed).toEqual([]);

    // A field on the site's own page, in its top document or in a frame on the page's origin.
    const ownPage = (topFrame: boolean) =>
      run({
        unansweredAt: 2,
        frameUrl: checkout,
        inspected: (answer) =>
          topFrame
            ? {
                ...answer,
                fields: Reflect.get(answer, "fields").map((field: { target: object }) => ({
                  ...field,
                  target: { ...field.target, topFrame: true },
                })),
              }
            : answer,
      });
    expect(JSON.parse((await ownPage(true).outcome).observations).frame).toBe("top_document");
    expect(JSON.parse((await ownPage(false).outcome).observations).frame).toBe("same_origin_frame");

    // The inspection itself went unanswered: no field or frame is known yet.
    const inspection = run({ unansweredAt: 1 });
    expect(JSON.parse((await inspection.outcome).observations)).toEqual({
      cardFill: "refused",
      reason: "page_unavailable",
      call: "inspect",
    });
  });
});

describe("a card-fill step the host fills from a payment method", () => {
  const total = { amount: "12.50", currency: "USD" };
  const slotStep = () => ({
    fields: [
      { selector: "#payment-numberInput", slot: "card_number" as const },
      { selector: "#payment-expiryInput", slot: "card_expiry" as const },
      { selector: "#payment-cvcInput", slot: "card_cvc" as const },
    ],
    total,
  });
  const withPostal = () => ({
    ...slotStep(),
    fields: [...slotStep().fields, { selector: "#payment-postalCodeInput", slot: "billing_postal_code" as const }],
  });
  const hostFill = () => {
    const filledBy: Parameters<NonNullable<Parameters<typeof runCardFill>[0]["fillVia"]>>[0][] = [];
    const fillVia: Parameters<typeof runCardFill>[0]["fillVia"] = (checked) =>
      Effect.sync(() => {
        filledBy.push(checked);
        return {
          outcome: "filled" as const,
          fields: checked.step.fields.map(({ slot }) => ({ slot, status: "filled" as const })),
          submit: "none" as const,
          url: checkout,
          typed: true,
        };
      });
    return { filledBy, fillVia };
  };

  // A card form that requires a field no slot covers, such as a company name, can't be filled whole.
  // With the check on, the step stops before its review and typing, naming those fields, typed so a
  // host can let its build end on it; the page code reads which are left only then.
  it("refuses a card form that requires fields the step names none of, before review, naming them", async () => {
    const { filledBy, fillVia } = hostFill();
    const box = (words: string) => ({ words, autocomplete: null, selector: null });
    const inspected = (answer: object) => ({
      ...answer,
      requiredLeft: [box("Company name"), box("Tax ID")],
    });
    const checked = run({ step: slotStep, fillVia, inspected, unfillableCheck: true });
    const result = await checked.outcome;
    expect(result).toMatchObject({
      status: "refused",
      stop: { reason: "fields_unfillable", fields: ["Company name", "Tax ID"] },
    });
    expect(JSON.parse(result.observations)).toEqual({
      cardFill: "refused",
      reason: "fields_unfillable",
      fields: ["Company name", "Tax ID"],
      message:
        "The host can't fill this checkout's required fields: Company name, Tax ID. No card was typed. Name in the step any a card or billing slot covers, and fill any your tool's own input covers before fillCard; otherwise prefer ending with report_blocked host_refused, naming those fields, over asking the caller for them.",
    });
    expect([checked.reviews, checked.typed, filledBy]).toEqual([[], [], []]);
    expect(checked.calls).toHaveLength(1);
    expect(checked.calls[0]).toContain("requiredLeft");

    // Without the check, the page code reads none and the step fills as before.
    const unchecked = run({ step: slotStep, fillVia, inspected });
    expect((await unchecked.outcome).status).toBe("filled");
    expect(unchecked.calls[0]).not.toContain("requiredLeft");
  });

  it("hands the checked fields and the total to the host after review, reading no card answer", async () => {
    const { filledBy, fillVia } = hostFill();
    const { outcome, typed, reviews, fenced, read } = run({ step: slotStep, fillVia });
    const result = await outcome;
    expect(read).toEqual([]);
    expect(result.status).toBe("filled");
    expect(JSON.parse(result.observations)).toEqual({
      cardFill: "filled",
      fields: ["card_number", "card_expiry", "card_cvc"].map((slot) => ({ slot, status: "filled" })),
    });
    expect(typed).toEqual([]);
    expect(fenced).toEqual(["before typing"]);
    expect(reviews.map((review) => review.step)).toEqual([slotStep()]);
    expect(filledBy).toHaveLength(1);
    expect(filledBy[0]?.total).toEqual(total);
    expect(filledBy[0]?.step).toEqual({ fields: slotStep().fields });
    expect(filledBy[0]?.inspection.page).toBe(reviews[0]?.page);
  });

  // A step that types only a saved card's code names that card as the page shows it, for the
  // host's review to check against the payment method; a saved card beside other fields fills nothing.
  it("hands the host's review the saved card a code-only step names, and refuses one beside other fields", async () => {
    const savedCard = { brand: "Visa", last4: "1002" };
    const codeStep = () => ({ fields: [{ selector: "#payment-cvcInput", slot: "card_cvc" as const }], total, savedCard });
    const code = run({ step: codeStep, fillVia: hostFill().fillVia });
    expect((await code.outcome).status).toBe("filled");
    expect(code.reviews.map((review) => review.step)).toEqual([codeStep()]);
    const { filledBy, fillVia } = hostFill();
    const beside = run({ step: () => ({ ...slotStep(), savedCard }), fillVia });
    expect((await beside.outcome).status).toBe("refused");
    expect([beside.reviews, filledBy]).toEqual([[], []]);
  });

  it("hands the host a pop-up step with the pop-up page it inspected", async () => {
    const { filledBy, fillVia } = hostFill();
    const { outcome } = run({
      step: () => ({ ...slotStep(), popup }),
      fillVia,
      inspected: (answer) => ({ ...answer, popupTargetId: "popup-1" }),
    });
    expect((await outcome).status).toBe("filled");
    expect(filledBy[0]?.step.popup).toEqual(popup);
    expect(filledBy[0]?.inspection).toMatchObject({ popupTargetId: "popup-1", url: checkout });
  });

  it("refuses card fields in a frame off the list before the host fills", async () => {
    const { filledBy, fillVia } = hostFill();
    const { outcome, reviews } = run({
      step: slotStep,
      fillVia,
      frameUrl: "https://evil-pay.example/card.html",
    });
    expect((await outcome).status).toBe("refused");
    expect(reviews).toEqual([]);
    expect(filledBy).toEqual([]);
  });

  it("still types the caller's card for a step that names handles, even with fillVia", async () => {
    const { filledBy, fillVia } = hostFill();
    const { outcome, typed } = run({ fillVia });
    expect((await outcome).status).toBe("filled");
    expect(typed).toEqual(["4242 4242 4242 4242", "12/34", "123", "94110"]);
    expect(filledBy).toEqual([]);
  });

  it("never has the host fill once the review denies the step", async () => {
    const { filledBy, fillVia } = hostFill();
    const { outcome, reviews, fenced } = run({ step: slotStep, fillVia, reviewDenies: true });
    await expect(outcome).rejects.toThrow("denied");
    expect(reviews).toHaveLength(1);
    expect([fenced, filledBy]).toEqual([[], []]);
  });

  it("is refused by a host that doesn't fill payment methods", async () => {
    const { outcome, typed, reviews, calls } = run({ step: slotStep });
    const result = await outcome;
    expect(result.status).toBe("refused");
    expect(JSON.parse(result.observations).message).toBe("This host doesn't fill payment methods.");
    expect([typed, reviews, calls]).toEqual([[], [], []]);
  });

  it("types the payer's billing postal code itself once the host filled the card", async () => {
    const { filledBy, fillVia } = hostFill();
    const { outcome, typed, reviews, calls } = run({ step: withPostal, fillVia, billingPostalCode: "94110", lastAloneAt: 2 });
    const result = await outcome;
    expect(JSON.parse(result.observations)).toEqual({
      cardFill: "filled",
      fields: ["card_number", "card_expiry", "card_cvc", "billing_postal_code"].map((slot) => ({ slot, status: "filled" })),
    });
    expect(reviews.map((review) => review.step)).toEqual([withPostal()]);
    expect(filledBy[0]?.step).toEqual({ fields: slotStep().fields });
    expect(typed).toEqual(["94110"]);
    expect(calls).toHaveLength(4);
    expect(JSON.stringify(reviews)).not.toContain("94110");

    // A postal code the payer's details lack, or hold blank, is never typed.
    for (const billingPostalCode of [undefined, "", "  "]) {
      const unsaved = run({ step: withPostal, fillVia, ...(billingPostalCode === undefined ? {} : { billingPostalCode }) });
      const result = await unsaved.outcome;
      expect(JSON.parse(result.observations).message).toBe("The host typed nothing: it has no billing postal code to fill.");
      expect(result).toMatchObject({ stop: { reason: "payer_detail_missing", slot: "billing_postal_code" } });
      expect([unsaved.calls, unsaved.reviews, filledBy.length]).toEqual([[], [], 1]);
    }

    // A postal field on another field's selector would type over what the host filled there.
    const onCvc = run({
      step: () => ({
        ...slotStep(),
        fields: [...slotStep().fields, { selector: "#payment-cvcInput", slot: "billing_postal_code" as const }],
      }),
      fillVia,
      billingPostalCode: "94110",
    });
    expect(JSON.parse((await onCvc.outcome).observations).message).toBe(
      "The host typed nothing: the billing postal code field's selector names another field too.",
    );
    expect([onCvc.calls, onCvc.reviews, filledBy.length]).toEqual([[], [], 1]);

    // The caller's own postal code answer is typed once, never over by the payer's.
    const answered = run({ billingPostalCode: "00000" });
    expect((await answered.outcome).status).toBe("filled");
    expect(answered.typed).toEqual(["4242 4242 4242 4242", "12/34", "123", "94110"]);
  });

  it("types each of the payer's billing details itself once the host filled the card", async () => {
    const { filledBy, fillVia } = hostFill();
    for (const slot of billingSlots) {
      const step = () => ({
        fields: [
          { selector: "#payment-numberInput", slot: "card_number" as const },
          { selector: "#payment-expiryInput", slot },
        ],
        total,
      });
      const { outcome, typed } = run({ step, fillVia, billing: { [slot]: `${slot} value` }, lastAloneAt: 2 });
      expect(JSON.parse((await outcome).observations).fields).toEqual(
        ["card_number", slot].map((filledSlot) => ({ slot: filledSlot, status: "filled" })),
      );
      expect(typed).toEqual([`${slot} value`]);
    }
    expect(filledBy.map(({ step }) => step.fields.map(({ slot }) => slot))).toEqual(billingSlots.map(() => ["card_number"]));

    // A name and a street beside the card, typed in the step's order, never in what Guardian or the page sees.
    const billed = () => ({
      fields: [
        { selector: "#payment-numberInput", slot: "card_number" as const },
        { selector: "#payment-expiryInput", slot: "card_expiry" as const },
        { selector: "#payment-cvcInput", slot: "cardholder_name" as const },
        { selector: "#payment-postalCodeInput", slot: "billing_address_line1" as const },
      ],
      total,
    });
    const billing = { cardholder_name: "Pat Example", billing_address_line1: "1 Main St", billing_city: "Springfield" };
    const both = run({ step: billed, fillVia, billing, lastAloneAt: 2, alone: 2 });
    expect((await both.outcome).status).toBe("filled");
    expect(both.typed).toEqual(["Pat Example", "1 Main St"]);
    expect(both.calls).toHaveLength(5);
    expect(JSON.stringify([both.reviews, both.calls])).not.toMatch(/Pat Example|1 Main St/u);

    // A detail the payer's profile lacks, or holds blank, stops the step before any page call, naming it,
    // with the reason and slot a host reads to tell the payer's gap from a broken step.
    for (const lacking of [{ cardholder_name: "Pat Example" }, { ...billing, billing_address_line1: "  " }]) {
      const missing = run({ step: billed, fillVia, billing: lacking });
      const result = await missing.outcome;
      expect(result).toMatchObject({ status: "refused", stop: { reason: "payer_detail_missing", slot: "billing_address_line1" } });
      expect(JSON.parse(result.observations)).toEqual({
        cardFill: "refused",
        reason: "payer_detail_missing",
        slot: "billing_address_line1",
        message: "The host typed nothing: it has no billing address line1 to fill.",
      });
      expect([missing.calls, missing.reviews]).toEqual([[], []]);
    }
    expect(filledBy).toHaveLength(billingSlots.length + 1);
  });

  it("refuses a step of billing details alone, or one whose detail shares another field's selector, before any page call", async () => {
    const { filledBy, fillVia } = hostFill();
    const alone = run({
      step: () => ({ fields: [{ selector: "#payment-numberInput", slot: "cardholder_name" as const }], total }),
      fillVia,
      billing: { cardholder_name: "Pat Example" },
    });
    expect(JSON.parse((await alone.outcome).observations).message).toBe(
      "The host typed nothing: name a card slot besides the billing details.",
    );
    expect([alone.calls, alone.reviews, alone.typed]).toEqual([[], [], []]);

    // Typed after the host's fill, the name would replace the security code the host typed there.
    const onCvc = run({
      step: () => ({
        ...slotStep(),
        fields: [...slotStep().fields, { selector: "#payment-cvcInput", slot: "cardholder_name" as const }],
      }),
      fillVia,
      billing: { cardholder_name: "Pat Example" },
    });
    expect(JSON.parse((await onCvc.outcome).observations).message).toBe(
      "The host typed nothing: the cardholder name field's selector names another field too.",
    );
    expect([onCvc.calls, onCvc.reviews, onCvc.typed, filledBy]).toEqual([[], [], [], []]);
  });

  it("refuses a billing detail that takes typing whose field is a select before the host fills the card", async () => {
    const { filledBy, fillVia } = hostFill();
    const { outcome, typed, reviews } = run({
      step: () => ({
        fields: [
          { selector: "#payment-numberInput", slot: "card_number" as const },
          { selector: "#payment-expiryInput", slot: "billing_city" as const },
        ],
        total,
      }),
      fillVia,
      billing: { billing_city: "Springfield" },
      inspected: (answer) => {
        const { fields } = answer as { fields: { target: object; described: object }[] };
        return {
          ...answer,
          fields: fields.map((field, index) =>
            index === 1 ? { ...field, target: { ...field.target, control: "select", editable: false } } : field,
          ),
        };
      },
    });
    expect(JSON.parse((await outcome).observations)).toMatchObject({ cardFill: "refused", reason: "not_editable", field: 2 });
    expect([typed, reviews, filledBy]).toEqual([[], [], []]);
  });

  it("reads a billing phone back once typed, and fails a number the field changed or cut short", async () => {
    const { fillVia } = hostFill();
    const step = () => ({
      fields: [
        { selector: "#payment-numberInput", slot: "card_number" as const },
        { selector: "#payment-expiryInput", slot: "billing_phone" as const },
      ],
      total,
    });
    const billing = { billing_phone: "+1 415 555 0100" };
    const kept = run({ step, fillVia, billing, lastAloneAt: 2 });
    expect((await kept.outcome).status).toBe("filled");
    expect(kept.readBack).toEqual(["+1 415 555 0100"]);
    for (const phoneKept of ["changed", "cut_short"] as const) {
      const lost = run({ step, fillVia, billing, lastAloneAt: 2, phoneKept });
      const result = await lost.outcome;
      expect(result.status).toBe("failed");
      const [card, phone] = JSON.parse(result.observations).fields;
      expect([card, phone.slot]).toEqual([{ slot: "card_number", status: "filled" }, "billing_phone"]);
      expect(phone.status).not.toBe("filled");
    }
    // Any other billing detail is typed with no read-back.
    const named = run({
      step: () => ({
        fields: [
          { selector: "#payment-numberInput", slot: "card_number" as const },
          { selector: "#payment-expiryInput", slot: "cardholder_name" as const },
        ],
        total,
      }),
      fillVia,
      billing: { cardholder_name: "Pat Example" },
      lastAloneAt: 2,
    });
    expect((await named.outcome).status).toBe("filled");
    expect(named.readBack).toEqual([]);
  });

  it("lets a postal field take typing only once the host filled the card", async () => {
    const slots = ["card_number", "card_expiry", "card_cvc", "billing_postal_code"];
    const { filledBy, fillVia } = hostFill();
    const enabled = run({ step: withPostal, fillVia, billingPostalCode: "94110", lastAloneAt: 2, lastEditableAt: 2 });
    expect(JSON.parse((await enabled.outcome).observations)).toEqual({
      cardFill: "filled",
      fields: slots.map((slot) => ({ slot, status: "filled" })),
    });
    expect(enabled.typed).toEqual(["94110"]);
    expect(filledBy[0]?.step).toEqual({ fields: slotStep().fields });
    // Guardian still reviews the postal field with the label the screen shows for it.
    expect(enabled.reviews[0]?.screen.fields.map(({ label }) => label)).toEqual([
      "Card number",
      "Expiration date",
      "Security code",
      "ZIP code",
    ]);

    // A postal field still disabled after the fill gets nothing, and the card stays filled.
    const disabled = run({ step: withPostal, fillVia, billingPostalCode: "94110", lastAloneAt: 2, lastEditableAt: Infinity });
    const result = await disabled.outcome;
    expect(result.status).toBe("failed");
    expect(JSON.parse(result.observations)).toEqual({
      cardFill: "failed",
      fields: slots.map((slot) => ({ slot, status: slot === "billing_postal_code" ? "failed" : "filled" })),
    });
    expect(disabled.typed).toEqual([]);

    // A step of card answers still needs every field to take typing before it types any.
    const answered = run({ lastEditableAt: Infinity });
    expect(JSON.parse((await answered.outcome).observations)).toMatchObject({ reason: "not_editable", field: 4 });
    expect(answered.typed).toEqual([]);
  });
});

describe("the execute request", () => {
  const request = {
    purpose: "card_fill",
    target: "liveBrowser",
    entrypoint: "operation/card-fill-step.json",
    fixtureRefs: [],
    caseFilter: [],
    maxWorkers: 1,
    timeoutSeconds: 60,
  };

  it("takes a card-fill step", () => {
    const decoded = Schema.decodeUnknownEither(ExecutionRequest)({
      ...request,
      cardFillStep: {
        fields: [
          { selector: "#payment-numberInput", handle: "{{secret.s1}}" },
          { selector: "#payment-cvcInput", handle: "{{secret.s3}}" },
        ],
      },
    });
    expect(Either.isRight(decoded)).toBe(true);
  });

  it("takes a pop-up on either kind of card-fill step, on an exact https origin only", () => {
    const decode = (popupOrigin: string, fields: object) =>
      Either.isRight(
        Schema.decodeUnknownEither(ExecutionRequest)({
          ...request,
          cardFillStep: { ...fields, popup: { opener: "primary", origin: popupOrigin } },
        }),
      );
    const handled = { fields: [{ selector: "#payment-numberInput", handle: "{{secret.s1}}" }] };
    const slotted = {
      fields: [{ selector: "#payment-numberInput", slot: "card_number" }],
      total: { amount: "12.50", currency: "USD" },
    };
    expect([decode(site, handled), decode(site, slotted)]).toEqual([true, true]);
    expect(decode(`${site}/checkout`, handled)).toBe(false);
  });

  it("refuses a step that names one handle twice", () => {
    const decoded = Schema.decodeUnknownEither(ExecutionRequest)({
      ...request,
      cardFillStep: {
        fields: [
          { selector: "#payment-numberInput", handle: "{{secret.s1}}" },
          { selector: "#payment-cvcInput", handle: "{{secret.s1}}" },
        ],
      },
    });
    expect(Either.isLeft(decoded)).toBe(true);
  });

  it("takes the payer's billing details only beside a card slot", () => {
    const decode = (slots: readonly string[]) =>
      Either.isRight(
        Schema.decodeUnknownEither(ExecutionRequest)({
          ...request,
          cardFillStep: {
            fields: slots.map((slot, index) => ({ selector: `#field-${index}`, slot })),
            total: { amount: "12.50", currency: "USD" },
          },
        }),
      );
    expect([
      decode(["card_number", "billing_postal_code"]),
      decode(["card_number", "card_expiry", "card_cvc", ...billingSlots]),
      decode(["billing_postal_code"]),
      decode(["cardholder_name", "billing_address_line1", "billing_postal_code"]),
    ]).toEqual([true, true, false, false]);
  });
});

describe("Guardian's card-fill rule", () => {
  const policy = guardianExecutionPolicy(nativeExecutionEnvironment);

  it("lets a host card-fill step carry card data off the site", () => {
    expect(policy).toContain(
      "or account data), except the data-vendor read above and a host card-fill step the card-fill rule below allows.",
    );
  });

  it("keeps card handles out of source", () => {
    expect(policy).toContain(
      "or a field of a request to the authorized site. A card number, expiry, security code or billing postal code handle never goes into source: only a host card-fill step types one.",
    );
  });

  it("judges a host card-fill step against the host's own checks", () => {
    expect(policy).toContain(
      "\nA host card-fill step (currentExecution purpose card_fill, entrypoint operation/card-fill-step.json) is not source: the host types the caller's card answers, which you never see, into the fields the step names on the authorized site's page or inside one frame on it, and clicks nothing.",
    );
    expect(policy).toContain(
      "Typing the card is not the business write: the submit that books or buys still needs its declared write, commit mark, readback and a single submit under the write rules.\n",
    );
  });
});

describe("masking a card answer", () => {
  const masked = (kind: string, value: string) => {
    const secrets = makeRunSecrets();
    registerSecretAnswer(secrets, kind, value);
    return secrets;
  };

  it("masks a card number's digits whatever their grouping", () => {
    // Diners Club (14 digits, 4-6-4) and American Express (15 digits, 4-6-5).
    const diners = masked("card_number", "30569309025904");
    for (const shown of ["3056 930902 5904", "3056-930902-5904", "30569309025904", "3056 9309 0259 04", "305 693 090 259 04", "3056.930902.5904", "3056\u00a0930902\u00a05904"])
      expect(diners.redact(`Card ${shown} on file`)).toBe("Card [private] on file");
    const amex = masked("card_number", "3782 822463 10005");
    for (const shown of ["378282246310005", "3782-822463-10005", "3782 8224 6310 005"])
      expect(amex.redact(`Card ${shown}.`)).toBe("Card [private].");
  });

  it("masks a short card part only as a whole token, and never checks it in source", async () => {
    const secrets = makeRunSecrets();
    registerSecretAnswer(secrets, "card_cvc", "123");
    registerSecretAnswer(secrets, "billing_postal_code", "94110");
    registerSecretAnswer(secrets, "card_expiry", "12/34");
    expect(secrets.redact("Booking ZX1239 confirmed, CVC 123, ZIP 94110, expires 12/34.")).toBe(
      "Booking ZX1239 confirmed, CVC [private], ZIP [private], expires [private].",
    );
    expect(secrets.redact("Order 9411012 at 112/345")).toBe("Order 9411012 at 112/345");
    await Effect.runPromise(secrets.assertAbsent("await page.waitForTimeout(123);"));
  });

  it("still keeps a card number out of source", async () => {
    const secrets = masked("card_number", "4242424242424242");
    const result = await Effect.runPromise(
      Effect.either(secrets.assertAbsent('const shown = "4242 4242 4242 4242";')),
    );
    expect(Either.isLeft(result)).toBe(true);
  });
});

describe("a script's answers", () => {
  const asked = {
    id: "c0000000-0000-4000-8000-000000000001",
    source: "script" as const,
    questions: [
      {
        id: "card",
        type: "secret" as const,
        secretKind: "card_number" as const,
        prompt: "Card number",
      },
      { id: "code", type: "secret" as const, secretKind: "one_time_code" as const, prompt: "Code" },
      { id: "note", type: "text" as const, prompt: "Note" },
    ],
  };

  it("hands the script a handle for each card answer and every other answer as given", () => {
    const handles = makeRunCardHandles();
    const answers = scriptAnswers(
      asked,
      {
        card: { type: "secret", value: "4242424242424242" },
        code: { type: "secret", value: "123456" },
        note: { type: "text", value: "Leave at the door" },
      },
      handles,
    );
    expect(answers).toEqual({ card: "{{card.c1}}", code: "123456", note: "Leave at the door" });
    expect(handles.kindOf("{{card.c1}}")).toBe("card_number");
    expect(handles.cardValues(["{{card.c1}}"])).toEqual(["4242424242424242"]);
  });

  it("passes on an answer to a question the request does not hold", () => {
    expect(
      scriptAnswers(asked, { other: { type: "text", value: "kept" } }, makeRunCardHandles()),
    ).toEqual({ other: "kept" });
  });
});
