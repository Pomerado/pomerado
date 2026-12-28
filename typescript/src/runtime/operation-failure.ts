import { Effect, Option, Schema } from "effect";
import { CredentialRejectedField } from "./authentication.js";
import type { SessionLoss } from "./authentication.js";
import { ChallengeFailure } from "./challenge.js";
import { CommitAlreadySent, WriteConfirmationRefused } from "./errors.js";
import type { Dispatch } from "./errors.js";
import type { BrowserActionTimeout } from "./browser-action-timeout.js";
import { DialogFailure } from "./dialogs.js";
import { ScriptInputFailure } from "./script-input.js";
import { closestFirst } from "../browser/picker-rank.js";
import { rankByWords } from "./text.js";

/** Kernel's `stderr` for a failed call: the JavaScript stack of the call's own code. */
class KernelCallStack extends Error {
  override readonly name = "KernelCallStack";
  constructor(stderr: string) {
    super("Kernel call failed");
    this.stack = stderr.slice(0, 16_384);
  }
}

/**
 * What a site's answer was when code could not use it: the destination's own status or a body
 * that did not parse. `readText` and `readJson` attach it, and `files.fetch` attaches the site's
 * 403 with the transport `files.fetch`, so the agent's result says whether the site answered and
 * how, apart from a relay or provider failure.
 */
export interface HttpAnswerFailure {
  readonly class: "destination_status" | "parsing";
  readonly request: { readonly method: string; readonly url: string };
  readonly status: number;
  readonly contentType: string;
  readonly transport: string;
  readonly bytes: number;
}

/** The most choices a refusal lists, and the longest each may be. */
export const maximumRefusalChoices = 100;
export const maximumRefusalChoiceLength = 200;

/** The longest masked label a choice from the caller's own account may have. */
const maximumMaskedChoiceLength = 64;

/**
 * A choice taken from the caller's own account, such as a saved address or card, marked as a
 * question's option is: a host that masks shows `maskedLabel`, or its own mask.
 */
export interface AccountChoice {
  readonly label: string;
  readonly accountSpecific: true;
  readonly maskedLabel?: string;
}

/** A choice's value as a refusal lists it: text, or a true/false or finite number. */
export type RefusalValue = string | number | boolean;

/** A choice a refusal lists: its value, or one taken from the caller's own account. */
export type RefusalChoice = RefusalValue | AccountChoice;

/**
 * Which input a refusal names and every choice the page offers for it, each a value the caller can
 * send back as-is in that input. A host tells the caller the choices, so the caller can pick one; a
 * host that repairs has nothing to check when the page listed them. An empty list beside the field
 * says the page offers nothing for that input.
 */
export interface InputRefusalDetail {
  readonly field?: string;
  readonly available?: readonly RefusalValue[];
  /**
   * The refusal's kind as a short token, lowercase words joined by underscores, such as a
   * refused cursor's `expired`. Never page text. A kind ending `_unverified`, such as
   * `total_unverified`, says the script stopped before sending anything because the page didn't
   * show what it must check first, such as the final charge. That is never the caller's value, so
   * a host may end it apart from the caller's input errors and check the tool. It is not for the
   * account's own state, such as an email address the site hasn't verified.
   */
  readonly kind?: string;
}

/** The detail a script passes: a choice from the caller's own account is marked (`AccountChoice`). */
export interface ScriptRefusalDetail extends Omit<InputRefusalDetail, "available"> {
  readonly available?: readonly RefusalChoice[];
}

/** A refusal's kind: lowercase words joined by underscores. */
const refusalKindPattern = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;
const maximumRefusalKindLength = 40;

/**
 * A choice as a host may carry it, bounded: a true/false or finite number choice as itself, and
 * one marked from the caller's own account with its label and masked label, a masked label longer
 * than a question's left out. None for any other.
 */
