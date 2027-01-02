import { randomUUID } from "node:crypto";
import { Effect, Either, Schema } from "effect";
import { failureDetail } from "../runtime/failure-detail.js";
import { sameSite } from "../runtime/same-site.js";
import { type AutofillFillCall, autofillPageCode, autofillStepCode } from "./autofill-page-code.js";
import {
  elementReadMs,
  frameCrossing,
  locateCode,
  unsupportedSelector,
} from "./autofill-locate-code.js";
import { firedRefusal, guardedSubmit, GuardRefusal } from "./autofill-submission-guard.js";
import {
  configuredOrigins,
  FoundAt,
  foundEvidence,
  foundFor,
  FoundIn,
  frameCategory,
  judgedOrigins,
  locatedRefusal,
  lostTypingPhase,
  namedAfterTyping,
  refused,
  targetEvidence,
  urlOrigin,
  withCheck,
  withEvidence,
} from "./autofill-refusal.js";
import {
  type AutofillFieldStatus,
  type AutofillInspection,
  type AutofillPage,
  type AutofillRefusal,
  type AutofillStep,
  type FillSlot,
  type AutofillStepReport,
  coveringElement,
  ReadCoveringElement,
  hostSubmits,
  LocatedError,
  notingHostTrust,
  Targets,
  typesNothing,
  untrustedTarget,
} from "./autofill-step.js";
import {
  type CredentialKeyboard,
  type CredentialTypingMode,
  type InsertionRefusal,
} from "./credential-keyboard.js";
import { choicePicks, DateOfBirthFormat, IdentifierKinds, phoneSlots } from "./autofill-contracts.js";
import {
  dropdownBillingSlots,
  type OptionPick,
  type OptionRefusal,
  pickOption,
} from "./billing-options.js";
import { PageControls } from "./page-controls.js";
import { isCardSlot } from "./payment-frames.js";
import { PageNavigation, reportedNavigation } from "./sign-in-redirect.js";

const isDateOfBirthFormat = Schema.is(DateOfBirthFormat);
const isIdentifierKind = Schema.is(IdentifierKinds);

/**
 * A box a sign-in's fill typed an identifier into: its slot, the value it typed, and the mark its
 * focus call left on that very node, in the host's isolated world, which page code never sees.
 */
export interface TypedBox {
  readonly slot: FillSlot;
  readonly value: string;
  readonly mark: string;
}

/**
 * A native select's or custom dropdown's options as an `option` call lists them, the place of the
 * one chosen and their digest.
 */
const ListedOptions = Schema.NullOr(
  Schema.Struct({
    options: Schema.Array(
      Schema.Struct({ value: Schema.String, label: Schema.String, disabled: Schema.Boolean }),
    ),
    selected: Schema.Number,
    digest: Schema.String,
  }),
);

/** One fill call's answer: a control that moved, an empty field the host typed, or its own. */
const FillAnswer = Schema.Union(
  Schema.Struct({ topDocumentRefused: Schema.Literal(true), url: Schema.String }),
  LocatedError,
  /**
   * A typed field holds nothing, or, before a submit, a code box (`field`) does not hold exactly
   * one character.
   */
  Schema.Struct({
    checked: Schema.Literal(false),
    field: Schema.optional(Schema.Number),
    url: Schema.String,
  }),
  Schema.Struct({
    focused: Schema.Boolean,
    /**
     * Why the field did not take the focus: the error focusing threw, the tag that holds it, that
     * the field takes no typing yet, which the call never focused, or that its page put back what
     * it held once the call emptied it (`emptied: false`), which the call never bound.
     */
    unfocused: Schema.optional(
      Schema.Union(
        Schema.Struct({ focusError: Schema.String }),
        Schema.Struct({ activeTag: Schema.String }),
        Schema.Struct({ editable: Schema.Literal(false) }),
        Schema.Struct({ emptied: Schema.Literal(false) }),
      ),
    ),
    located: Schema.optional(FoundIn),
    url: Schema.String,
    /** When the primary page's document began loading, read once the field took the focus. */
    document: Schema.optional(Schema.Number),
  }),
  /** The box still holds what an earlier screen of the sign-in typed into it (`kept`). */
  Schema.Struct({
    kept: Schema.Literal(true),
    located: Schema.optional(FoundIn),
    url: Schema.String,
    document: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    dated: Schema.Boolean,
    url: Schema.String,
    document: Schema.optional(Schema.Number),
  }),
  /** A `choose` call: whether the code's choices ended picked as it names them, and only those. */
  Schema.Struct({
    chosen: Schema.Boolean,
    url: Schema.String,
    document: Schema.optional(Schema.Number),
  }),
  /**
   * An `option` call that chose, or tried to: `chosen` and `reverted` say whether the option it
   * chose was still the select's choice once the page's handlers settled; `changed` lists the
   * options as they are now, since they changed after the host matched; `unselectable` and
   * `failed` chose nothing, though a `failed` select action may have reached the page.
   */
  Schema.Struct({
    option: Schema.Literal("chosen", "reverted", "changed", "unselectable", "failed"),
    listed: Schema.optional(ListedOptions),
    url: Schema.String,
    document: Schema.optional(Schema.Number),
  }),
  /** An `option` call's listing of a native select's options, or none for any other control. */
  Schema.Struct({ listed: ListedOptions, url: Schema.String }),
  /** The submit call found that the page sent what was typed itself (`pageSentCode`). */
  Schema.Struct({ pageSent: Schema.Literal(true), url: Schema.String }),
  Schema.Struct({
    /** `disabled`: the submit was disabled, so the call clicked nothing. */
    submit: Schema.Literal("clicked", "failed", "disabled", "none"),
    /**
     * A `clicked` submit the call pressed from the keyboard, clicked through the site's own control
     * laid over it with its name (`click_layer`), or clicked by script behind a consent platform's
     * banner (`behind_consent`).
     */
    via: Schema.optional(Schema.Literal("keyboard", "click_layer", "behind_consent")),
    /** A `failed` submit whose click by script ran, and page code may have acted on. */
    clicked: Schema.optional(Schema.Literal(true)),
    /** A request other than a navigation left the page from a submit key's press on. */
    requestSent: Schema.optional(Schema.Literal(true)),
    url: Schema.String,
    navigated: Schema.optional(PageNavigation),
    controls: Schema.optional(PageControls),
  }),
  /** Another element sat over the submit and caught the click, which never reached it. */
  Schema.Struct({
    submit: Schema.Literal("blocked"),
    blockedBy: ReadCoveringElement,
    url: Schema.String,
  }),
  /**
   * A `dismiss` call: what became of the covering notice's control. `emptied`: the call emptied
   * the step's fields before a click whose submission it cancelled.
   */
  Schema.Struct({
    dismiss: Schema.Literal("clicked", "not_shown", "ambiguous", "failed"),
    emptied: Schema.optional(Schema.Literal(true)),
    url: Schema.String,
  }),
  Schema.Struct({
    dismiss: Schema.Literal("refused"),
    part: Schema.Literal("sign_in_control", "sign_in_form", "submits_form", "opens_page"),
    url: Schema.String,
  }),
  GuardRefusal,
);
type FillAnswer = typeof FillAnswer.Type;
/** A call that found a control changed since the host last judged it did nothing: each as found. */
const Changed = Schema.Struct({
  changed: Targets,
  located: Schema.optional(FoundAt),
  url: Schema.String,
});
/**
 * A call the host refused, with the primary page then. `left`: a submit call of a step with a
 * submit found a field gone from the document the host typed in, which a new document may yet
 * replace (`screenGone`). `closed`: that call was a code step's (`codeOnly`), and found its submit
 * or a field gone from that very document, as a code screen that sends itself on its last digit
 * and closes in place does (`closedInPlace`).
 */
type Stop = {
  readonly refusal: AutofillRefusal;
  readonly url?: string | undefined;
  readonly left?: true;
  readonly closed?: true;
};
/** A fill call's answer once the host judged it: a refusal, or the call's own answer. */
type CallAnswer = Exclude<FillAnswer, typeof LocatedError.Type> | Stop;

const properties = [
  "ownerUrl",
  "ancestors",
  "documentOrigin",
  "editable",
  "control",
  "actions",
  "scriptAction",
  "scriptHref",
  "methods",
  "explicitGet",
  "submitMethod",
] as const;
/** Each control of two judgments: the field's index or `submit`, as judged before and now. */
const controls = (before: typeof Targets.Type, after: typeof Targets.Type) => [
  ...after.fields.map((now, index) => ({ at: index, was: before.fields[index], now })),
  { at: "submit" as const, was: before.submit, now: after.submit },
];
/**
 * Which properties of which controls differ between two judgments, by name only. The submit's
 * `editable` only follows whether it is disabled, which no call judges as a change.
 */
const changedProperties = (before: typeof Targets.Type, after: typeof Targets.Type) =>
  controls(before, after)
    .flatMap(({ at, was, now }) =>
      properties
        .filter((key) => !(at === "submit" && key === "editable"))
        .filter((key) => JSON.stringify(was?.[key]) !== JSON.stringify(now?.[key]))
        .map((key) => `${at}.${key}`),
    )
    .join(" ");
/**
 * The first control whose form changed how or where it submits, which is never judged again: a
 * switch to GET would put the values in a URL Guardian never judged, and the request watch counts
 * only the endpoints judged at inspection. Page code reports where a form submits by origin and
 * path alone, so an action's query or hash never counts as a change.
 */
const resubmitted = (
  before: typeof Targets.Type,
  after: typeof Targets.Type,
  named: ReadonlySet<string> | undefined,
) => {
  const moved = controls(before, after).find(
    ({ was, now }) =>
      JSON.stringify(was?.methods) !== JSON.stringify(now?.methods) ||
      (was?.explicitGet ?? false) !== (now?.explicitGet ?? false) ||
      was?.submitMethod !== now?.submitMethod ||
      JSON.stringify(was?.actions) !== JSON.stringify(now?.actions),
  );
  return (
    moved &&
    withCheck(
      refused("credential_target_refused", moved.at),
      "change",
      targetEvidence(moved.now, named),
    )
  );
};

/**
 * The step's code boxes, by field index: its code fields whose values are one character each, when
 * there are two or more, as the host splits one code across one-character boxes. Otherwise none.
 */
const codeBoxes = (step: AutofillStep<FillSlot>, values: readonly string[]) => {
  const boxes = step.fields.flatMap((field, index) =>
    field.slot === "code" && Array.from(values[index] ?? "").length === 1 ? [index] : [],
  );
  return boxes.length > 1 ? boxes : [];
};

/** What the fill has done so far. */
interface FillProgress {
  readonly statuses: AutofillFieldStatus[];
  readonly reached: Set<number>;
  /** Whether any value may have reached the page. */
  typed: boolean;
  /**
   * The host began putting a value in, so some of it may have reached the page even when the
   * insertion was refused or its answer lost. Evidence then names only what it would once
   * anything was typed (`evidenceOrigins`).
   */
  keyed?: true;
  /**
   * The fields the next call checks still hold something: the one the host typed last, or every
   * field it typed before a submit it clicks again.
   */
  check: readonly number[];
  /** The controls as the host last judged them; a call acts only when it finds them so. */
  judged: typeof Targets.Type;
  /** The id the page keeps `judged` under, as the call that found it kept it. */
  judgment: string | undefined;
  /** The id the page keeps where it was as each field was typed under (`pageSentCode`). */
  readonly typedAt: string;
  /**
   * The document the host typed the last field in, by when it began loading, which a submit call
   * that finds the screen gone compares against (`screenGone`).
   */
  typedIn: number | undefined;
  /** The origins `trustSignInUrl` trusted as the host judged again a control the page moved. */
  readonly trusted: Set<string>;
  /** The sign-in's typed boxes as this fill began (`typedBoxes`): earlier screens' only. */
  readonly earlier: readonly TypedBox[];
}

