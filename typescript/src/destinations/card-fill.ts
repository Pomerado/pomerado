import { Effect } from "effect";
import type { AutofillPopup } from "./autofill-contracts.js";
import { fillAutofillStep } from "./autofill-fill.js";
import { unsupportedSelector } from "./autofill-locate-code.js";
import {
  type AutofillInspection,
  type AutofillPage,
  type AutofillRefusal,
  type AutofillStep,
  type AutofillStepReport,
  inspectAutofillStep,
} from "./autofill-step.js";
import type { CredentialKeyboard, CredentialTypingMode } from "./credential-keyboard.js";
import { billingOptionPick, typedBillingDetail } from "./billing-options.js";
import {
  type BillingSlot,
  type CardSlot,
  billingSlotOf,
  isBillingSlot,
  isCardSlot,
  onPaymentFrameOrigin,
  paymentFrameOrigins as listedOrigins,
} from "./payment-frames.js";
import type { InputRequest, ValidAnswers } from "../runtime/input-request.js";
import {
  type CardFillTotal,
  namesOnlyCardCode,
  type ScriptCardFillAnswer,
} from "../runtime/script-card-fill.js";

/**
 * A host card-fill step: the caller's card answers typed into a checkout's card fields the way a
 * sign-in step types a password. The minter names each field's selector and the card handle it
 * takes; the host checks every handle is a card answer's, finds each field in the frame that holds
 * it on the primary tab, or on the pop-up the step names, which a sign-in step's pop-up rules bind
 * every call and the typing to, refuses unless the page's top document is on the site or an exact
 * checkout origin the owner approved and each field is on one of those or in a frame on an exact
 * payment frame origin, has Guardian review the step and the screen with handles only, then inserts
 * each value natively into the field it bound. No value ever enters page code, Guardian's input,
 * the minter's context or the step's result, and the step clicks nothing: the submit that books or
 * buys comes after it under the write rules. A step that names each field's card slot instead,
 * with the checkout's total, is one a host fills from a payment method the caller named
 * (`fillVia`): core runs the same checks and review, then hands the host the checked fields and
 * reads no card value.
 */

/**
 * A card-fill step as the minter names it: each field's own selector and its card handle, or each
 * field's selector and card slot with the checkout's total, and the pop-up the checkout is in, if
 * the site opened one. A step that names only the security code's slot may name the card saved on
 * the site whose code it is, as the checkout shows it (`savedCard`).
 */
export interface CardFillFields {
  readonly popup?: AutofillPopup | undefined;
  readonly fields: readonly (
    | { readonly selector: string; readonly handle: string }
    | { readonly selector: string; readonly slot: CardSlot }
  )[];
  readonly total?: CardFillTotal | undefined;
  readonly savedCard?: SavedCardShown | undefined;
}

/**
 * A card saved on the site as its checkout shows it: its last four digits and, when the checkout
 * names it, its brand.
 */
export interface SavedCardShown {
  readonly brand?: string | undefined;
  readonly last4: string;
}

/**
 * What the host reviews of a card-fill step: handles or slots, the total, the screen's labels and
 * the saved card the step names, never a value. The host checks that saved card against the
 * payment method it fills and leaves it out of what a model reviews.
 */
export interface CardFillReview {
  readonly step: {
    readonly fields: readonly {
      readonly selector: string;
      readonly slot: CardSlot;
      readonly handle?: string;
    }[];
    readonly total?: CardFillTotal;
    readonly savedCard?: SavedCardShown;
  };
  /** The page the fields are on, origin and path only. */
  readonly page: string;
  readonly screen: AutofillInspection["screen"];
}

/**
 * What the step did, with no value in it. `refused` typed nothing. `filled` typed every field;
 * `failed` typed some and stopped; `uncertain` lost a typing call's answer, so a value may have
 * reached the page. `observations` is the minter's result.
 */