const boundedChoice = (choice: unknown): RefusalChoice | undefined => {
  if (typeof choice === "boolean" || (typeof choice === "number" && Number.isFinite(choice)))
    return choice;
  if (typeof choice === "string")
    return choice.trim() === "" ? undefined : choice.slice(0, maximumRefusalChoiceLength);
  if (typeof choice !== "object" || choice === null) return undefined;
  const label: unknown = Reflect.get(choice, "label");
  const masked: unknown = Reflect.get(choice, "maskedLabel");
  return Reflect.get(choice, "accountSpecific") !== true ||
    typeof label !== "string" ||
    label.trim() === ""
    ? undefined
    : {
        label: label.slice(0, maximumRefusalChoiceLength),
        accountSpecific: true,
        ...(typeof masked === "string" &&
        masked.trim() !== "" &&
        masked.length <= maximumMaskedChoiceLength
          ? { maskedLabel: masked }
          : {}),
      };
};

/** Every choice a detail lists, each bounded (`boundedChoice`). */
const givenChoices = (detail: unknown) => {
  const available: unknown =
    typeof detail === "object" && detail !== null ? Reflect.get(detail, "available") : undefined;
  return Array.isArray(available)
    ? available.map(boundedChoice).filter((choice) => choice !== undefined)
    : [];
};

/** Up to the most choices a detail lists, each bounded (`boundedChoice`). */
const boundedChoices = (detail: unknown) => givenChoices(detail).slice(0, maximumRefusalChoices);

/**
 * A choice as anyone but the account's owner reads it: one from the account by its masked label,
 * or by its place in the list without one.
 */
const publicChoice = (choice: RefusalChoice, index: number) =>
  typeof choice === "object" ? (choice.maskedLabel ?? `Saved option ${index + 1}`) : choice;

/**
 * The detail as a host may carry it: a bounded field name and up to the most choices, each bounded,
 * a true/false or finite number choice as itself, and one from the caller's own account as its
 * masked label, or "Saved option N" by its place without one, or with `fullLabels`, for a host that
 * shows the account's own entries, as its label.
 */
export const boundedRefusalDetail = (
  detail: unknown,
  { fullLabels = false }: { readonly fullLabels?: boolean } = {},
): InputRefusalDetail => {
  if (typeof detail !== "object" || detail === null) return {};
  const field: unknown = Reflect.get(detail, "field");
  const kind: unknown = Reflect.get(detail, "kind");
  const choices = boundedChoices(detail).map((choice, index) =>
    fullLabels && typeof choice === "object" ? choice.label : publicChoice(choice, index),
  );
  return {
    ...(typeof field === "string" && field.trim() !== ""
      ? { field: field.slice(0, maximumRefusalChoiceLength) }
      : {}),
    ...(choices.length > 0 ? { available: choices } : {}),
    ...(typeof kind === "string" &&
    kind.length <= maximumRefusalKindLength &&
    refusalKindPattern.test(kind)
      ? { kind }
      : {}),
  };
};

/** Whether a refusal's detail lists no choice at all: an array with no entries, not a missing one. */
const offersNone = (detail: unknown) => {
  const available: unknown =
    typeof detail === "object" && detail !== null ? Reflect.get(detail, "available") : undefined;
  return Array.isArray(available) && available.length === 0;
};

/**
 * The site refused a caller's value, such as a past date or an unknown airport code. It is the
 * caller's to correct, so the run fails as `InvalidInput`. Scripts throw it as
 * `errors.InvalidInput`, never for a page or control that changed, except for a secret field no
 * question may ask, such as a card number, that a step's first click showed without saving
 * anything (`blockingRequiredFields` with `unaskable: true`). When the value is not among the
 * choices the page offers, the script names the input and lists them:
 * `new errors.InvalidInput(message, { field: "size", available: ["One Size"] })`. The caller then
 * picks one of them, so nothing asks it for a replacement. A choice taken from the caller's own
 * account, such as a saved address or card, is marked as a question's option is
 * (`AccountChoice`): the error keeps it so a host masks it. A message that starts
 * "Caller input error:" marks an obvious refusal: the input alone breaks a rule of the task,
 * checked before any site action, or the page refused the value in its own words, which the
 * message quotes. A host may end such a run at once, with no repair and no question. An empty
 * list beside the field, `{ field, available: [] }`, says the page offers nothing for that input:
 * the error keeps it, though `boundedRefusalDetail` and the local host carry none. A refusal
 * without choices, of a free-form value the page lists no options for, may be checked by a host
 * that repairs, which asks the caller only when its check leaves real doubt.
 */
