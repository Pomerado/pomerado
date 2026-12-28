import { Schema } from "effect";
import { AutofillPopup } from "../destinations/autofill-contracts.js";
import { cardSlots, isBillingSlot } from "../destinations/payment-frames.js";

/**
 * A published script's card fill (`fillCard`): the script names each card field's selector and
 * the card answer `ask` returned for it, which is a handle, never the card itself. The host types
 * the caller's card into those fields under the card-fill step's checks and returns only what it
 * did, with no value in it. A host that fills a payment method the caller named instead takes
 * each field's card slot and the total the checkout shows.
 */

/** A run's card handle as `ask` returns it for a card question. */
export const runCardHandlePattern = /^\{\{card\.c[1-9]\d{0,3}\}\}$/u;

const Selector = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(1_000));

/** The checkout's total as the page shows it: a decimal amount and an ISO 4217 currency code. */
const CardFillTotal = Schema.Struct({
  amount: Schema.String.pipe(Schema.pattern(/^\d+(?:\.\d{1,3})?$/u)),
  currency: Schema.String.pipe(Schema.pattern(/^[A-Z]{3}$/u)),
});
export type CardFillTotal = typeof CardFillTotal.Type;

/**
 * The card saved on the caller's account on the site as its checkout shows it: its last four digits
 * and, when the checkout names it, its brand, with no digit in it. A host that fills a payment
 * method checks them against that payment method before it types only its security code into that
 * card's field.
 */
const SavedCard = Schema.Struct({
  brand: Schema.optional(
    Schema.String.pipe(
      Schema.pattern(/^\D{1,40}$/u),
      // Any script's digit too, kept out of the pattern a model's tool schema carries.
      Schema.filter((brand) => !/\p{Nd}/u.test(brand)),
    ),
  ),
  last4: Schema.String.pipe(Schema.pattern(/^\d{4}$/u)),
});

/** Whether a step's fields are only the security code's, by slot. */
export const namesOnlyCardCode = (fields: readonly object[]) =>
  fields.length === 1 && fields.every((field) => "slot" in field && field.slot === "card_cvc");

/** One to `most` card fields, each its own selector, none naming the same card part twice. */
const cardFields = <A, I>(
  field: Schema.Schema<A, I>,
  part: (field: A) => string,
  message: string,
  most: number,
) =>
  Schema.Array(field).pipe(
    Schema.minItems(1),
    Schema.maxItems(most),
    Schema.filter((fields) => new Set(fields.map(part)).size === fields.length, {
      message: () => message,
    }),
  );

/**
 * A card-fill step's fields: one to five, each the handle of a card answer (`handleField`), each
 * handle once; or each the card slot a host fills from a payment method, each slot once, with the
 * checkout's total. Slots name at least one part of the card besides the payer's billing details,
 * and a checkout that splits the expiry into a month and a year field names both, and no whole
 * expiry. A step that names only the security code's slot may name the card saved on the site
 * whose code it is (`savedCard`), as the checkout shows it. On a checkout the site opened in a
 * pop-up, either names that pop-up as a sign-in step does.
 */
export const cardFillFields = <Handled extends { readonly handle: string }, I>(
  handleField: Schema.Schema<Handled, I>,
) =>
  Schema.Union(
    Schema.Struct({
      popup: Schema.optional(AutofillPopup),
      fields: cardFields(handleField, (field) => field.handle, "name each card handle once", 5),
    }),
    Schema.Struct({
      popup: Schema.optional(AutofillPopup),
      fields: cardFields(
        Schema.Struct({ selector: Selector, slot: Schema.Literal(...cardSlots) }),
        (field) => field.slot,
        "name each card slot once",
        cardSlots.length,
      ),
      total: CardFillTotal,
      savedCard: Schema.optional(SavedCard),
    }).pipe(
      Schema.filter((step) => step.fields.some((field) => !isBillingSlot(field.slot)), {
        message: () => "name a card slot besides the billing details",
      }),
      Schema.filter((step) => step.savedCard === undefined || namesOnlyCardCode(step.fields), {
        message: () => "name a saved card only with the security code's field alone",
      }),
      Schema.filter(
        (step) => {
          const named = (slot: string) => step.fields.some((field) => field.slot === slot);
          return named("card_expiry_month")
            ? named("card_expiry_year") && !named("card_expiry")
            : !named("card_expiry_year");
        },
        { message: () => "name the expiry's month and year fields together, and no whole expiry" },
      ),
    ),
  );

/**
 * What a script sends: one to five card fields with a card handle each, or one field per card slot,
 * at least one a part of the card besides the payer's billing details, with the total, and with
 * only the security code's slot the saved card whose code it is.
 */
export const ScriptCardFillRequest = cardFillFields(
  Schema.Struct({ selector: Selector, handle: Schema.String.pipe(Schema.pattern(runCardHandlePattern)) }),
);
export type ScriptCardFillRequest = typeof ScriptCardFillRequest.Type;

/**
 * A script's card approval ahead of its fill (`approveCard`): the total the payment's cardholder
 * approves now, which a later `fillCard` with the same total fills from.
 */
export const ScriptCardApprovalRequest = Schema.Struct({ total: CardFillTotal });
export type ScriptCardApprovalRequest = typeof ScriptCardApprovalRequest.Type;

/**
 * The host's answer to a card approval: `approved` once the cardholder approved that total,
 * `not_needed` when it approves nothing ahead, such as a card it can approve only at the fill, so
 * its fill gets any approval the card needs instead (the script's `asksAtFill`), or `refused` when
 * it stopped with nothing charged. `message` is why, with no value in it.
 */
export const ScriptCardApprovalAnswer = Schema.Union(
  Schema.Struct({ outcome: Schema.Literal("approved", "not_needed") }),
  Schema.Struct({
    outcome: Schema.Literal("refused"),
    message: Schema.String.pipe(Schema.maxLength(2_000)),
  }),
);
export type ScriptCardApprovalAnswer = typeof ScriptCardApprovalAnswer.Type;

/** Each field's card part and how its typing went, as the host reports it. */
const FieldReport = Schema.Struct({
  slot: Schema.String.pipe(Schema.maxLength(32)),
  status: Schema.String.pipe(Schema.maxLength(64)),
});

/**
 * The host's answer: `filled` typed every field. `refused` typed nothing; `failed` and `uncertain`
 * may have typed some, as `typed` says. `message` is why, with no value in it.
 */
export const ScriptCardFillAnswer = Schema.Union(
  Schema.Struct({
    outcome: Schema.Literal("filled"),
    fields: Schema.Array(FieldReport).pipe(Schema.maxItems(cardSlots.length)),
  }),
  Schema.Struct({
    outcome: Schema.Literal("refused", "failed", "uncertain"),
    typed: Schema.Boolean,
    message: Schema.String.pipe(Schema.maxLength(2_000)),
  }),
);
export type ScriptCardFillAnswer = typeof ScriptCardFillAnswer.Type;