export type CardFillOutcome =
  | {
      readonly status: "refused";
      readonly observations: string;
      readonly report?: AutofillRefusal | undefined;
      /**
       * Why it stopped on what the host can't fill, not on the step: the payer's details hold no
       * text for a billing slot the step names (`payer_detail_missing`), before any page call; or,
       * with `unfillableCheck`, the card form requires fields neither the step nor the payer's
       * details fill (`fields_unfillable`), before its review.
       */
      readonly stop?: CardFillStop | undefined;
    }
  | {
      readonly status: "filled" | "failed" | "uncertain";
      readonly observations: string;
      readonly report: AutofillStepReport;
      /** Whether a value reached the page. */
      readonly typed: boolean;
    };

/**
 * Why a card fill stopped, typing nothing, on what the host can't fill rather than on the step: a
 * billing detail the payer's details have none of (`payer_detail_missing`, its slot), or required
 * fields of the card form neither the step nor the payer's details fill (`fields_unfillable`, the
 * words that label each, never a value).
 */
export type CardFillStop =
  | { readonly reason: "payer_detail_missing"; readonly slot: BillingSlot }
  | { readonly reason: "fields_unfillable"; readonly fields: readonly string[] };

/** The handles' side the step reads: each handle's card part, and the values only to type them. */
export interface CardFillHandles {
  readonly kindOf: (handle: string) => CardSlot | undefined;
  readonly cardValues?: (handles: readonly string[]) => readonly string[] | undefined;
}

const refusedWith = (message: string, report?: AutofillRefusal): CardFillOutcome => ({
  status: "refused",
  observations: JSON.stringify({ cardFill: "refused", message }),
  ...(report === undefined ? {} : { report }),
});

const notCardAnswer = (handle: string) =>
  refusedWith(
    `The host typed nothing: ${handle} is not a card answer. Only card number, expiry, security code and billing postal code answers go into a card-fill step.`,
  );

/** The one origin a refusal's evidence names, or undefined when it names none. */
const contextText = (refusal: AutofillRefusal, key: string) => {
  const value = refusal.failureDetail?.context?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
};

/**
 * The minter's result for an inspection the host refused: why, in words, when the field sat or
 * submitted off the site and the payment frame origins, or the page's top document left the site;
 * otherwise the refusal's reason and field, and for a page that didn't answer, which call went
 * unanswered (the inspection or a field's own call), that field's slot and the kind of frame it
 * sits in (`frameCategory`), never its origin.
 */