class InputRejected extends Error {
  override readonly name = "InvalidInput";
  readonly _tag = "InvalidInput";
  readonly field?: string;
  readonly available?: readonly RefusalChoice[];
  readonly kind?: string;
  constructor(message: string, detail?: ScriptRefusalDetail) {
    super(message.slice(0, 4096));
    const bounded = boundedRefusalDetail(detail);
    const given = givenChoices(detail);
    const choices = given.slice(0, maximumRefusalChoices);
    if (bounded.field !== undefined) this.field = bounded.field;
    if (choices.length > 0) this.available = choices;
    else if (bounded.field !== undefined && offersNone(detail)) this.available = [];
    if (bounded.kind !== undefined) this.kind = bounded.kind;
    if (given.length > choices.length) wholeLists.set(this, given);
  }
}

/** A refusal's every choice, kept only while it lists more than the most it keeps. */
const wholeLists = new WeakMap<InputRejected, readonly RefusalChoice[]>();

/**
 * A refusal given more choices than it keeps with them again, those closest to the caller's value
 * for the input it names first, by `closestFirst` with `rankByWords`, then cut to the most it
 * lists, so a choice near that value past the first 100 the tool listed still reaches the caller.
 * The value is the caller's top-level input the refusal's `field` names, when it is text. The
 * runner calls it with the run's input when the run fails; any other error stays as it is.
 */
export const closestRefusal = <E>(error: E, input: unknown): E => {
  const whole = error instanceof InputRejected ? wholeLists.get(error) : undefined;
  const field = error instanceof InputRejected ? error.field : undefined;
  const value: unknown =
    field !== undefined && typeof input === "object" && input !== null
      ? Reflect.get(input, field)
      : undefined;
  if (whole === undefined || typeof value !== "string") return error;
  const byText = new Map<string, RefusalChoice[]>();
  for (const choice of whole) {
    const text = typeof choice === "object" ? choice.label : String(choice);
    const same = byText.get(text);
    if (same === undefined) byText.set(text, [choice]);
    else same.push(choice);
  }
  const ranked = closestFirst([...byText.keys()], value, rankByWords);
  Reflect.set(
    error as object,
    "available",
    ranked.flatMap((text) => byText.get(text) ?? []).slice(0, maximumRefusalChoices),
  );
  return error;
};

/** The longest site message an unapplied input's detail may carry. */
export const maximumSiteMessageLength = 1000;

/**
 * An input the caller supplied that the page did not apply: the input's name, the caller's
 * value, what the page committed instead when it showed one, the tool's step that failed, and
 * the page's own words when it showed an error.
 */
export interface InputNotAppliedDetail {
  readonly field: string;
  readonly requested: string;
  readonly applied?: string;
  readonly step: string;
  readonly siteMessage?: string;
}

/** A part's text, a finite number such as a numeric ZIP code included. */
const boundedText = (value: unknown, limit: number) => {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  return typeof text === "string" && text.trim() !== "" ? text.trim().slice(0, limit) : undefined;
};

/**
 * The detail as a host may carry it, each part bounded; undefined when it lacks the field, the
 * requested value or the step.
 */
export const boundedInputDetail = (detail: unknown): InputNotAppliedDetail | undefined => {
  if (typeof detail !== "object" || detail === null) return undefined;
  const at = (key: string, limit = maximumRefusalChoiceLength) =>
    boundedText(Reflect.get(detail, key), limit);
  const [field, requested, applied, step, siteMessage] = [
    at("field"),
    at("requested"),
    at("applied"),
    at("step"),
    at("siteMessage", maximumSiteMessageLength),
  ];
  if (field === undefined || requested === undefined || step === undefined) return undefined;
  return {
    field,
    requested,
    ...(applied === undefined ? {} : { applied }),
    step,
    ...(siteMessage === undefined ? {} : { siteMessage }),
  };
};