/** The report's `trustedSignInOrigins`, when the fill's own judgments trusted any. */
const trustedByHost = (progress: FillProgress) =>
  progress.trusted.size === 0 ? {} : { trustedSignInOrigins: [...progress.trusted].sort() };

const noteReached = (progress: FillProgress, fields: readonly number[]) => {
  progress.typed = true;
  for (const field of fields) progress.reached.add(field);
};

const filledReport = (
  step: AutofillStep<FillSlot>,
  progress: FillProgress,
  submit: Extract<AutofillStepReport, { outcome: "filled" }>["submit"],
  url: string,
  refusal?: AutofillRefusal,
  clicked?: true,
): AutofillStepReport => ({
  outcome: "filled",
  fields: step.fields.map((field, index) => {
    const status = progress.statuses[index] ?? "not_attempted";
    return {
      slot: field.slot,
      status,
      ...(status === "failed" || status === "not_attempted" ? { reached: progress.reached.has(index) } : {}),
    };
  }),
  submit,
  ...(clicked === undefined ? {} : { clicked }),
  url,
  ...(refusal?.failureDetail === undefined ? {} : { failureDetail: refusal.failureDetail }),
  ...(progress.typed ? { typed: true as const } : {}),
  ...trustedByHost(progress),
});

/** A report whose phone field at `index` is shorter than what was typed (`cut_short`). */
const cutShortAt = (report: AutofillStepReport, index: number): AutofillStepReport =>
  report.outcome !== "filled"
    ? report
    : {
        ...report,
        fields: report.fields.map((field, at) =>
          at === index ? { ...field, cutShort: true as const } : field,
        ),
      };

/** The labels a failed call that held a value keeps of its error, by their names in its context. */
const errorLabels = { code: "errorCode", reason: "errorReason", method: "errorMethod" } as const;

/**
 * An error's string labels, such as a DevTools command's finite reason and its method, each kept
 * only when no value of the step appears in it. Never the error's message or parameters.
 */
const valueFreeLabels = (error: Error, values: readonly string[]) => {
  const held = values.filter((value) => value !== "").map((value) => value.toLowerCase());
  const labels: Record<string, string> = {};
  for (const [key, name] of Object.entries(errorLabels)) {
    const label: unknown = Reflect.get(error, key);
    if (typeof label === "string" && !held.some((value) => label.toLowerCase().includes(value)))
      labels[name] = label;
  }
  return labels;
};

/**
 * A failed focus can refuse before typing. A date or submit can already have changed the site
 * even when it was the first call, so a lost reply stays uncertain. A date's call held the date,
 * and a typing call its value (`held`, the step's values), so their failures keep finite facts
 * only. A typing call's failure has the phase `lostTypingPhase`: the host clicks the submit only
 * after every field. The detail names the failed call's kind, its field's slot and the kind of
 * frame the field sits in (`frameCategory`), never a value or an origin.
 */
const failedCall = (
  progress: FillProgress,
  error: Error,
  call: {
    readonly held?: readonly string[];
    readonly mayMutate: boolean;
    readonly typing?: true;
    readonly kind?: AutofillFillCall["kind"];
    readonly slot?: FillSlot | undefined;
    readonly frame?: ReturnType<typeof frameCategory> | undefined;
  },
): AutofillStepReport => {
  const named = { call: call.kind, slot: call.slot, frame: call.frame };
  const detail =
    call.held === undefined
      ? failureDetail("autofill_step_failed", { operation: "autofill.fill", error, context: named })
      : failureDetail("autofill_step_failed", {
          operation: "autofill.fill",
          ...(call.typing === true ? { phase: lostTypingPhase } : {}),
          context: { errorName: error.name, ...named, ...valueFreeLabels(error, call.held) },
        });
  return progress.typed || call.mayMutate
    ? {
        outcome: "uncertain",
        reason: "fill_call_failed",
        failureDetail: detail,
        ...(progress.typed || call.held !== undefined ? { typed: true as const } : {}),
        ...trustedByHost(progress),
      }
    : { ...refused("page_unavailable"), failureDetail: detail };
};

/**
 * A control the host refused, or a field the host typed that holds nothing: a refusal before
 * anything was typed. After, the field about to be typed fails untyped, as a fill into it would, a
 * typed field left empty fails, as does a code box that holds other than one character when the
 * host is about to submit, and only the submit's recheck refuses the submit.
 */
const stopped = (
  step: AutofillStep<FillSlot>,
  progress: FillProgress,
  answer:
    | Stop
    | { readonly checked: false; readonly field?: number | undefined; readonly url: string },
  during: "field" | "submit",
): AutofillStepReport => {
  if ("checked" in answer) {
    const failed = answer.field ?? progress.check.at(-1);
    if (failed !== undefined) progress.statuses[failed] = "failed";
    return filledReport(step, progress, "not_attempted", answer.url);
  }
  if (!progress.typed) return answer.refusal;
  if (during === "submit")
    return {
      ...filledReport(step, progress, "refused", answer.url ?? "", answer.refusal),
      ...(answer.closed === true ? { closedInPlace: true as const } : {}),
    };
  progress.statuses.push("failed");
  return filledReport(step, progress, "not_attempted", answer.url ?? "", answer.refusal);
};

/**
 * The origins the guard's record may name: those judged at inspection, or, when the host typed into
 * the page before it, only those `namedAfterTyping` allows, since the inspection may itself have
 * found a typed value in any other, such as an action's host.
 */
const guardOrigins = (input: CallInput) =>
  namedAfterTyping(input.inspection) ?? judgedOrigins(input.inspection);

/**
 * The origins a refusal's evidence may name: any until the host began putting a value into the
 * page (`keyed`), then only the guard's (`guardOrigins`), since page code may have put a typed
 * value in another.
 */
const evidenceOrigins = (input: CallInput, progress: FillProgress) =>
  progress.typed || progress.keyed === true || input.inspection.judgedBeforeTyping !== undefined
    ? guardOrigins(input)
    : undefined;

/** The kind of frame the field at `index` sits in, as the host last judged it (`frameCategory`). */
const fieldFrame = (input: CallInput, progress: FillProgress, index: number) =>
  frameCategory(
    progress.judged.fields[index],
    input.inspection.url ?? input.inspection.page,
    input.inspection.paymentFrameOrigins ?? [],
  );

/** What a step's calls act on: its controls as inspected, on the page, without any value. */
interface CallInput {
  readonly step: AutofillStep<FillSlot>;
  readonly inspection: AutofillInspection;
  readonly page: AutofillPage;
  /**
   * How long the page may take to navigate after the submit, then to load; 5 s by default. A step
   * with no submit gives the page as long, at most `pageSendMs`, to send what was typed itself.
   */
  readonly settleMs?: number;
  /**
   * Whether the submit call reads the page's alerts just before its click, so its report counts
   * the ones after it that are new (`newAlerts`). The read waits for every frame, so only a host
   * that reads the count asks; a read that takes longer than `alertsBeforeMs` counts nothing.
   * Then the report also names, apart from its alerts and their count, the text that showed only
   * while the page settled (`passedAlerts`), such as a message that hides itself again, and short
   * text that did so though nothing marks it as an alert (`passedUnmarked`).
   */
  readonly countNewAlerts?: boolean;
  /**
   * Whether a submit whose click a known consent platform's cookie banner caught is clicked itself
   * by script, once: for a host that replays a recorded sign-in, with nobody to name the banner's
   * own control as `dismiss`. The banner is never clicked. Any other cover still leaves the submit
   * `blocked`, and so does the banner where another modal dialog also shows, since that one may ask
   * the person something: no later click of the fill's, nor a click again (`resubmitAutofillStep`),
   * presses past any cover from the keyboard then. A page that ignores a script's click takes it as
   * no submit.
   */
  readonly clickBehindConsent?: boolean;
}

interface FillInput extends CallInput {
  readonly values: readonly string[];
  /**
   * Runs once, after every field of a step that names a submit control (`submit`) went in and
   * before the host's first submit call, with the document the host typed the last field in
   * (`typedIn`: when it began loading, undefined when no call read it), so a host may hold the
   * submit while a page that judges how it was used finishes judging. Never for a step with only a
   * submit key or no submit, a fill that stopped before its submit, a click again
   * (`resubmitAutofillStep`), or a second click in the same fill (a retype by keys after
   * `stayed_disabled`, a dismiss or a closed field list then a second click). It gets no value.
   * When it fails, the host clicks nothing (`heldSubmit`): one look reports `page` when the page
   * sent what was typed itself; otherwise the fill reports the submit `refused` with the failure's
   * detail.
   */
  readonly beforeSubmit?: (typed: {
    readonly document: number | undefined;
  }) => Effect.Effect<void, Error>;
  /**
   * Every value the host typed earlier in this sign-in on this browser, in any step: a clicked
   * submit reports where the page went (`navigated`) only when it is set and nothing the page
   * chose holds one of these or `values` (`reportedNavigation`). A first screen's is empty.
   */
  readonly typedBefore?: readonly string[];
  /**
   * The open sign-in's record of the identifier boxes its fills typed, which this fill reads and
   * adds to. A box an earlier fill of the sign-in typed the same value into, that still holds
   * something on the same document, is kept: the fill neither empties nor types it, since a page
   * may take a changed identifier as a fresh start, and reports it `filled`. Without it, every
   * box is emptied and typed.
   */
  readonly typedBoxes?: TypedBox[];
  readonly keyboard: CredentialKeyboard;
  /**
   * For each field, by index, how the host picks its option when the inspection found a native
   * select there, or a custom dropdown for a billing country or region (`OptionPick`), in place of
   * typing its value: it lists its options, the host matches the pick against them, and the page
   * chooses the one it names by its place (`chooseOption`). A field with none, or one that is
   * neither, takes typing as before.
   */
  readonly picks?: readonly (OptionPick | undefined)[];
  /**
   * Choose and type nothing: each field must be a native select with a pick that still holds the
   * option the pick names, else it fails as `reverted` (`recheckOption`). For a step's selects once
   * the fields after them went in, since a later field's handler may change one.
   */
  readonly recheck?: boolean;
  /**
   * How each value is typed; `paste` by default. `keyboard` presses a trusted key per character
   * (`InsertionOptions.trustedKeys`), the retype below included, for every slot but the
   * `pastedSlots`: a one-time code too, each key held as a person's press (`held`), the code of a
   * row of one-character boxes typed through its first box (`fillRow`). A step's one code field
   * that hands the focus on once a key went in gets the code at once instead (`codeAtOnce`).
   */
  readonly typing?: CredentialTypingMode;
  /**
   * Whether the page itself already sent the code the fill typed, in flight or answered: the
   * host's own reading of the tab's requests that went out at or after `since` (epoch ms, when the
   * fill began), matched against `code`, the step's code fields' values joined in field order, in
   * the host alone and never in a page call. Asked on a step whose every field takes a code, with
   * each look before the click that finds the screen as typed and again before each click, or, on
   * one with no submit, each look that finds it as typed while the host waits on the page, and on
   * a code step once more when a call before any click finds a typed field empty; true reports the
   * screen sent by the page (`page`) and clicks nothing. One that fails says no.
   */
  readonly codeSent?: (typed: {
    readonly since: number;
    readonly code: string;
  }) => Effect.Effect<boolean, Error>;
}