const inspectionRefused = (
  refusal: AutofillRefusal,
  origins: readonly string[],
  checkoutOrigins: readonly string[] = [],
) => {
  const check = contextText(refusal, "check");
  // A pop-up's page is its own top document, judged by its origin before any page call.
  if (
    check === "top_document" ||
    (check === "destination" && contextText(refusal, "part") === "popup")
  )
    return refusedWith(
      `The host typed nothing: the page's top document is not on this site${checkoutOrigins.length === 0 ? "" : ` or its approved checkout origins (${checkoutOrigins.join(", ")})`}. Card answers go only into this site's own page or a payment frame on it, never a provider's page or a pop-up or tab off this site.`,
      refusal,
    );
  const field = typeof refusal.target === "number" ? refusal.target + 1 : undefined;
  if (refusal.reason === "selector_unsupported" && field !== undefined)
    return refusedWith(
      `The host typed nothing: field ${field}'s selector is not a CSS selector that matches exactly one editable input or select across the page's frames. Give each card field's own CSS selector.`,
      refusal,
    );
  const allowed = origins.join(", ");
  const inFrame = (origin: string | undefined) =>
    refusedWith(
      `The host typed nothing: field ${field} is in a frame ${origin === undefined || origin === "other" ? "off this site" : `on ${origin}`}. Card answers go only into this site's own page or a payment frame on ${allowed}.`,
      refusal,
    );
  if (check === "destination" && field !== undefined) {
    const part = contextText(refusal, "part");
    const actions = contextText(refusal, "actionOrigins");
    if (part === "ancestor_frame") return inFrame(contextText(refusal, "ancestorOrigin"));
    if (part === "form_method")
      return refusedWith(
        `The host typed nothing: field ${field}'s form sends by GET, which puts what it holds in the page's address. Card answers go only into a form that posts them or a payment frame on ${allowed}.`,
        refusal,
      );
    if (part === "form_action" && actions !== undefined)
      return refusedWith(
        `The host typed nothing: field ${field}'s form sends to ${actions
          .split(" ")
          .map((action) => (action === "other" ? "an origin off this site" : action))
          .join(", ")}. Card answers go only into this site's own page or a payment frame on ${allowed}.`,
        refusal,
      );
    // Once the host typed into the page, an origin it may not name is "other" (`namedOrigin`);
    // a field whose frame the refusal does not name is in a frame off this site.
    return inFrame(contextText(refusal, part === "frame" ? "frameOrigin" : "documentOrigin"));
  }
  // A field whose frame, a frame above it or its document moved between the host's check and its
  // typing: off this site, unless the refusal names the frame it moved to. Any other change, such
  // as where its form sends, keeps its reason and field.
  if (
    check === "change" &&
    field !== undefined &&
    /\.(?:ownerUrl|ancestors|documentOrigin)\b/u.test(contextText(refusal, "changed") ?? "")
  )
    return inFrame(contextText(refusal, "frameOrigin"));
  // The page the host searched, by origin, and how many frames it searched there.
  const pageOrigin = contextText(refusal, "pageOrigin");
  const framesSearched = refusal.failureDetail?.context?.["framesSearched"];
  const unanswered = Object.fromEntries(
    ["call", "slot", "frame"].flatMap((key) => {
      const named = contextText(refusal, key);
      return refusal.reason === "page_unavailable" && named !== undefined ? [[key, named]] : [];
    }),
  );
  return {
    status: "refused" as const,
    observations: JSON.stringify({
      cardFill: "refused",
      reason: refusal.reason,
      ...(field === undefined ? {} : { field }),
      ...unanswered,
      ...(pageOrigin === undefined ? {} : { pageOrigin }),
      ...(typeof framesSearched === "number" ? { framesSearched } : {}),
    }),
    report: refusal,
  };
};

/**
 * The billing select the fill could not set, by its slot, and why (`chooseOption`): no value,
 * only the reason's own word.
 */
const unsetOption = (report: AutofillStepReport) => {
  const context = report.failureDetail?.context;
  const slot = context?.["slot"];
  const reason = context?.["reason"];
  return context?.["call"] === "option" && typeof slot === "string" && typeof reason === "string"
    ? { option: { slot, reason } }
    : {};
};

/** The minter's result for a fill: each field's part and status, never a value or an address. */
const filled = (report: AutofillStepReport, origins: readonly string[]): CardFillOutcome => {
  if (report.outcome === "refused") return inspectionRefused(report, origins);
  const typed = report.typed === true;
  if (report.outcome === "uncertain")
    return {
      status: "uncertain",
      observations: JSON.stringify({ cardFill: "uncertain", reason: report.reason }),
      report,
      typed,
    };
  const status = report.fields.every((field) => field.status === "filled") ? "filled" : "failed";
  return {
    status,
    observations: JSON.stringify({
      cardFill: status,
      fields: report.fields.map((field) => ({ slot: field.slot, status: field.status })),
      ...(status === "failed" ? unsetOption(report) : {}),
      ...(report.submit === "page" ? { pageMoved: true } : {}),
    }),
    report,
    typed,
  };
};

/**
 * Runs one card-fill step on the primary tab, or on the pop-up it names: refuses before any page
 * call a handle that is not a card answer's and a selector that crosses frames, then inspects, has
 * Guardian review the step (`review`, which fails to stop it), runs `beforeTyping` and types each
 * value, or for a step that names slots has the host fill them (`fillVia`). A refusal after
 * inspection typed nothing. `judgedBeforeTyping` is the origins the host's inspections judged
 * before it first typed into this page, when it did, which a refusal may name besides the site's.
 */