/**
 * The page did not apply a valid value the caller supplied, such as a location, store, filter,
 * sort or date it ignored or reset, after the tool's bounded retries. The run fails rather than
 * return results computed without the caller's value. Scripts throw it as
 * `errors.InputNotApplied`, after reading the page's committed value back:
 * `new errors.InputNotApplied(message, { field: "sort", requested: input.sort, applied, step:
 * "apply_sort", siteMessage })`. `applied` is what the page kept, when it shows one;
 * `siteMessage` is the page's own error, when it showed one. A value the site does not offer is
 * the caller's to correct: that is `InvalidInput` with the values it offers. Pass the detail, so
 * the run names the value; a throw with a message alone is deprecated and leaves `unapplied` unset.
 * `errors.LocationNotApplied` is a deprecated alias of this class, kept for published tools.
 */
class InputUnapplied extends Error {
  override readonly name = "InputNotApplied";
  readonly _tag = "InputNotApplied";
  readonly unapplied?: InputNotAppliedDetail;
  constructor(message: string, detail: InputNotAppliedDetail);
  /** @deprecated Pass the detail, so the run names the value the page did not apply. */
  constructor(message: string, detail?: InputNotAppliedDetail);
  constructor(message: string, detail?: InputNotAppliedDetail) {
    super(message.slice(0, 4096));
    const bounded = boundedInputDetail(detail);
    if (bounded !== undefined) this.unapplied = bounded;
  }
}

/** What a `HandoffStateChanged` says when its script gives no words of its own. */
export const handoffStateChangedMessage =
  "The page changed while a person had the browser, so the tool stopped without acting further.";

/**
 * After a browser hand-off, the page is neither the step the script handed over nor a result it
 * can read, such as the site's confirmation, so the run stops without acting further. Scripts
 * throw it as `errors.HandoffStateChanged`, with their own short message or none; it never quotes
 * page text. The run fails as `handoff_state_changed`, and a write whose hand-off may have
 * submitted it reports a possible commit, since the journal marks its commit steps sent before
 * the hand-off opens.
 */
export class HandoffStateChanged extends Error {
  override readonly name = "HandoffStateChanged";
  readonly _tag = "HandoffStateChanged";
  constructor(message: string = handoffStateChangedMessage) {
    super((message.trim() === "" ? handoffStateChangedMessage : message).slice(0, 4096));
  }
}

/**
 * The site's own answer says it is limiting requests, so the run stops on the site's limit rather
 * than as the tool's failure. Scripts throw it as `errors.SiteRateLimited`, with the site's
 * wording as the message. A host may end the run as the site's limit, with no repair.
 */
export class SiteRateLimited extends Error {
  override readonly name = "SiteRateLimited";
  readonly _tag = "SiteRateLimited";
  constructor(message: string) {
    super(message.slice(0, 4096));
  }
}

/**
 * An HTTP version's stop when the site won't do this input over HTTP, so only the browser version
 * can, with a short reason why. HTTP versions throw it as `operationErrors.BrowserNeeded`. A host
 * runs its browser version instead, as a fallback, and counts no failure of the HTTP version.
 */
export class BrowserNeeded extends Error {
  override readonly name = "BrowserNeeded";
  readonly _tag = "BrowserNeeded";
  constructor(reason: string) {
    super(reason.slice(0, 4096));
  }
}

/** A site refused a sign-in value; its field kind contains no credential or page text. */
export class CredentialsRejected extends Error {
  override readonly name = "CredentialsRejected";
  readonly _tag = "CredentialsRejected";
  readonly field: CredentialRejectedField;
  constructor(field: CredentialRejectedField) {
    super("Sign-in credential rejected");
    this.field = field;
    if (Option.isNone(Schema.decodeUnknownOption(CredentialRejectedField)(field)))
      throw new TypeError("Unknown sign-in field");
  }
}