/**
 * The slots `typing: "keyboard"` still pastes, since their boxes commonly reformat or move on as a
 * person types: a phone number, a payer's billing phone included, a card's number and expiry, and a
 * date of birth. Every other slot is typed key by key, a one-time code included: one key into each
 * box of a code split across boxes, as a person types it, each box focused and checked before its
 * key.
 */
const pastedSlots: ReadonlySet<FillSlot | undefined> = new Set<FillSlot>([
  "phone",
  "billing_phone",
  "card_number",
  "card_expiry",
  "date_of_birth",
]);

/**
 * The host's judgment of the controls a call found changed, by inspection's rule, where only a
 * field still to be typed must take typing: a refusal, or undefined to call again. A form that
 * changed how or where it submits, beyond an action's query or hash, and a page that changed them
 * a third time (`changes`, counted across every call the host makes again for it) are refused.
 * Replay also holds a control to the page and frame origins it admitted (`lockOrigins`).
 * On a sign-in step that types nothing, on a browser typed into nothing yet (`typesNothing`), only
 * the third change is: inspection's rule judges how and where it now submits, since nothing typed
 * can travel and the next screen is judged before anything is typed there.
 * Controls judged so are ones the host may act on, so the origins `trustSignInUrl` trusted for
 * them join the fill's (`progress.trusted`).
 */
const rejudge = (
  input: CallInput,
  progress: FillProgress,
  changed: typeof Targets.Type,
  call: AutofillFillCall,
  changes: number,
) => {
  // A dismiss call acts before the step's fields are typed or before its submit is clicked again,
  // so the controls it finds changed are judged as a submit's would be at that point.
  const target = call.kind === "submit" || call.kind === "dismiss" ? "submit" : call.index;
  const from =
    call.kind === "submit"
      ? input.step.fields.length
      : call.kind === "dismiss"
        ? progress.statuses.length
        : call.index;
  const judged = progress.judged;
  const named = evidenceOrigins(input, progress);
  const trusted = new Set<string>();
  const trust = {
    ...input.inspection,
    trustSignInUrl: notingHostTrust(input.inspection.trustSignInUrl, trusted),
  };
  const carriesValues = !typesNothing(input.step, input.inspection);
  const refusal =
    (carriesValues && input.inspection.lockOrigins === true ? movedOrigin(judged, changed, named) : undefined) ??
    untrustedTarget(changed, input.step, trust, from, named) ??
    (carriesValues ? resubmitted(judged, changed, named) : undefined) ??
    (changes >= 3
      ? withCheck(
          refused("credential_target_refused", target),
          "change",
          targetEvidence(target === "submit" ? changed.submit : changed.fields[target], named),
        )
      : undefined);
  if (refusal === undefined) for (const origin of trusted) progress.trusted.add(origin);
  return refusal;
};

const movedOrigin = (
  before: typeof Targets.Type,
  after: typeof Targets.Type,
  named: ReadonlySet<string> | undefined,
) => {
  const moved = controls(before, after).find(({ was, now }) =>
    urlOrigin(was?.ownerUrl ?? "") !== urlOrigin(now?.ownerUrl ?? "") ||
    was?.documentOrigin !== now?.documentOrigin ||
    JSON.stringify(was?.ancestors ?? []) !== JSON.stringify(now?.ancestors ?? []),
  );
  return moved === undefined
    ? undefined
    : withCheck(refused("credential_target_refused", moved.at), "change", targetEvidence(moved.now, named));
};

/**
 * A step the host submits whose every field takes a one-time code: a code screen with a submit or
 * a submit key, never one that also takes a password or an identifier.
 */
const codeOnly = (step: AutofillStep<FillSlot>) =>
  hostSubmits(step) &&
  step.fields.length > 0 &&
  step.fields.every((field) => field.slot === "code");

/**
 * A submit call that found the screen gone once every field was typed: `sent` when the page took
 * it away itself. On a step with no submit, a field gone or its popup closed, as a code widget does
 * when it sends what its last box completed. On a step with a submit or a submit key, only a field
 * gone because a new document replaced the one the host typed the last field in (`typedIn`), as a
 * form that submits itself on its last input does: the host's click or key press never ran, so
 * nothing went out twice, and
 * the sign-in's next check decides what the page sent. A field gone from that same document is
 * `left`: a form that takes its fields away or puts a new path in the address with pushState
 * loaded no new document, so it stays a refusal unless one loads within the host's wait.
 * On a code step (`codeOnly`), a field or its submit gone from the very document the host typed
 * in, known to be the same, is `closed`, which the host waits on as on `left`: a code screen that
 * sends itself on its last digit may take its submit away and close in place, which no new
 * document proves, so only the sign-in's own check can tell whether it sent the code
 * (`closedInPlace`). Its submit gone while a new document holds its fields is no such screen.
 */
const screenGone = (
  step: AutofillStep<FillSlot>,
  answer: typeof LocatedError.Type,
  typedIn: number | undefined,
): "sent" | "left" | "closed" | undefined => {
  if (step.fields.length === 0) return undefined;
  const fieldGone = answer.error === "not_found" && typeof answer.target === "number";
  if (!hostSubmits(step))
    return fieldGone || answer.error === "popup_missing" ? "sent" : undefined;
  const code = codeOnly(step);
  const submitGone = code && answer.error === "not_found" && answer.target === "submit";
  if (!fieldGone && !submitGone) return undefined;
  const known = typedIn !== undefined && answer.document !== undefined;
  if (known && answer.document !== typedIn) return fieldGone ? "sent" : undefined;
  if (known && code) return "closed";
  return fieldGone ? "left" : undefined;
};

/**
 * One Kernel call of the fill, which first checks the field the host typed last. A call that finds
 * a control changed since the host last judged it does nothing, and the host judges the controls
 * it found again (`rejudge`), then calls again against that judgment, which the page kept as that
 * call found it: no call's code holds an address the page supplied. `changes` counts the changes
 * found, shared by every call the host makes again for the same action.
 */
const fillCall =
  (input: CallInput, progress: FillProgress, changes = { count: 0 }) =>
  (call: AutofillFillCall): Effect.Effect<Either.Either<CallAnswer, Error>> =>
    Effect.gen(function* () {
      const { inspection, step } = input;
      const inspectedTop = URL.parse(inspection.url ?? inspection.page)?.origin;
      const cardTop = step.fields.some((field) => isCardSlot(field.slot))
        ? { siteOrigin: inspection.siteOrigin, checkoutOrigins: inspection.checkoutOrigins ?? [] }
        : undefined;
      for (;;) {
        const observed = randomUUID();
        const answered = yield* input.page
          .execute(
            autofillStepCode(input.page.targetId, input.step, observed, {
              call,
              popupTargetId: input.inspection.popupTargetId,
              judged: progress.judgment,
              check: progress.check,
              typedAt: progress.typedAt,
              cardTop,
            }),
            30,
          )
          .pipe(
            Effect.flatMap(Schema.decodeUnknown(Schema.Union(FillAnswer, Changed))),
            Effect.either,
          );
        if (answered._tag === "Left") return Either.left(answered.left);
        const answer = answered.right;
        const url = answer.url;
        const answerTop = url === undefined ? null : URL.parse(url);
        if (
          "topDocumentRefused" in answer ||
          (cardTop !== undefined &&
            !(call.kind === "submit" && ("pageSent" in answer || ("submit" in answer && answer.submit === "clicked"))) &&
            (answerTop === null ||
              !(sameSite(cardTop.siteOrigin, answerTop) || cardTop.checkoutOrigins.includes(answerTop.origin))))
        ) {
          if (
            "index" in call &&
            ("dated" in answer ||
              "chosen" in answer ||
              ("option" in answer && ["chosen", "reverted", "failed"].includes(answer.option)))
          )
            noteReached(progress, [call.index]);
          return Either.right<Stop>({
            refusal: withCheck(refused("credential_target_refused"), "top_document", {
              part: "top_document",
              ...foundEvidence(url, undefined, evidenceOrigins(input, progress)),
            }),
            url,
          });
        }
        if ("error" in answer) {
          const gone =
            call.kind === "submit" ? screenGone(input.step, answer, progress.typedIn) : undefined;
          return Either.right<CallAnswer>(
            gone === "sent"
              ? { pageSent: true, url: answer.url ?? "" }
              : {
                  refusal: locatedRefusal(answer, evidenceOrigins(input, progress)),
                  url: answer.url,
                  ...(gone === "left" || gone === "closed" ? { left: true as const } : {}),
                  ...(gone === "closed" ? { closed: true as const } : {}),
                },
          );
        }
        if (!("changed" in answer)) return Either.right(answer);
        const changed = changedProperties(progress.judged, answer.changed);
        changes.count++;
        const untrusted =
          inspection.lockOrigins === true && !typesNothing(step, inspection) && answerTop?.origin !== inspectedTop
            ? withCheck(refused("credential_target_refused"), "top_document", { part: "top_document" })
            : rejudge(input, progress, answer.changed, call, changes.count);
        if (untrusted !== undefined)
          return Either.right<Stop>({
            refusal: withEvidence(untrusted, {
              changed,
              ...foundEvidence(
                answer.url,
                foundFor(answer.located, untrusted.target),
                evidenceOrigins(input, progress),
              ),
            }),
            url: answer.url,
          });
        progress.judged = answer.changed;
        progress.judgment = observed;
      }
    });

/**
 * How long the host waits for the page to enable a disabled submit once the fields are filled: the
 * 5 s each of its control actions (focus, fill, click) may take. Many sign-in forms enable their
 * submit only on input, some after a short check of what was typed.
 */
const submitEnableMs = 5_000;
/**
 * How long the host gives a step with no submit to send what was typed itself once every field is
 * filled, as a code widget may a moment after its last box: the step's settle wait, at most 2 s,
 * since a step that only shows more of the same screen has no submit either.
 */
const pageSendMs = 2_000;
/** How often the host calls the submit again while it waits on the page. */
const submitPollMs = 250;

/** A submit call that clicked nothing because the submit was disabled, or the step names none. */
const unclicked = (answered: Either.Either<CallAnswer, Error>, submit: "disabled" | "none") =>
  Either.isRight(answered) && "submit" in answered.right && answered.right.submit === submit;

/** A submit call that found a field gone from the document the host typed in (`screenGone`). */
const leftOnly = (answered: Either.Either<CallAnswer, Error>) =>
  Either.isRight(answered) && "left" in answered.right && answered.right.left === true;

/** A submit call that found the page sent what was typed itself. */
const pageSent = (answered: Either.Either<CallAnswer, Error>) =>
  Either.isRight(answered) && "pageSent" in answered.right;

/** A call that found a typed field empty, or a code box holding other than one character. */
const unchecked = (answered: Either.Either<CallAnswer, Error>) =>
  Either.isRight(answered) && "checked" in answered.right;

/** A step with a code field that the host submits (see `fillAutofillStep`). */
const codeSentBySite = (step: AutofillStep<FillSlot>) =>
  hostSubmits(step) && step.fields.some((field) => field.slot === "code");