export const runCardFill = <E>(input: {
  readonly step: CardFillFields;
  readonly handles: CardFillHandles;
  readonly page: AutofillPage;
  readonly keyboard: CredentialKeyboard;
  readonly typing?: CredentialTypingMode;
  readonly siteOrigin: string;
  readonly paymentFrameOrigins?: readonly string[];
  /** The exact https origins of the site's own checkout the owner approved; none when unset. */
  readonly checkoutOrigins?: readonly string[] | undefined;
  readonly judgedBeforeTyping?: readonly string[] | undefined;
  readonly review: (source: CardFillReview) => Effect.Effect<void, E>;
  /**
   * Runs once Guardian allowed the step, before the first value is typed, with the step and the
   * fields as the host found them: a host notes them as typed into, or ends a recording.
   */
  readonly beforeTyping: (typing: {
    readonly step: AutofillStep<CardSlot>;
    readonly inspection: AutofillInspection;
  }) => Effect.Effect<void, E>;
  /**
   * A host's own fill of a step that names slots, from a payment method the caller named: called
   * once the step passed the checks, the review and `beforeTyping`, with the fields as the host
   * found them and the checkout's total. The page may change after the inspection, so the host
   * checks the fields and their destination again just before it fills. On a step that names a
   * pop-up, the host binds the fill to the pop-up the inspection found (`inspection.popupTargetId`),
   * never the primary tab. It returns what it filled, with no value in it. Absent, such a step is
   * refused.
   */
  readonly fillVia?: (checked: {
    readonly step: AutofillStep<CardSlot>;
    readonly inspection: AutofillInspection;
    readonly total: CardFillTotal | undefined;
  }) => Effect.Effect<AutofillStepReport, E>;
  /**
   * The payer's billing details, by billing slot, for a step that names slots with billing fields
   * (`BillingSlot`), which `fillVia` never gets: once the host filled every card field, core finds
   * those fields again under the same checks and types each detail into its field as it types a
   * card answer, the country first, then the rest found again, since a form may change its
   * regions and address fields by country. A country, region or postal code field that is a
   * native select, or a country or region field that is a custom dropdown listing its options
   * when opened, gets the one option that names the detail instead (`billingOptionPick`), which
   * core matches itself against the options the page lists, so the detail never enters a page
   * call. Only a native select's option is read again once every field went in. The region may be
   * held as its ISO 3166-2 code (AU-WA), which a field that takes typing gets as its part after
   * the country's (WA). A step that names one this holds no text for is refused before any page
   * call.
   */
  readonly billing?: { readonly [Slot in BillingSlot]?: string | undefined } | undefined;
  /** The payer's billing postal code, read when `billing` holds none. */
  readonly billingPostalCode?: string | undefined;
  /**
   * Refuse a card form the step can't fill whole: once the step passed its checks, and before its
   * review, core reads once every control its card number field's form (else, its first field's)
   * requires that the step names none of, one that shows, takes input and holds nothing
   * (`inspectAutofillStep`'s `requiredLeftOf`). A field in no form is read in its whole frame when
   * that is a frame of its own, as a payment frame is. There, the processor's own email and phone
   * boxes are its save-my-info offer, such as Stripe Link's, which core leaves empty and never
   * counts. With `fillVia`, core fills each other one whose autocomplete names a billing detail
   * `billing` holds (`billingSlotOf`), once per slot, as if the step named it, and refuses the step
   * as `fields_unfillable` for any left, naming each by the words that label it. For a host whose
   * builds can end on it; unset, no such check.
   */
  readonly unfillableCheck?: boolean | undefined;
}): Effect.Effect<CardFillOutcome, E> =>
  Effect.gen(function* () {
    const origins = input.paymentFrameOrigins ?? listedOrigins;
    const slotted = input.step.fields.some((field) => "slot" in field);
    const fillVia = slotted ? input.fillVia : undefined;
    if (slotted && fillVia === undefined)
      return refusedWith("This host doesn't fill payment methods.");
    if (input.step.savedCard !== undefined && !namesOnlyCardCode(input.step.fields))
      return refusedWith(
        "The host typed nothing: a step names a saved card (savedCard) only with the security code's field (card_cvc) alone.",
      );
    const detail = (slot: BillingSlot) =>
      input.billing?.[slot] ??
      (slot === "billing_postal_code" ? input.billingPostalCode : undefined);
    const billed = <F extends { readonly selector: string; readonly slot?: CardSlot }>(
      field: F,
    ): field is F & { readonly slot: BillingSlot } => isBillingSlot(field.slot);
    const billingFields = input.step.fields.filter(billed);
    // The billing details go in only once the host filled a card, so a step names a part of one.
    if (slotted && billingFields.length === input.step.fields.length)
      return refusedWith("The host typed nothing: name a card slot besides the billing details.");
    // Never a blank: a field the payer's details leave empty stops the step, naming the field.
    const missing = billingFields.find(({ slot }) => (detail(slot)?.trim() ?? "") === "");
    if (missing !== undefined) {
      const stop = { reason: "payer_detail_missing", slot: missing.slot } as const;
      const message = `The host typed nothing: it has no ${missing.slot.replaceAll("_", " ")} to fill.`;
      return {
        status: "refused",
        observations: JSON.stringify({ cardFill: "refused", ...stop, message }),
        stop,
      };
    }
    // Typed after the host's fill, it would replace what the host typed into that field.
    const shared = (selector: string) =>
      input.step.fields.filter((field) => field.selector === selector).length > 1;
    const sharing = billingFields.find(({ selector }) => shared(selector));
    if (sharing !== undefined)
      return refusedWith(
        `The host typed nothing: the ${sharing.slot.replaceAll("_", " ")} field's selector names another field too.`,
      );
    const fields: { selector: string; slot: CardSlot; handle?: string }[] = [];
    for (const field of input.step.fields) {
      if ("slot" in field) {
        fields.push({ selector: field.selector, slot: field.slot });
        continue;
      }
      const slot = input.handles.kindOf(field.handle);
      if (slot === undefined) return notCardAnswer(field.handle);
      fields.push({ selector: field.selector, slot, handle: field.handle });
    }
    const popup = input.step.popup;
    const asked: AutofillStep<CardSlot> = {
      ...(popup === undefined ? {} : { popup }),
      fields: fields.map(({ selector, slot }) => ({ selector, slot })),
    };
    const crossing = unsupportedSelector(asked);
    if (typeof crossing === "number")
      return refusedWith(
        `The host typed nothing: field ${crossing + 1}'s selector reaches into another frame. Give each field's own selector; the host finds the frame that holds it.`,
      );
    const values =
      fillVia === undefined
        ? input.handles.cardValues?.(fields.flatMap((field) => field.handle ?? []))
        : [];
    if (values === undefined) return notCardAnswer(fields[0]?.handle ?? "");
    const checks = {
      page: input.page,
      siteOrigin: input.siteOrigin,
      authenticationOrigins: [],
      paymentFrameOrigins: origins,
      checkoutOrigins: input.checkoutOrigins,
      judgedBeforeTyping: input.judgedBeforeTyping,
      // A card form may switch its postal field on only once it holds the host's card, and core
      // checks that field again before it types the code.
      postalCodeAfterCard: fillVia !== undefined,
      hostCardFill: fillVia !== undefined,
    };
    const anchor = Math.max(0, fields.findIndex(({ slot }) => slot === "card_number"));
    const formRead = yield* inspectAutofillStep({
      ...checks,
      step: asked,
      ...(input.unfillableCheck === true ? { requiredLeftOf: anchor } : {}),
    });
    if ("outcome" in formRead) return inspectionRefused(formRead, origins, input.checkoutOrigins);
    // A payment processor's own email and phone boxes in its frame are its save-my-info offer, such
    // as Stripe Link's: left empty and never counted. Core fills each other box the payer's details
    // cover, once per slot the step names none of, from a host's fill of a payment method.
    const offer = onPaymentFrameOrigin(formRead.targets.fields[anchor]?.ownerUrl ?? "", origins);
    const boxes = (formRead.requiredLeft ?? []).flatMap((box) => {
      const slot = billingSlotOf(box);
      const offered = offer && (slot === "billing_email" || slot === "billing_phone");
      return offered ? [] : [{ ...box, slot }];
    });
    const added = boxes.flatMap((box, index) =>
      fillVia !== undefined &&
      box.slot !== undefined &&
      box.selector !== null &&
      (detail(box.slot)?.trim() ?? "") !== "" &&
      !fields.some(({ slot }) => slot === box.slot) &&
      boxes.findIndex(({ slot }) => slot === box.slot) === index
        ? [{ selector: box.selector, slot: box.slot }]
        : [],
    );
    const isAdded = (box: (typeof boxes)[number]) =>
      added.some(({ selector, slot }) => selector === box.selector && slot === box.slot);
    const unfillable = (left: readonly string[]): CardFillOutcome => {
      const stop = { reason: "fields_unfillable", fields: left } as const;
      const message = `The host can't fill this checkout's required fields: ${left.join(", ")}. No card was typed. Name in the step any a card or billing slot covers, and fill any your tool's own input covers before fillCard; otherwise prefer ending with report_blocked host_refused, naming those fields, over asking the caller for them.`;
      return {
        status: "refused",
        observations: JSON.stringify({ cardFill: "refused", ...stop, message }),
        stop,
      };
    };
    const left = boxes.filter((box) => !isAdded(box)).map(({ words }) => words);
    if (left.length > 0) return unfillable(left);
    // The boxes core fills join the step, found again under the same checks before its review:
    // one refused there is a box core can't fill.
    const step = added.length === 0 ? asked : { ...asked, fields: [...asked.fields, ...added] };
    const inspected =
      added.length === 0 ? formRead : yield* inspectAutofillStep({ ...checks, step });
    if ("outcome" in inspected) {
      const at = typeof inspected.target === "number" ? inspected.target : -1;
      const refusedBox = added[at - asked.fields.length];
      return refusedBox === undefined
        ? inspectionRefused(inspected, origins, input.checkoutOrigins)
        : unfillable(
            boxes
              .filter(({ selector }) => selector === refusedBox.selector)
              .map(({ words }) => words),
          );
    }
    fields.push(...added);
    const { total, savedCard } = input.step;
    yield* input.review({
      step: {
        fields,
        ...(total === undefined ? {} : { total }),
        ...(savedCard === undefined ? {} : { savedCard }),
      },
      page: inspected.page,
      screen: inspected.screen,
    });
    yield* input.beforeTyping({ step, inspection: inspected });
    const report =
      fillVia === undefined
        ? yield* fillAutofillStep({
            step,
            values,
            // A caller's billing postal code goes into a select too, as the option it names.
            picks: fields.map(({ slot }, index) =>
              slot === "billing_postal_code"
                ? billingOptionPick(slot, (named) => (named === slot ? values[index] : undefined))
                : undefined,
            ),
            inspection: inspected,
            page: input.page,
            keyboard: input.keyboard,
            ...(input.typing === undefined ? {} : { typing: input.typing }),
            // The step clicks nothing, so the host waits for no page to send what it typed.
            settleMs: 0,
          })
        : yield* fillVia({
            step: { ...step, fields: step.fields.filter((field) => !billed(field)) },
            inspection: inspected,
            total,
          });
    const toType = step.fields.filter(billed);
    // Only a host's fill leaves the billing fields to core: a caller's answer was typed above.
    if (
      fillVia === undefined ||
      toType.length === 0 ||
      report.outcome !== "filled" ||
      report.fields.some((field) => field.status !== "filled")
    )
      return filled(report, origins);
    // The country goes in first, and the rest are found again after it, since a form may change
    // its regions and its address fields by country.
    const country = ({ slot }: { readonly slot: BillingSlot }) =>
      slot === "billing_country" || slot === "billing_country_name";
    const phases = [toType.filter(country), toType.filter((field) => !country(field))];
    // A region abroad is chosen only once the step set the country, so the list is the payer's
    // country's own and not another's region of the same name.
    const countrySet = toType.some(country);
    const pickFor = (slot: BillingSlot) => billingOptionPick(slot, detail, countrySet);
    let reported = { ...report, fields: [...report.fields] };
    // The page now holds a card, so the fields are found and checked again before the details go in.
    const inspect = (fields: typeof toType) =>
      inspectAutofillStep({
        step: { ...step, fields },
        page: input.page,
        siteOrigin: input.siteOrigin,
        authenticationOrigins: [],
        paymentFrameOrigins: origins,
        checkoutOrigins: input.checkoutOrigins,
        judgedBeforeTyping: input.judgedBeforeTyping ?? origins,
      });
    // The selects the host chose an option in, which a later field's handler may change.
    const chosen: (typeof toType)[number][] = [];
    for (const [place, phase] of phases.entries()) {
      if (phase.length === 0) continue;
      const billingStep = { ...step, fields: phase };
      const found = yield* inspect(phase);
      const typed =
        "outcome" in found
          ? found
          : yield* fillAutofillStep({
              step: billingStep,
              values: phase.map(({ slot }) => typedBillingDetail(slot, detail) ?? ""),
              picks: phase.map(({ slot }) => pickFor(slot)),
              inspection: found,
              page: input.page,
              keyboard: input.keyboard,
              ...(input.typing === undefined ? {} : { typing: input.typing }),
              settleMs: 0,
            });
      if (!("outcome" in found))
        chosen.push(
          ...phase.filter(
            ({ slot }, index) =>
              found.targets.fields[index]?.control === "select" &&
              pickFor(slot) !== undefined,
          ),
        );
      reported = {
        ...reported,
        fields: [
          ...reported.fields,
          ...(typed.outcome === "filled"
            ? typed.fields
            : phase.map(({ slot }) => ({ slot, status: "failed" as const }))),
        ],
        ...(typed.failureDetail === undefined ? {} : { failureDetail: typed.failureDetail }),
      };
      if (typed.outcome === "filled" && typed.fields.every((field) => field.status === "filled"))
        continue;
      // A later phase is never typed after one that stopped.
      const later = phases.slice(place + 1).flat();
      return filled(
        {
          ...reported,
          fields: [
            ...reported.fields,
            ...later.map(({ slot }) => ({ slot, status: "not_attempted" as const })),
          ],
        },
        origins,
      );
    }
    if (chosen.length === 0) return filled(reported, origins);
    // Each chosen option is read back once all went in: a later field, such as a postal code that
    // looks up its state, may have changed it, and the field then fails as `reverted`.
    const found = yield* inspect(chosen);
    const checked =
      "outcome" in found
        ? found
        : yield* fillAutofillStep({
            step: { ...step, fields: chosen },
            values: chosen.map(() => ""),
            picks: chosen.map(({ slot }) => pickFor(slot)),
            recheck: true,
            inspection: found,
            page: input.page,
            keyboard: input.keyboard,
            settleMs: 0,
          });
    const held = new Set(
      checked.outcome === "filled"
        ? checked.fields.flatMap(({ slot, status }) => (status === "filled" ? [slot] : []))
        : [],
    );
    return filled(
      {
        ...reported,
        fields: reported.fields.map((field) =>
          chosen.some(({ slot }) => slot === field.slot) && !held.has(field.slot)
            ? { ...field, status: "failed" as const }
            : field,
        ),
        ...(checked.failureDetail === undefined ? {} : { failureDetail: checked.failureDetail }),
      },
      origins,
    );
  });