/**
 * A Kernel script's own failure: a call returned `success: false`, or the page was not in the
 * state the script needs. `dispatch` says whether a website write may have gone out. A failed
 * call's `stderr` becomes the cause, so its stack reaches the failure detail. `sessionLoss` is set
 * by the runtime when the host could not sign the page in again (`ensureSignedIn`).
 */
export class OperationFailure extends Error {
  override readonly name = "OperationFailure";
  readonly _tag = "OperationFailure";
  readonly dispatch: Dispatch;
  readonly http?: HttpAnswerFailure;
  readonly sessionLoss?: SessionLoss;
  constructor(
    message: string,
    options: {
      readonly dispatch?: Dispatch;
      readonly cause?: unknown;
      readonly stderr?: string | undefined;
      readonly http?: HttpAnswerFailure;
      readonly sessionLoss?: SessionLoss;
    } = {},
  ) {
    const cause =
      options.cause ?? (options.stderr ? new KernelCallStack(options.stderr) : undefined);
    super(message.slice(0, 4096), cause === undefined ? {} : { cause });
    this.dispatch = options.dispatch ?? "unknown";
    if (options.http !== undefined) this.http = options.http;
    if (options.sessionLoss !== undefined) this.sessionLoss = options.sessionLoss;
  }
}

/** Preserve the cause and dispatch when a script fails outside its declared errors. */
const unexpectedScriptFailure = (error: unknown, dispatch: Dispatch) =>
  new OperationFailure(
    Effect.isEffect(error)
      ? "This browser script returned an Effect instead of its output, so the Effect never ran"
      : error instanceof Error
        ? error.message
        : String(error),
    { cause: error, dispatch },
  );

/** Typed failures a Kernel script's run may end with, as the runner reports them. */
export type ScriptFailure =
  | OperationFailure
  | InputRejected
  | InputUnapplied
  | HandoffStateChanged
  | SiteRateLimited
  | CredentialsRejected
  | BrowserActionTimeout
  | ChallengeFailure
  | DialogFailure
  | ScriptInputFailure
  | WriteConfirmationRefused
  | CommitAlreadySent;

const passThrough = (error: unknown): error is ScriptFailure =>
  error instanceof OperationFailure ||
  error instanceof InputRejected ||
  error instanceof InputUnapplied ||
  error instanceof HandoffStateChanged ||
  error instanceof SiteRateLimited ||
  error instanceof CredentialsRejected ||
  error instanceof ChallengeFailure ||
  error instanceof DialogFailure ||
  error instanceof ScriptInputFailure ||
  error instanceof WriteConfirmationRefused ||
  error instanceof CommitAlreadySent;

/** A throw that is not one of the script's typed errors becomes an `OperationFailure`. */
export const scriptFailure = (
  error: unknown,
  diagnose?: (error: unknown, dispatch: Dispatch) => OperationFailure,
  dispatch: Dispatch = "unknown",
): ScriptFailure =>
  passThrough(error)
    ? error
    : diagnose !== undefined
      ? diagnose(error, dispatch)
      : unexpectedScriptFailure(error, dispatch);

/**
 * The typed errors a Kernel script may throw, its context's `errors`. Each is a class, so construct
 * it with `new`: `throw new errors.OperationFailure(String(answer.error), { stderr: answer.stderr })`.
 * `ChallengeFailure` comes only from `waitPastChallenge`.
 */
export const operationErrors = {
  OperationFailure,
  ChallengeFailure,
  InvalidInput: InputRejected,
  InputNotApplied: InputUnapplied,
  /** Deprecated: the same class as `InputNotApplied`, kept so published tools that throw it still run. */
  LocationNotApplied: InputUnapplied,
  CredentialsRejected,
  HandoffStateChanged,
  SiteRateLimited,
  BrowserNeeded,
} as const;