/**
 * A first answer that found the screen closed in place (`closed`), once a look found the screen
 * back: it stands as a refusal of its own, no longer closed.
 */
const screenBack = (first: Either.Either<CallAnswer, Error>) => {
  if (Either.isLeft(first) || !("closed" in first.right)) return first;
  const { closed: _closed, ...stop } = first.right;
  return Either.right<CallAnswer>(stop);
};

/**
 * After a submit call of a step with a submit found its fields gone from the document the host
 * typed in (`left`, a refusal), or a code step's submit gone from it (`closed`, also `left`): looks
 * again for up to `sendMs`, the step's settle wait at most `pageSendMs`, in case a new document
 * replaces it, as a form that hides itself while it sends what was typed, then loads the site's
 * answer, does; so after a code step's answer that may have raced such a load (`codeSentBySite`,
 * `first`). Each look only reads the page and never clicks, so a look that fails, as one does while
 * the page navigates, is a look lost. A look that finds the page sent what was typed reports that
 * (`page`). A look that finds the fields back leaves the first answer standing, no longer closed in
 * place (`screenBack`). The end of the wait leaves it as it was, unless a look found the code
 * screen closed in place (`closed`), which then stands, so the sign-in's own check decides, as
 * after a submit call that found it so. After a submit call's first answer but `left`, a box that
 * still fails its check is the screen that answer found, so the host looks again.
 */
const awaitNewDocument = (
  input: CallInput,
  progress: FillProgress,
  call: AutofillFillCall,
  first: Either.Either<CallAnswer, Error>,
  sendMs: number,
  changes: { count: number },
) =>
  Effect.gen(function* () {
    if (call.kind !== "submit") return first;
    const since = Date.now();
    const look: AutofillFillCall = { ...call, look: true };
    const raced = !leftOnly(first);
    let closed: Either.Either<CallAnswer, Error> | undefined;
    while (Date.now() - since < sendMs) {
      yield* Effect.sleep(submitPollMs);
      const answered = yield* fillCall(input, progress, changes)(look);
      if (pageSent(answered)) return answered;
      if (Either.isRight(answered) && "closed" in answered.right) closed = answered;
      if (Either.isRight(answered) && !leftOnly(answered) && !(raced && unchecked(answered)))
        return screenBack(first);
    }
    return closed ?? first;
  });

/** How long a step with fields gives its page to send what was typed itself (`pageSendMs`). */
const sendWindow = (input: CallInput) =>
  input.step.fields.length > 0 ? Math.min(input.settleMs ?? 5_000, pageSendMs) : 0;

/**
 * The step's submit call, judged against the controls as the host last judged them and guarded,
 * with `boxes`, the step's code boxes, each of which must hold exactly one character before the
 * click. `pressCovered`, on a click again only, presses the submit from the keyboard when another
 * element catches its click, never for a host that clicks behind a consent banner alone.
 */
const submitCall = (
  input: CallInput,
  progress: FillProgress,
  boxes: readonly number[],
  pressCovered = false,
) =>
  // A re-judge never changes a method, so the submission's method is the one judged now.
  guardedSubmit(input.step, progress.judged, {
    settleMs: input.settleMs ?? 5_000,
    inspection: input.inspection.judgment,
    // Once something was typed before inspection, only a secret inside an origin no page chose
    // Is no leak: the page may have put one in any path or query.
    exempt:
      input.inspection.judgedBeforeTyping === undefined
        ? null
        : configuredOrigins(input.inspection),
    codeBoxes: boxes,
    alertsBefore: input.countNewAlerts === true,
    pressCovered: pressCovered && input.clickBehindConsent !== true,
    clickBehindConsent: input.clickBehindConsent === true,
  });

/**
 * The step's submit call, made again while the page keeps the submit disabled, for up to
 * `submitEnableMs`, and while a step with fields and no submit has not seen the page send them
 * itself, for up to `pageSendMs` from the first call that found no submit. Each call judges every
 * control again before it clicks, and none clicks a disabled submit. The changes they find count
 * across the whole wait, so a page that keeps changing a control is refused however the changes
 * fall between the calls. On a step with no submit the call only reads the page, so one that fails
 * there, as when the page navigates or draws itself again while the call reads it, is a look lost:
 * the host looks again, at least once after it, even past the wait. When a later look finds the
 * page sent what was typed, the fill reports that; otherwise the first failure stands. On a step
 * with a submit whose fields are gone from the document the host typed in, the host looks again
 * without clicking (`awaitNewDocument`), as on a code step whose call raced its page
 * (`codeSentBySite`). A code step's page may send the code itself on its last digit while the
 * screen still shows, so on a step whose every field takes a code (`codeOnly`) the host first only
 * looks (`lookFirst`), for up to `pageSendMs` from the last field's fill: a look that finds the
 * screen as typed, or is lost, looks again, and any other answer is taken as the submit call's
 * would be. Only then does the submit call click. On such a step each look that finds the screen
 * as typed, and each click, first asks the host whether the page sent the code itself (`sent`,
 * `codeSent`), and a yes is the page's own send, as it is for each look of a step with no submit
 * whose every field takes a code. A click again of a blocked screen skips that
 * first look, and none of its later looks takes every box locked or emptied as the page's own send
 * (`codeLook`): its dismiss may have emptied every box itself.
 */
const submitWhenEnabled = (
  input: CallInput,
  progress: FillProgress,
  call: AutofillFillCall,
  lookFirst: boolean,
  sent: Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    const started = Date.now();
    const sendMs = sendWindow(input);
    const readsOnly = !hostSubmits(input.step) && sendMs > 0;
    const look =
      lookFirst && call.kind === "submit" && codeOnly(input.step) && sendMs > 0
        ? { ...call, look: true as const }
        : undefined;
    let unsentSince: number | undefined;
    let lost: Either.Either<CallAnswer, Error> | undefined;
    let lastLost = false;
    const changes = { count: 0 };
    let url = "";
    for (;;) {
      const looking = look !== undefined && Date.now() - started < sendMs;
      // The page may have sent the code itself while its screen stays as typed (`codeSent`).
      if (look !== undefined && !looking && (yield* sent))
        return Either.right<CallAnswer>({ pageSent: true, url });
      const answered = yield* fillCall(input, progress, changes)(looking ? look : call);
      // A code step with no submit: its page may have sent the code while the boxes stay as typed.
      if (readsOnly && Either.isRight(answered) && "submit" in answered.right) {
        url = answered.right.url;
        if (answered.right.submit === "none" && (yield* sent))
          return Either.right<CallAnswer>({ pageSent: true, url });
      }
      if (looking && (Either.isLeft(answered) || unclicked(answered, "none"))) {
        if (Either.isRight(answered) && "submit" in answered.right) {
          url = answered.right.url;
          if (yield* sent) return Either.right<CallAnswer>({ pageSent: true, url });
        }
        yield* Effect.sleep(submitPollMs);
        continue;
      }
      const raced =
        codeSentBySite(input.step) && (Either.isLeft(answered) || unchecked(answered));
      if ((leftOnly(answered) || raced) && sendMs > 0)
        return yield* awaitNewDocument(input, progress, call, answered, sendMs, changes);
      const failed = readsOnly && Either.isLeft(answered);
      const unsent = unclicked(answered, "none") || failed;
      if (unsent) unsentSince ??= Date.now();
      const waiting = unclicked(answered, "disabled")
        ? Date.now() - started < submitEnableMs
        : unsent &&
          (Date.now() - (unsentSince ?? started) < sendMs || (failed && !lastLost));
      if (failed) lost ??= answered;
      lastLost = failed;
      if (!waiting) return lost === undefined || pageSent(answered) ? answered : lost;
      yield* Effect.sleep(submitPollMs);
    }
  });

/**
 * How long the host waits for the page to switch on a field that takes no typing yet, as a page
 * that switches each box of a split code on only once the one before it holds a digit does, and
 * how often it calls again meanwhile.
 */
const codeBoxEnableMs = 2_000;
const codeBoxPollMs = 100;

/** A focus call that found its field takes no typing yet, and so focused nothing. */
const switchedOff = (answered: Either.Either<CallAnswer, Error>) =>
  Either.isRight(answered) &&
  "unfocused" in answered.right &&
  answered.right.unfocused !== undefined &&
  "editable" in answered.right.unfocused;

/**
 * One field: a date's call fills it; any other field's call focuses it and binds its original node/document/frame; the host inserts its
 * value atomically. Undefined when the fill goes on to the next field, else the step's report.
 * The focus call of the first of the step's code boxes (`boxes`) first empties every box that
 * still holds something (`emptyBoxes`). A field that takes no typing yet, as only a later box of a
 * split code may at this point (`untrustedTarget`), gets the focus call again every
 * `codeBoxPollMs` for up to `codeBoxEnableMs`, and is refused as `not_editable` when it stays so.
 * The changes those calls find count across the wait.
 */
const fillField = (
  input: FillInput,
  progress: FillProgress,
  index: number,
  boxes: readonly number[],
): Effect.Effect<AutofillStepReport | undefined> =>
  Effect.gen(function* () {
    const field = input.step.fields[index];
    const pick = input.picks?.[index];
    const control = progress.judged.fields[index]?.control;
    const select = control === "select";
    if (input.recheck === true)
      return pick !== undefined && select
        ? yield* recheckOption(input, progress, index, pick)
        : unchosen(input, progress, index, "reverted", input.inspection.url ?? "", false);
    // A billing country or region in a custom dropdown takes its option as a select does; one that
    // takes typing too, as a typeahead does, takes typing as before when it names no option to
    // choose at once.
    const dropdown = control === "combobox" && dropdownBillingSlots.has(field?.slot);
    const typeable = dropdown && progress.judged.fields[index]?.editable === true;
    if (pick !== undefined && (select || dropdown)) {
      const chose = yield* chooseOption(input, progress, index, pick, dropdown, typeable);
      if (chose !== "unlisted") return chose;
    }
    const value = input.values[index] ?? "";
    const bindingKey = `__pomerado_autofill_${randomUUID()}`;
    const format =
      field?.slot !== "date_of_birth"
        ? undefined
        : isDateOfBirthFormat(field.format)
          ? field.format
          : "YYYY-MM-DD";
    // An identifier the sign-in keeps a record for: the box an earlier screen typed it into.
    const tracked = input.typedBoxes !== undefined && isIdentifierKind(field?.slot) && value !== "";
    const mark = tracked ? `__pomerado_typed_${randomUUID()}` : undefined;
    const kept = tracked
      ? progress.earlier.findLast((box) => box.slot === field?.slot && box.value === value)
      : undefined;
    // A code picked from named choices: the choices it names. One that names them not one for one
    // fails, with nothing picked.
    const choices = input.inspection.screen.fields[index]?.codeChoices;
    const picked = choices === undefined ? undefined : choicePicks(value, choices);
    if (choices !== undefined && picked === undefined) {
      progress.statuses.push("failed");
      return filledReport(input.step, progress, "not_attempted", input.inspection.url ?? "");
    }
    const call: AutofillFillCall =
      picked !== undefined
        ? { kind: "choose", index, names: picked }
        : format === undefined
          ? {
              kind: "focus",
              index,
              bindingKey,
              ...(index === boxes[0] ? { emptyBoxes: boxes } : {}),
              ...(mark === undefined ? {} : { mark }),
              ...(kept === undefined ? {} : { kept: kept.mark }),
            }
          : { kind: "date", index, iso: value, format };
    const changes = { count: 0 };
    const started = Date.now();
    let answered = yield* fillCall(input, progress, changes)(call);
    while (switchedOff(answered) && Date.now() - started < codeBoxEnableMs) {
      yield* Effect.sleep(codeBoxPollMs);
      answered = yield* fillCall(input, progress, changes)(call);
    }
    if (answered._tag === "Left")
      return failedCall(progress, answered.left, {
        ...(format === undefined && picked === undefined
          ? {}
          : { held: [...input.values, ...(picked ?? [])] }),
        mayMutate: format !== undefined || picked !== undefined,
        kind: call.kind,
        slot: field?.slot,
        frame: fieldFrame(input, progress, index),
      });
    const answer = answered.right;
    if ("refusal" in answer || "checked" in answer)
      return stopped(input.step, progress, answer, "field");
    progress.check = [];
    return yield* afterFieldCall(input, progress, index, answer, bindingKey, mark);
  });