/**
 * A run's card answers, which the host holds for that run alone: `ask` hands the script a handle in
 * place of each card answer, and the script's `fillCard` names the handles. Nothing keeps them
 * past the run. It also keeps the card the run's latest answered purchase confirm named: after one
 * that named a card saved on the site, the caller approved no card the host fills, and after one
 * that named it with its security code from the card the host fills, only that code. And once the
 * host typed a card, not only its code, a confirm that names a card saved on the site would
 * misstate the card.
 */
export const makeRunCardHandles = () => {
  const answers = new Map<string, { readonly value: string; readonly kind: CardSlot }>();
  let confirmedCard: NonNullable<InputRequest["order"]>["card"];
  let typedCard = false;
  return {
    /** Notes the card an answered request's order names; a request with no order changes none. */
    answered: (asked: InputRequest) => {
      if (asked.order !== undefined) confirmedCard = asked.order.card;
    },
    /** Whether the latest answered purchase confirm named a card saved on the site. */
    siteCardConfirmed: () => confirmedCard === "site_saved",
    /**
     * Whether the latest answered purchase confirm named a card saved on the site with its
     * security code from the card the host fills, so the host types only that code.
     */
    siteCardCodeConfirmed: () => confirmedCard === "site_saved_code",
    /** Notes a card fill that typed a card into the page, not only its security code. */
    typed: () => {
      typedCard = true;
    },
    /** Whether a request's order names a card saved on the site though the host typed a card. */
    misnamesTypedCard: (asked: InputRequest) =>
      typedCard && (asked.order?.card === "site_saved" || asked.order?.card === "site_saved_code"),
    /** A new handle for one card answer. */
    issue: (value: string, kind: CardSlot) => {
      const handle = `{{card.c${answers.size + 1}}}`;
      answers.set(handle, { value, kind });
      return handle;
    },
    kindOf: (handle: string) => answers.get(handle)?.kind,
    cardValues: (handles: readonly string[]) => {
      const values = handles.flatMap((handle) => {
        const answer = answers.get(handle);
        return answer === undefined ? [] : [answer.value];
      });
      return values.length === handles.length ? values : undefined;
    },
  } satisfies CardFillHandles & {
    readonly issue: (value: string, kind: CardSlot) => string;
    readonly answered: (asked: InputRequest) => void;
    readonly siteCardConfirmed: () => boolean;
    readonly siteCardCodeConfirmed: () => boolean;
    readonly typed: () => void;
    readonly misnamesTypedCard: (asked: InputRequest) => boolean;
  };
};
export type RunCardHandles = ReturnType<typeof makeRunCardHandles>;