/** How long the host looks again for the option a pick names, as a list a page fills late. */
const optionWaitMs = 2_000;
const optionPollMs = 200;
/** How many times the host matches again a list that changed between its listing and the choice. */
const optionRelists = 3;

/**
 * Why no option went in, or why the one chosen did not stay (`reverted`); `unselectable` and
 * `failed` say the select or the option could no longer be chosen, or the select action threw.
 */
type OptionFailure = OptionRefusal | "not_select" | "changed" | "reverted" | "unselectable" | "failed";

/**
 * A select field the host could not set: it fails, and the fill stops there, its report naming
 * the field's slot and why, never a value. `reached` when the page may hold what the call did.
 */
const unchosen = (
  input: FillInput,
  progress: FillProgress,
  index: number,
  reason: OptionFailure,
  url: string,
  reached: boolean,
): AutofillStepReport => {
  if (reached) noteReached(progress, [index]);
  progress.statuses.push("failed");
  return {
    ...filledReport(input.step, progress, "not_attempted", url),
    failureDetail: failureDetail("autofill_step_failed", {
      operation: "autofill.fill",
      context: { call: "option", slot: input.step.fields[index]?.slot, reason },
    }),
  };
};

/**
 * A field the inspection found to be a native select, with a pick: the select lists its options,
 * the host matches the pick against them (`pickOption`), and the page chooses the one option it
 * names, by its place, only while the options are the ones the host matched, then reads it back.
 * A select with no such option, or several, or none of the pick's kind of list, is left as it is
 * and fails the field, after the host looked again for `optionWaitMs` for a list the page fills
 * late, as a state list once the country changed; several options of different values fail at
 * once, as does a pick that refuses whatever the list (`OptionPick.refusal`). A choice the page
 * puts back fails the field too (`reverted`). No call's code holds the value: the pick stays with
 * the host, and only the option's place goes to the page.
 *
 * A `dropdown`, a billing country or region in a custom dropdown, is listed and chosen in the same
 * way: the call opens it to list its options and presses the one at the place the host matched.
 * One with a pick that refuses whatever it lists is never opened. One that takes typing too
 * (`typeable`), as a typeahead that lists nothing until something is typed, answers `unlisted`
 * when its first listing names no one option, or its pick refuses, and the field takes typing as it
 * did before.
 */
const chooseOption = (
  input: FillInput,
  progress: FillProgress,
  index: number,
  pick: OptionPick,
  dropdown: boolean,
  typeable: boolean,
): Effect.Effect<AutofillStepReport | undefined | "unlisted"> =>
  Effect.gen(function* () {
    const slot = input.step.fields[index]?.slot;
    if (dropdown && pick.refusal !== undefined)
      return typeable
        ? ("unlisted" as const)
        : unchosen(input, progress, index, pick.refusal, input.inspection.url ?? "", false);
    const changes = { count: 0 };
    const started = Date.now();
    const call = fillCall(input, progress, changes);
    let relists = 0;
    let first = true;
    let listing = yield* call({ kind: "option", index });
    for (;;) {
      if (listing._tag === "Left")
        return failedCall(progress, listing.left, { mayMutate: false, kind: "option", slot });
      const listed = listing.right;
      if ("refusal" in listed || "checked" in listed)
        return stopped(input.step, progress, listed, "field");
      if (!("listed" in listed) || "option" in listed) return refused("page_unavailable");
      progress.check = [];
      const options = listed.listed;
      const picked =
        options === null ? { refusal: "not_select" as const } : pickOption(options.options, pick);
      // A dropdown that takes typing too and names no one option at its first listing takes typing.
      if (typeable && first && "refusal" in picked) return "unlisted" as const;
      first = false;
      if ("refusal" in picked || options === null) {
        const reason = "refusal" in picked ? picked.refusal : "not_select";
        const final = reason === "ambiguous" || pick.refusal !== undefined;
        if (final || Date.now() - started >= optionWaitMs)
          return unchosen(input, progress, index, reason, listed.url, false);
        yield* Effect.sleep(optionPollMs);
        listing = yield* call({ kind: "option", index });
        continue;
      }
      const chose = yield* call({ kind: "option", index, at: picked.at, digest: options.digest });
      if (chose._tag === "Left")
        return failedCall(progress, chose.left, { mayMutate: true, kind: "option", slot });
      const answer = chose.right;
      if ("refusal" in answer || "checked" in answer)
        return stopped(input.step, progress, answer, "field");
      if (!("option" in answer)) return refused("page_unavailable");
      if (answer.option === "changed" && answer.listed !== undefined && ++relists < optionRelists) {
        listing = Either.right<CallAnswer>({ listed: answer.listed, url: answer.url });
        continue;
      }
      if (answer.option !== "chosen")
        return unchosen(
          input,
          progress,
          index,
          answer.option,
          answer.url,
          answer.option === "reverted" || answer.option === "failed",
        );
      noteReached(progress, [index]);
      progress.typedIn = answer.document;
      progress.statuses.push("filled");
      // A dropdown holds no value a later call can read, as a select holds its option's.
      progress.check = dropdown ? [] : [index];
      return undefined;
    }
  });

/**
 * A select the host chose an option in earlier: it lists its options once and must still hold the
 * option of the value the pick names, else it fails as `reverted`, with nothing chosen. A list that
 * no longer names one option fails the same way.
 */
const recheckOption = (
  input: FillInput,
  progress: FillProgress,
  index: number,
  pick: OptionPick,
): Effect.Effect<AutofillStepReport | undefined> =>
  Effect.gen(function* () {
    const slot = input.step.fields[index]?.slot;
    const listing = yield* fillCall(input, progress, { count: 0 })({ kind: "option", index });
    if (listing._tag === "Left")
      return failedCall(progress, listing.left, { mayMutate: false, kind: "option", slot });
    const listed = listing.right;
    if ("refusal" in listed || "checked" in listed)
      return stopped(input.step, progress, listed, "field");
    if (!("listed" in listed) || "option" in listed) return refused("page_unavailable");
    progress.check = [];
    const options = listed.listed;
    const picked = options === null ? undefined : pickOption(options.options, pick);
    const held =
      options !== null &&
      picked !== undefined &&
      "at" in picked &&
      options.options[options.selected]?.value === options.options[picked.at]?.value;
    if (!held) return unchosen(input, progress, index, "reverted", listed.url, false);
    progress.statuses.push("filled");
    return undefined;
  });

/**
 * A field that did not take the focus, or whose native insertion refused (`insertion`, its finite
 * cause), and why. A private answer's question that changed is a change on the screen, as when the
 * call found it changed before focusing, and so is a field whose page put back what it held once
 * the call emptied it (`not_emptied`). A field that still takes no typing once the host's wait ran
 * out is `not_editable`, as inspection refuses one.
 */
const untypedRefusal = (
  input: FillInput,
  progress: FillProgress,
  index: number,
  answer: Extract<CallAnswer, { readonly focused: boolean }>,
  insertion: InsertionRefusal | undefined,
) => {
  if (answer.unfocused !== undefined && "editable" in answer.unfocused)
    return withCheck(refused("not_editable", index), "not_editable", {
      control: progress.judged.fields[index]?.control,
      ...targetEvidence(progress.judged.fields[index], evidenceOrigins(input, progress)),
      ...foundEvidence(answer.url, answer.located, evidenceOrigins(input, progress)),
    });
  if (answer.unfocused !== undefined && "emptied" in answer.unfocused)
    return withCheck(refused("credential_target_refused", index), "change", {
      cause: "not_emptied",
      ...targetEvidence(progress.judged.fields[index], evidenceOrigins(input, progress)),
      ...foundEvidence(answer.url, answer.located, evidenceOrigins(input, progress)),
    });
  return withCheck(
    refused("credential_target_refused", index),
    insertion === undefined
      ? "not_focused"
      : insertion === "question_changed"
        ? "change"
        : "typing_refused",
    {
      ...answer.unfocused,
      ...(insertion === undefined ? {} : { insertion }),
      ...(insertion === "question_changed" ? { cause: "question_changed" } : {}),
      ...targetEvidence(progress.judged.fields[index], evidenceOrigins(input, progress)),
      ...foundEvidence(answer.url, answer.located, evidenceOrigins(input, progress)),
    },
  );
};

/**
 * Whether the code typed by trusted keys into the step's one code field was refused because the
 * page moved the focus on from it (`codeAtOnce`), as a row of one-character boxes does from its
 * first box once a key went in, when the step names only that box. A row the step names box by
 * box, any other slot and any other refusal are not.
 */
const focusLeftCodeField = (input: FillInput, index: number, insertion: InsertionRefusal) =>
  insertion === "focus_moved" &&
  input.typing === "keyboard" &&
  input.step.fields[index]?.slot === "code" &&
  input.step.fields.filter((field) => field.slot === "code").length === 1 &&
  Array.from(input.values[index] ?? "").length > 1;

/**
 * The step's one code field, whose page moved the focus on once a trusted key went in
 * (`focusLeftCodeField`), gets the whole code inserted at once, as before codes were typed: a
 * focus call binds the field again, with every check a field's own focus call makes, after it
 * found the field holds what the keys typed (`check`), and empties it; the host then inserts the
 * code atomically (`insertAtOnce`), guarded as it always was. `untyped` when the field holds
 * nothing, so no key went in and the refusal stands. Otherwise what that call and insertion found,
 * as for any field.
 */
const codeAtOnce = (
  input: FillInput,
  progress: FillProgress,
  index: number,
): Effect.Effect<AutofillStepReport | undefined | "untyped"> =>
  Effect.gen(function* () {
    const bindingKey = `__pomerado_autofill_${randomUUID()}`;
    progress.check = [index];
    const answered = yield* fillCall(input, progress)({ kind: "focus", index, bindingKey });
    progress.check = [];
    if (answered._tag === "Left")
      return failedCall(progress, answered.left, {
        mayMutate: false,
        kind: "focus",
        slot: input.step.fields[index]?.slot,
        frame: fieldFrame(input, progress, index),
      });
    const answer = answered.right;
    if ("checked" in answer) return "untyped";
    if ("refusal" in answer) return stopped(input.step, progress, answer, "field");
    return yield* afterFieldCall(input, progress, index, answer, bindingKey, undefined, true);
  });

/**
 * Typing into `fields` whose answer was lost (`error`): uncertain, since what was typed may have
 * gone out. When the last of them is a code step's last field (`codeSentBySite`), the page may
 * have sent the code on its last digit, so the host looks for it as after a submit call that raced
 * its page (`awaitNewDocument`): the page sent it (`page`), or closed the screen in place, which
 * the sign-in's own check decides (`closedInPlace`), with every one of `fields` filled.
 */
const lostTyping = (
  input: FillInput,
  progress: FillProgress,
  error: Error,
  document: number | undefined,
  fields: readonly number[],
) =>
  Effect.gen(function* () {
    const lost = failedCall(progress, error, { held: input.values, mayMutate: true, typing: true });
    if ((fields.at(-1) ?? 0) < input.step.fields.length - 1 || !codeSentBySite(input.step))
      return lost;
    progress.typedIn = document;
    const looked = yield* awaitNewDocument(
      input,
      progress,
      submitCall(input, progress, []),
      Either.left(error),
      sendWindow(input),
      { count: 0 },
    );
    if (Either.isLeft(looked)) return lost;
    const found = looked.right;
    if (!("pageSent" in found) && !("closed" in found)) return lost;
    noteReached(progress, fields);
    for (const _field of fields) progress.statuses.push("filled");
    return "pageSent" in found
      ? filledReport(input.step, progress, "page", found.url)
      : stopped(input.step, progress, found, "submit");
  });

/**
 * The step's code boxes the host types through the first (`fillRow`): a code split across two or
 * more one-character boxes (`codeBoxes`) that follow one another in the step, typed by keys.
 * Otherwise none.
 */
const rowBoxes = (input: FillInput, boxes: readonly number[]) =>
  input.typing === "keyboard" && boxes.every((box, at) => box === (boxes[0] ?? 0) + at)
    ? boxes
    : [];

/**
 * A code split across a row of one-character boxes (`rowBoxes`), typed as a person types it: the
 * row's focus call clicks its first box with the pointer and binds every box (`row`), then the
 * host types the whole code by trusted keys, each held as a person's press and each into the box
 * the page moved the focus to (`InsertionOptions.across`), guarded box by box. Undefined once
 * every key went in. A first box that did not take the focus, or a box that did not hold it when
 * its key was due, as on a page that never moves the focus on, leaves the row to the host's own
 * box by box typing (`untyped`), whose first focus call empties every box. Otherwise what the
 * call found, or the typing's lost answer (`lostTyping`).
 */
const fillRow = (
  input: FillInput,
  progress: FillProgress,
  boxes: readonly [number, ...number[]],
): Effect.Effect<AutofillStepReport | undefined | "untyped"> =>
  Effect.gen(function* () {
    const [first, ...rest] = boxes;
    const bindingKey = `__pomerado_autofill_${randomUUID()}`;
    const row = rest.map((index) => ({ index, bindingKey: `__pomerado_autofill_${randomUUID()}` }));
    const answered = yield* fillCall(input, progress)({
      kind: "focus",
      index: first,
      bindingKey,
      emptyBoxes: boxes,
      row,
    });
    if (answered._tag === "Left")
      return failedCall(progress, answered.left, {
        mayMutate: false,
        kind: "focus",
        slot: input.step.fields[first]?.slot,
      });
    const answer = answered.right;
    if ("refusal" in answer || "checked" in answer)
      return stopped(input.step, progress, answer, "field");
    if (!("focused" in answer) || !answer.focused) return "untyped";
    progress.check = [];
    progress.keyed = true;
    const target = (key: string, index: number) => ({
      targetId: input.inspection.popupTargetId,
      bindingKey: key,
      documentOrigin: progress.judged.fields[index]?.documentOrigin ?? "",
    });
    const typing = yield* Effect.either(
      input.keyboard.insertText(
        target(bindingKey, first),
        boxes.map((index) => input.values[index] ?? "").join(""),
        { trustedKeys: true, held: true, across: row.map((box) => target(box.bindingKey, box.index)) },
      ),
    );
    if (typing._tag === "Left")
      return yield* lostTyping(input, progress, typing.left, answer.document, boxes);
    if (typeof typing.right === "object") {
      noteReached(progress, boxes.slice(0, typing.right.keys));
      progress.typedIn = answer.document;
      if (typing.right.partial === "focus_moved") return "untyped";
      progress.statuses.push("failed");
      const refusal = untypedRefusal(input, progress, first, answer, typing.right.partial);
      return filledReport(input.step, progress, "not_attempted", answer.url, refusal);
    }
    if (typing.right !== "inserted") return "untyped";
    noteReached(progress, boxes);
    progress.typedIn = answer.document;
    for (const _box of boxes) progress.statuses.push("filled");
    progress.check = [boxes.at(-1) ?? first];
    return undefined;
  });

/**
 * The host's own answer whether the page already sent the step's code (`codeSent`), typed from
 * `since`, asked afresh each time it runs: no without the hook, or a code field the host submits
 * or a step whose every field takes a code, or when the answer fails or the hook throws.
 */
const sentByPage = (input: FillInput, since: number): Effect.Effect<boolean> => {
  const code = input.step.fields
    .flatMap((field, index) => (field.slot === "code" ? [input.values[index] ?? ""] : []))
    .join("");
  const hook = input.codeSent;
  const asked =
    codeSentBySite(input.step) || input.step.fields.every((field) => field.slot === "code");
  return hook === undefined || code === "" || !asked
    ? Effect.succeed(false)
    : Effect.flatten(Effect.try(() => hook({ since, code }))).pipe(
        // error-reporting-allow: typed-recovery a host that can't tell whether the page sent the code leaves the click to the looks before it, as without the hook
        Effect.orElseSucceed(() => false),
      );
};

/**
 * What a field's own call found: a date filled, a box kept as an earlier screen typed it, or a
 * focused field the host now types. A typed identifier joins the sign-in's record under `mark`.
 * `atOnce` inserts the value at once whatever the typing (`codeAtOnce`).
 */
const afterFieldCall = (
  input: FillInput,
  progress: FillProgress,
  index: number,
  answer: Exclude<CallAnswer, Stop | { readonly checked: false }>,
  bindingKey: string,
  mark: string | undefined,
  atOnce = false,
): Effect.Effect<AutofillStepReport | undefined> =>
  Effect.gen(function* () {
    if ("kept" in answer) {
      // It holds the value this sign-in typed on this document, so the next call checks it.
      noteReached(progress, [index]);
      progress.typedIn = answer.document;
      progress.statuses.push("filled");
      progress.check = [index];
      return undefined;
    }
    if ("dated" in answer || "chosen" in answer) {
      // A date's or choice's call may have changed the field even when it failed.
      const done = "dated" in answer ? answer.dated : answer.chosen;
      noteReached(progress, [index]);
      progress.typedIn = answer.document;
      progress.statuses.push(done ? "filled" : "failed");
      return done ? undefined : filledReport(input.step, progress, "not_attempted", answer.url);
    }
    if (!("focused" in answer))
      return {
        ...refused("page_unavailable"),
        failureDetail: failureDetail("autofill_step_failed", {
          operation: "autofill.fill",
          context: {
            call: "focus",
            slot: input.step.fields[index]?.slot,
            frame: fieldFrame(input, progress, index),
          },
        }),
      };
    let insertion: InsertionRefusal | undefined;
    if (answer.focused) {
      const value = input.values[index] ?? "";
      const slot = input.step.fields[index]?.slot;
      progress.keyed = true;
      const typing = yield* Effect.either(
        input.keyboard.insertText(
          {
            targetId: input.inspection.popupTargetId,
            bindingKey,
            documentOrigin: progress.judged.fields[index]?.documentOrigin ?? "",
          },
          value,
          {
            ...(phoneSlots.has(slot) ? { phone: true } : {}),
            ...(input.typing === "keyboard" && !pastedSlots.has(slot) && !atOnce
              ? { trustedKeys: true, ...(slot === "code" ? { held: true as const } : {}) }
              : {}),
          },
        ),
      );
      if (typing._tag === "Left")
        return yield* lostTyping(input, progress, typing.left, answer.document, [index]);
      if (typing.right === "inserted") {
        noteReached(progress, [index]);
        progress.typedIn = answer.document;
        progress.statuses.push("filled");
        progress.check = [index];
        if (mark !== undefined && slot !== undefined) input.typedBoxes?.push({ slot, value, mark });
        return undefined;
      }
      // The phone went in, but the field kept other digits: the host types and clicks nothing more.
      if (typing.right === "changed" || typing.right === "cut_short") {
        noteReached(progress, [index]);
        progress.typedIn = answer.document;
        progress.statuses.push("changed");
        const report = filledReport(input.step, progress, "not_attempted", answer.url);
        return typing.right === "changed" ? report : cutShortAt(report, index);
      }
      if (typeof typing.right === "object") {
        noteReached(progress, [index]);
        progress.typedIn = answer.document;
        insertion = typing.right.partial;
      } else insertion = typing.right;
      if (!atOnce && focusLeftCodeField(input, index, insertion)) {
        const inserted = yield* codeAtOnce(input, progress, index);
        if (inserted !== "untyped") return inserted;
      }
    }
    const refusal = untypedRefusal(input, progress, index, answer, insertion);
    if (!progress.typed) return refusal;
    progress.statuses.push("failed");
    return filledReport(input.step, progress, "not_attempted", answer.url, refusal);
  });