/**
 * A script's answers as the script receives them: each card answer replaced by a handle the run's
 * `fillCard` names, so a card never enters the script.
 */
export const scriptAnswers = (
  asked: InputRequest,
  answers: ValidAnswers,
  handles: RunCardHandles,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    Object.entries(answers).map(([id, answer]) => {
      const question = asked.questions.find((candidate) => candidate.id === id);
      return [
        id,
        question?.type === "secret" &&
        isCardSlot(question.secretKind) &&
        typeof answer.value === "string"
          ? handles.issue(answer.value, question.secretKind)
          : answer.value,
      ];
    }),
  );

/** A result's own words: a refusal's message, else the result as the minter reads it. */
const messageOf = (observations: string) => {
  try {
    const parsed: unknown = JSON.parse(observations);
    const message =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "message") : undefined;
    return typeof message === "string" ? message : observations;
    // error-reporting-allow: parse-predicate a result that is not JSON is its own message
  } catch {
    return observations;
  }
};

/** What a script's `fillCard` gets back for a card fill: no value, no address. */
export const scriptCardFillAnswer = (outcome: CardFillOutcome): ScriptCardFillAnswer => {
  if (outcome.status === "filled" && "fields" in outcome.report)
    return {
      outcome: "filled",
      fields: outcome.report.fields.map(({ slot, status }) => ({ slot, status })),
    };
  return {
    outcome: outcome.status === "filled" ? "failed" : outcome.status,
    typed: outcome.status !== "refused" && outcome.typed,
    message: messageOf(outcome.observations).slice(0, 2_000),
  };
};