/**
 * Fills the values into the step's fields, in order, and clicks its submit, on the stable primary tab or its inspected authentication popup,
 * judging every control again before each call acts. Kernel calls
 * focus and bind each field and click; the host inserts each value atomically into that original
 * node over its own encrypted DevTools socket (`keyboard`), or with `typing: "keyboard"` presses a
 * trusted key per character into it there for each slot but the `pastedSlots`, a one-time code
 * included, each of its keys held, a code split across a row of boxes typed through the first box
 * the host clicked, each key into the box the page moved the focus to (`fillRow`), else one key per
 * box, and inserts at once a code whose one
 * field hands the focus on once a key went in, binding that field again first (`codeAtOnce`), so no value but a
 * date of birth, and the selected choices of a sign-in code picked from named checkboxes, ever
 * enters a Kernel call's script text or its request to Kernel's REST API. Such a code's call ticks
 * the checkboxes its code names (`choose`), and is no typed field a submit checks again. Whatever
 * the fill comes to, it unticks them before it returns while the page still holds them, however
 * the page shows them (`untickChoices`), and a click again of its screen clicks nothing: the screen
 * is filled again. A field with a pick (`picks`) that the inspection found to be a native select
 * gets the one option the pick names instead of typing (`chooseOption`): its call holds only the
 * option's place in the list the page gave. With `recheck` it chooses and types nothing, and only
 * checks each such select still holds that option (`recheckOption`).
 * It reports per-field outcomes and never a
 * value. Once anything was typed, a call that fails or finds a control refused can no longer say
 * nothing reached the site: a lost answer is `uncertain`, a control refused before a field's typing
 * fails that field, and one refused before the click, or a submission refused as it fires, refuses
 * the submit. That click ran, though, so the report says so (`clicked`): the page's own handlers
 * ran on it, and what the step filled may have gone out. A submit the page keeps disabled or inert
 * is never clicked: the host waits for the page to enable it once the fields are filled. When it stays
 * disabled after the host typed a field, the host types every field again key by key
 * (`InsertionOptions.keys`, and trusted keys again for a slot `keyboard` types), for a page that
 * enables it only on key presses, and waits once more.
 * When it still stays disabled the report says so (`stayed_disabled`). A step whose code the host
 * typed one character per box into several code fields is submitted only once every box holds
 * exactly one character; otherwise that box fails and the submit is not attempted. A phone field is
 * read back once typed (`InsertionOptions.phone`): one that kept other digits than the number, as
 * under a country picker set to another country, is `changed`, with `cutShort` when its
 * `maxLength` is shorter than the number as typed, and the fill types nothing more and never
 * clicks the submit. A phone field whose step says `format: "national"` gets the number without
 * its calling code, as the host's `typedValues` gives it, and is read back against that. On a step
 * with fields and no submit, a
 * page that moves on once every field is typed sent what was typed itself (`page`), never a
 * refusal:
 * the step's fields went away or were all disabled, its popup closed, its address moved to another
 * path, or a step of several fields came back emptied. The host gives the page up to `pageSendMs`
 * to do so, and a submit call that fails meanwhile is followed by another look (`submitWhenEnabled`).
 * A step with a submit is the host's to click, whatever its page does meanwhile, unless a new
 * document took the place of the one the host typed the last field in, and the step's fields went
 * with it, before the click or within `pageSendMs` of a look that found them gone: the page sent
 * the form itself (`page`, `screenGone`, `awaitNewDocument`), and the host clicks nothing. A form
 * that locks, redraws itself or changes its address with pushState has sent nothing, and the host
 * waits on it or refuses as before, unless, on a code step, a call before any click finds a typed
 * field empty and the host's own reading finds the page's own request carried the code
 * (`codeSent`): that is `page`, with every field filled. A code step gets the same looks once
 * every box is typed, when its submit call finds a box empty or fails, or the last box's typing
 * loses its answer, as when its page sends the code itself on the last digit and loads a new
 * document while the host checks the boxes (`codeSentBySite`). Its fields gone with a new
 * document within `pageSendMs` is `page`,
 * with every box filled; else the report is as it would have been. A step whose every field takes
 * a code, whose submit call finds its submit or a field gone from the very document the host typed
 * in, gets the same looks, and when no new document comes is `refused` with `closedInPlace`: it may
 * have sent the code itself and closed in place, which only the sign-in's own check can tell.
 * Guardian's refusals still come first: a control that moved off the site or changed how it
 * submits refuses the submit as before.
 * A step that names `dismiss` clicks that covering notice's own control first, when the page shows
 * it, and refuses the step with nothing typed when it is no such control (`dismissNotice`). A
 * click the site's own control over the submit caught, one with the submit's own accessible name
 * in its closest form or dialog that holds no field, is clicked through it: the host clicks the
 * submit's centre with the mouse, as a person does, and reports it `clicked` with
 * `via: "click_layer"`. Any other click another element caught, which never reached the submit,
 * is `blocked`, with that element
 * (`blockedBy`): nothing was sent and the fields still hold what was typed, so the minter can name
 * the element's own control as `dismiss` and send the screen again (`resubmitAutofillStep`), which
 * presses the submit from the keyboard only when its click is caught again. On a step that names
 * `dismiss`, a notice drawn only once the fields were typed is dismissed then, and the submit
 * clicked once more, with nothing typed again. A click caught by a list that the field the host
 * typed last opened, such as an email box's own suggestions, closes that list first: the host
 * presses Escape in that field once and, when the list closed and the field kept its value, clicks
 * the submit again, pressing it from the keyboard when that click is caught too
 * (`closeFieldList`). It types nothing again; a list that stays open leaves the click `blocked`.
 * A click that ran out of time while the next page loaded, as one through a slow chain of
 * redirects does, is `clicked` once a request for the page's main frame went out, whatever the
 * site answered, and the page gets the settle wait from there; with no such request it is
 * `failed`.
 */
export const fillAutofillStep = (input: FillInput): Effect.Effect<AutofillStepReport> =>
  Effect.gen(function* () {
    const progress: FillProgress = {
      statuses: [],
      reached: new Set(),
      typed: false,
      check: [],
      judged: input.inspection.targets,
      judgment: input.inspection.judgment,
      typedAt: randomUUID(),
      typedIn: undefined,
      trusted: new Set(),
      earlier: [...(input.typedBoxes ?? [])],
    };
    return yield* fillScreen(input, progress).pipe(Effect.ensuring(untickChoices(input, progress)));
  });

/**
 * How long the host waits on the unticking of a step's choices once its fill ends, after which it
 * stops waiting and goes on, while a call still running in the page may go on to its own limit.
 */
const untickMs = 15_000;

/**
 * Unticks the checkboxes of the step's code fields that have the code picked from them
 * (`codeChoices`), each named as one of those choices, while the page still holds them, whatever
 * the fill came to, a failure or an interruption of it too: a code's ticks never stay on the page
 * for its snapshot to read, nor for a click again to send. Each call's step holds that field
 * alone, with no submit, so a site that hides its submit once clicked is unticked too, and acts
 * only while the field is as judged. Its answers are not read, the host waits on it `untickMs` at
 * most, interrupting it then, and a page that went on finds no field and changes nothing.
 */
const untickChoices = (input: FillInput, progress: FillProgress) =>
  Effect.suspend(() => {
    progress.check = [];
    const { popup } = input.step;
    return Effect.forEach(
      input.step.fields.flatMap((field, index) => {
        const choices = input.inspection.screen.fields[index]?.codeChoices;
        return choices === undefined ? [] : [{ field, index, choices }];
      }),
      ({ field, index, choices }) =>
        fillCall(
          { ...input, step: { fields: [field], ...(popup === undefined ? {} : { popup }) } },
          progress,
        )({ kind: "untick", index, choices }),
      { discard: true },
    );
  }).pipe(Effect.interruptible, Effect.timeout(untickMs), Effect.ignore);

/** The fill of `fillAutofillStep`, before its choices are unticked. */
const fillScreen = (input: FillInput, progress: FillProgress): Effect.Effect<AutofillStepReport> =>
  Effect.gen(function* () {
    const { step } = input;
    const crossing = crossingSelector(step);
    if (crossing !== undefined)
      return withCheck(refused("selector_unsupported", crossing), "selector_unsupported");
    const notice = yield* dismissNotice(input, progress);
    if (notice.refusal !== undefined) return notice.refusal;
    const boxes = codeBoxes(step, input.values);
    const sent = sentByPage(input, Date.now());
    const [first, ...rest] = rowBoxes(input, boxes);
    for (let index = 0; index < step.fields.length; index++) {
      const row = index === first ? yield* fillRow(input, progress, [first, ...rest]) : "untyped";
      if (row === "untyped") {
        const ended = yield* fillField(input, progress, index, boxes);
        if (ended !== undefined) return ended;
      } else if (row !== undefined) return row;
      else index += rest.length;
    }
    if (input.beforeSubmit !== undefined && step.submit !== undefined) {
      const held = yield* Effect.either(input.beforeSubmit({ document: progress.typedIn }));
      if (Either.isLeft(held)) return yield* heldSubmit(input, progress, boxes, held.left);
    }
    const typed =
      input.typedBefore === undefined ? undefined : [...input.typedBefore, ...input.values];
    const typeAgain = (fill: FillInput) =>
      Effect.gen(function* () {
        progress.statuses.length = 0;
        progress.check = [];
        for (let index = 0; index < step.fields.length; index++) {
          const ended = yield* fillField(fill, progress, index, boxes);
          if (ended !== undefined) return ended;
        }
        return yield* submitStep(fill, progress, boxes, typed);
      });
    const report = yield* submitStep(input, progress, boxes, typed, false, sent);
    // The page may enable its submit only on key presses: the host types every field again by keys.
    if (
      report.outcome === "filled" &&
      report.submit === "stayed_disabled" &&
      typedFields(input, progress).length > 0
    )
      return yield* typeAgain({ ...input, keyboard: byKeys(input.keyboard) });
    if (isBlocked(report) && (yield* closeFieldList(input, progress))) {
      progress.check = typedFields(input, progress);
      return yield* submitStep(input, progress, boxes, typed, true);
    }
    if (!isBlocked(report) || step.dismiss === undefined) return report;
    const again = yield* dismissNotice(input, progress);
    // The dismiss emptied the fields before its click: the host types them all again.
    if (again.emptied) return yield* typeAgain(input);
    if (!again.dismissed) return report;
    progress.check = typedFields(input, progress);
    return yield* submitStep(input, progress, boxes, typed);
  });

/**
 * Clicks again the submit of a step whose fill the host reported `blocked`, or presses its submit
 * key in its last field as a fill of a keyed step does, typing nothing: the fields still hold what
 * that fill typed. It clicks the step's `dismiss` first, when the page shows
 * it, and refuses with nothing clicked when it is no covering notice's own control
 * (`dismissNotice`), or a control is gone or moved where the host refuses it. A dismiss that
 * emptied the fields before its click left nothing typed to send: the first field the fill typed
 * fails and the submit is not attempted, with no further call, so a page whose own code navigates
 * a moment after the dismiss cannot make the report uncertain. Then each field the
 * fill typed must still hold something (lengths only, never a value), and each box of a code split
 * across one-character boxes exactly one character, or that field fails and the submit is not
 * attempted; otherwise the submit is judged, guarded and clicked as the fill's own was, with no
 * look first (`submitWhenEnabled`), and the report says what became of it. A click another element
 * catches again, as one the dismiss did not clear or one with nothing to dismiss, such as a fixed
 * footer, is pressed from the keyboard instead: the host focuses that same submit and presses Enter
 * on it, only once focus landed on it, under the same guard, and reports it `clicked` with
 * `via: "keyboard"`; the element over it is never clicked, unless it is the site's own control
 * over the submit, as a fill clicks it. When focus goes anywhere else it is `blocked` again.
 */
export const resubmitAutofillStep = (input: CallInput): Effect.Effect<AutofillStepReport> =>
  Effect.gen(function* () {
    const { step } = input;
    if (!hostSubmits(step)) return refused("not_found", "submit");
    const crossing = crossingSelector(step);
    if (crossing !== undefined)
      return withCheck(refused("selector_unsupported", crossing), "selector_unsupported");
    const progress: FillProgress = {
      statuses: step.fields.map(() => "filled"),
      reached: new Set(step.fields.map((_, index) => index)),
      typed: true,
      check: [],
      judged: input.inspection.targets,
      judgment: input.inspection.judgment,
      typedAt: randomUUID(),
      typedIn: undefined,
      trusted: new Set(),
      earlier: [],
    };
    const notice = yield* dismissNotice(input, progress);
    if (notice.refusal !== undefined) return notice.refusal;
    progress.check = typedFields(input, progress);
    // Nothing typed is left to send: the first typed field fails as the submit's check would find
    // it, with no call for the page's own navigation after the dismiss to lose. A code picked from
    // named choices left nothing either, since its fill unticked them (`untickChoices`).
    const [emptiedField] = progress.check;
    const choiceField = input.inspection.screen.fields.findIndex(
      (field) => field.codeChoices !== undefined,
    );
    const unsent =
      choiceField !== -1 ? choiceField : notice.emptied === true ? emptiedField : undefined;
    if (unsent !== undefined) {
      progress.statuses[unsent] = "failed";
      return filledReport(step, progress, "not_attempted", notice.url ?? "");
    }
    const codeFields = step.fields.flatMap((field, index) => (field.slot === "code" ? [index] : []));
    return yield* submitStep(
      input,
      progress,
      codeFields.length > 1 ? codeFields : [],
      undefined,
      true,
    );
  });

/** The keyboard, typing each value key by key (`InsertionOptions.keys`). */
const byKeys = (keyboard: CredentialKeyboard): CredentialKeyboard => ({
  insertText: (target, text, options) => keyboard.insertText(target, text, { ...options, keys: true }),
});

/**
 * A fill whose host's `beforeSubmit` failed (`error`): the host clicks nothing. It looks once,
 * clicking nothing either, and a look that was lost or found the fields gone from the document
 * the host typed in looks again for up to the step's send wait (`awaitNewDocument`). A look that
 * finds the page sent what was typed itself, as a form that submits itself on its last input
 * does, reports `page`. Otherwise the fill reports the submit `refused`, with the failure's detail.
 */
const heldSubmit = (
  input: FillInput,
  progress: FillProgress,
  boxes: readonly number[],
  error: Error,
) =>
  Effect.gen(function* () {
    const call = submitCall(input, progress, boxes);
    const look: AutofillFillCall = call.kind === "submit" ? { ...call, look: true } : call;
    const changes = { count: 0 };
    const first = yield* fillCall(input, progress, changes)(look);
    const answered =
      Either.isLeft(first) || leftOnly(first)
        ? yield* awaitNewDocument(input, progress, look, first, sendWindow(input), changes)
        : first;
    const answer = Either.isRight(answered) ? answered.right : undefined;
    if (answer !== undefined && "pageSent" in answer)
      return filledReport(input.step, progress, "page", answer.url);
    return filledReport(input.step, progress, "refused", answer?.url ?? "", {
      ...refused("page_unavailable", "submit"),
      failureDetail: failureDetail("autofill_step_failed", {
        operation: "autofill.before_submit",
        error,
      }),
    });
  });

/** The first of the step's selectors that reaches into another frame, its `dismiss` included. */
const crossingSelector = (step: AutofillStep<FillSlot>) =>
  unsupportedSelector(step) ??
  (step.dismiss !== undefined && frameCrossing(step.dismiss) ? ("dismiss" as const) : undefined);

/** A fill whose submit's click another element caught. */
const isBlocked = (report: AutofillStepReport) =>
  report.outcome === "filled" && report.submit === "blocked";

/**
 * The fields the host typed itself and that still count as filled, which a submit it clicks again
 * checks still hold something: never a date, which the authoring library fills into the page's
 * own controls, nor a code picked from named checkboxes, which holds no value.
 */
const typedFields = (input: CallInput, progress: FillProgress) =>
  input.step.fields.flatMap((field, index) =>
    field.slot !== "date_of_birth" &&
    input.inspection.screen.fields[index]?.codeChoices === undefined &&
    progress.statuses[index] === "filled"
      ? [index]
      : [],
  );

/**
 * Clicks the step's `dismiss` when the page shows it (`dismissCode`). Before anything was typed, a
 * control the call refused, or one of the step's controls gone or moved where the host refuses it,
 * refuses the step (`dismiss_refused` for the dismiss itself); once something was typed it refuses
 * the click again instead, which the caller reports as it stands. A dismiss the page does not show,
 * whose click failed or whose answer was lost clicks nothing that sends, so the fill goes on.
 * `dismissed` says whether the call clicked it, and `emptied` whether it emptied the step's fields
 * first, as it does before a click whose submission it cancels, so what was typed must be typed
 * again; `url` is the page's address once the call ended.
 */
const dismissNotice = (
  input: CallInput,
  progress: FillProgress,
): Effect.Effect<{
  readonly dismissed: boolean;
  readonly emptied?: true;
  readonly url?: string;
  readonly refusal?: AutofillRefusal;
}> =>
  Effect.gen(function* () {
    const selector = input.step.dismiss;
    if (selector === undefined) return { dismissed: false };
    const answered = yield* fillCall(input, progress)({ kind: "dismiss", selector });
    if (Either.isLeft(answered)) return { dismissed: false };
    const answer = answered.right;
    if ("refusal" in answer) return { dismissed: false, refusal: answer.refusal };
    if (!("dismiss" in answer)) return { dismissed: false };
    if (answer.dismiss === "refused" || answer.dismiss === "ambiguous")
      return {
        dismissed: false,
        refusal: withCheck(refused("dismiss_refused", "dismiss"), "dismiss", {
          part: answer.dismiss === "refused" ? answer.part : "ambiguous_match",
          ...foundEvidence(answer.url, undefined, evidenceOrigins(input, progress)),
        }),
      };
    return {
      dismissed: answer.dismiss === "clicked",
      ...("emptied" in answer && answer.emptied === true ? { emptied: true as const } : {}),
      url: answer.url,
    };
  });

/**
 * Page code: closes a list the step's field `index`, the one the host typed last, opened over the
 * step's submit, as an email box's own suggestions do. The field opened the element at the
 * submit's centre when the field says it is expanded (`aria-expanded="true"`), names that element
 * or one around it in `aria-controls` or `aria-owns`, or when the outermost element around it that
 * does not hold the field sits in the field's form, its top edge within 8 pixels under the field.
 * Only then does the call press Escape in the field, once, and it answers `closed` when the field
 * still holds what it held, compared in the page's isolated world, which then drops its copy, and
 * the submit itself is the element at its centre again: a notice still over it, or a dialog that
 * Escape closed with the submit in it, is no closed list. Only that answer leaves the page.
 */
const closeFieldListCode = (input: CallInput, index: number) => `${autofillPageCode(
  input.page.targetId,
  input.step.popup,
)}
${locateCode}
const field = await locate(${JSON.stringify(input.step.fields[index]?.selector)}, null);
if ("error" in field) return { closed: false };
const submit = await locate(${JSON.stringify(input.step.submit)}, null, [field]);
if ("error" in submit || submit.frame !== field.frame) return { closed: false };
const read = { timeout: ${elementReadMs} };
const opened = (element, [submit]) => {
  const box = submit.getBoundingClientRect();
  const root = submit.getRootNode();
  const hit = (typeof root.elementFromPoint === "function" ? root : submit.ownerDocument)
    .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (hit === null || hit === submit || submit.contains(hit) || hit.contains(submit)) return false;
  if (element.getAttribute("aria-expanded") === "true") return true;
  const owned = [element.getAttribute("aria-controls"), element.getAttribute("aria-owns")].join(" ");
  const scope = element.getRootNode();
  if (owned.split(/\\s+/).some((id) => id !== "" && scope.getElementById?.(id)?.contains(hit) === true))
    return true;
  let cover = hit;
  while (cover.parentElement !== null && !cover.parentElement.contains(element)) cover = cover.parentElement;
  const form = element.form ?? element.closest("form");
  const under = cover.getBoundingClientRect();
  const own = element.getBoundingClientRect();
  return form !== null && form.contains(cover) && under.top >= own.top && under.top <= own.bottom + 8 &&
    under.left < own.right && under.right > own.left;
};
if (!(await field.locator.evaluate(opened, [submit.handle], read))) return { closed: false };
const key = ${JSON.stringify(`__pomerado_list_${randomUUID()}`)};
await field.locator.evaluate((element, key) => { element[key] = element.value; }, key, read, true);
await field.locator.press("Escape", read);
const unchanged = await field.locator.evaluate((element, key) => {
  const same = element.value === element[key];
  delete element[key];
  return same;
}, key, read, true);
const clear = await submit.handle.evaluate((element) => {
  const box = element.getBoundingClientRect();
  const root = element.getRootNode();
  const hit = (typeof root.elementFromPoint === "function" ? root : element.ownerDocument)
    .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return hit !== null && (hit === element || element.contains(hit));
});
return { closed: unchanged && clear };`;

/**
 * Closes a list the step's field the host typed last opened over its submit
 * (`closeFieldListCode`): true once Escape in that field closed it and the field kept its value.
 * A step with no submit or no field the host typed, or a call that failed, closes nothing. It
 * types and clicks nothing.
 */
const closeFieldList = (input: CallInput, progress: FillProgress): Effect.Effect<boolean> => {
  const index = typedFields(input, progress).at(-1);
  return index === undefined || input.step.submit === undefined
    ? Effect.succeed(false)
    : input.page.execute(closeFieldListCode(input, index), 30).pipe(
        Effect.flatMap(Schema.decodeUnknown(Schema.Struct({ closed: Schema.Boolean }))),
        Effect.map((answer) => answer.closed),
        // error-reporting-allow: typed-recovery a list the host could not close leaves the click it caught standing, as before
        Effect.orElseSucceed(() => false),
      );
};

/**
 * The step's submit, judged again, guarded and clicked once every field was typed
 * (`submitWhenEnabled`), and what became of it. `boxes` are the step's code boxes, each of which
 * must hold exactly one character before the click. A clicked submit reports where the page went
 * (`navigated`, `reportedNavigation`) only when `typed`, every value the sign-in typed on this
 * browser, is known: a click again, or a fill whose host did not say what it typed before
 * (`typedBefore`), never reports it. `clickAgain`, on a click again only, presses the submit from
 * the keyboard when another element catches its click, and clicks with no look first. A call that
 * found a typed field empty, or a code box holding other than one character, before any click asks
 * `sent` once more: a code screen may empty its field as it sends the code itself, then move on
 * with pushState, and a yes is the page's own send (`page`), with every field filled.
 */
const submitStep = (
  input: CallInput,
  progress: FillProgress,
  boxes: readonly number[],
  typed: readonly string[] | undefined,
  clickAgain = false,
  sent: Effect.Effect<boolean> = Effect.succeed(false),
) =>
  Effect.gen(function* () {
    const { step } = input;
    const clicked = yield* submitWhenEnabled(
      input,
      progress,
      submitCall(input, progress, boxes, clickAgain),
      !clickAgain,
      sent,
    );
    if (clicked._tag === "Left")
      return failedCall(progress, clicked.left, { mayMutate: hostSubmits(step), kind: "submit" });
    const answer = clicked.right;
    if ("pageSent" in answer) return filledReport(step, progress, "page", answer.url);
    if ("checked" in answer && (yield* sent))
      return filledReport(step, progress, "page", answer.url);
    if ("refusal" in answer || "checked" in answer)
      return stopped(step, progress, answer, "submit");
    if ("submission" in answer)
      return filledReport(
        step,
        progress,
        "refused",
        answer.url,
        firedRefusal(answer, guardOrigins(input)),
        true,
      );
    if (!("submit" in answer)) return refused("page_unavailable");
    if (answer.submit === "blocked")
      return {
        ...filledReport(step, progress, "blocked", answer.url),
        blockedBy: coveringElement(answer.blockedBy),
      };
    if (answer.submit === "disabled")
      return filledReport(
        step,
        progress,
        "stayed_disabled",
        answer.url,
        withCheck(refused("not_editable", "submit"), "submit_disabled", {
          waitedMs: submitEnableMs,
          ...foundEvidence(answer.url, undefined, evidenceOrigins(input, progress)),
        }),
      );
    const navigated =
      answer.submit !== "clicked" || answer.navigated === undefined || typed === undefined
        ? undefined
        : reportedNavigation({
            page: answer.navigated,
            url: answer.url,
            typed,
            trusted: [input.inspection.siteOrigin, ...input.inspection.authenticationOrigins],
          });
    return {
      ...filledReport(step, progress, answer.submit, answer.url, undefined, answer.clicked),
      ...(answer.via === undefined ? {} : { via: answer.via }),
      ...(answer.requestSent === true ? { requestSent: true as const } : {}),
      ...(navigated === undefined ? {} : { navigated }),
      ...(answer.controls === undefined ? {} : { controls: answer.controls }),
    };
  });
