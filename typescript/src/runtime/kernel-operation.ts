import { BrowserActionTimeout, nativeActionTimeout } from "./browser-action-timeout.js";
import { Effect, Either, Schema } from "effect";
import type { Context } from "effect";
import { DialogChoice, DialogFailure, DialogType } from "./dialogs.js";
import { ChallengeFailure, challengeSolverWaitMs } from "./challenge.js";
import { handsOff } from "./input-request.js";
import { ScriptInput, ScriptInputFailure } from "./script-input.js";
import type {
  AskSpecOf,
  ScriptAnswer,
  ScriptAnswerOf,
  ScriptQuestionDeclarations,
} from "./script-input.js";
import type { EffectJournal, NotCommittedOptions, WriteConfirmation } from "./context.js";
import { timeoutDefaults, type Deadline } from "./deadline.js";
import { CommitAlreadySent, WriteConfirmationRefused, type Dispatch } from "./errors.js";
import type { ReadDeclaration, WriteDeclaration } from "./operation.js";
import { kernelTimeoutSec } from "./kernel-execute-client.js";
import type { KernelExecuteClient } from "./kernel-execute-client.js";
import { inspectSignInRejection } from "./sign-in-rejection.js";
import { typeExtensions } from "./file-types.js";
import {
  downloadUrlMaxLength,
  FileField,
  FileRefused,
  ScreenshotTarget,
  SiteFileLimits,
  type FileChannel,
  type FileRefusalReason,
  type ScriptFiles,
} from "./files.js";
import type { SignInRejectionMarker } from "./sign-in-rejection.js";
import type { ListHost } from "./list-host.js";
import {
  ScriptCardApprovalAnswer,
  ScriptCardApprovalRequest,
  ScriptCardFillAnswer,
  ScriptCardFillRequest,
} from "./script-card-fill.js";
import {
  closestRefusal,
  CredentialsRejected,
  OperationFailure,
  operationErrors,
  scriptFailure,
  type ScriptFailure,
} from "./operation-failure.js";

export { OperationFailure, operationErrors };

/** Longest dialog message the host is sent. */
export const dialogMessageLimit = 16_384;

/**
 * A native dialog a call left open on Kernel's page, as the script reports it to the host.
 * `step` is the script's name for the step that raised it, the same on every run, and `url` is
 * the page's URL when it showed.
 */
export const DialogReport = Schema.Struct({
  step: Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]{1,100}$/)),
  type: DialogType,
  message: Schema.String,
  url: Schema.String.pipe(Schema.maxLength(8_192)),
});
export type DialogReport = typeof DialogReport.Type;

/** The host's side of a dialog decision, over the sandbox channel. */
export type DialogDecider = (
  request: DialogReport & { readonly interactionId: string },
) => Effect.Effect<DialogChoice, DialogFailure>;

/** Runs a host exchange and throws its own typed failure, not Effect's wrapper. */
const settle = async <A, E extends Error>(effect: Effect.Effect<A, E>): Promise<A> => {
  const outcome = await Effect.runPromise(Effect.either(effect));
  if (Either.isLeft(outcome)) throw outcome.left;
  return outcome.right;
};

export { kernelTimeoutSec } from "./kernel-execute-client.js";
export type { KernelExecuteClient } from "./kernel-execute-client.js";

/**
 * What a Kernel script receives. Its browser work is its own calls to
 * `kernel.browsers.playwright.execute(sessionId, { code, timeout_sec })`; each call's code is plain
 * Playwright code that Kernel runs on its own `page`, with outside values written into it.
 */
/**
 * The context's `ask`, typed by the contract's declared questions: `ask("id")` returns that
 * answer, `ask(["a", "b"])` and `ask({ seat: { options }, code: {} })` return one per id.
 */
export interface ScriptAsk<Questions extends ScriptQuestionDeclarations> {
  <Id extends keyof Questions & string>(id: Id): Promise<ScriptAnswerOf<Questions[Id]>>;
  <const Ids extends ReadonlyArray<keyof Questions & string>>(
    ids: Ids,
  ): Promise<{ readonly [Id in Ids[number]]: ScriptAnswerOf<Questions[Id]> }>;
  <Id extends keyof Questions & string>(questions: {
    readonly [Asked in Id]: AskSpecOf<Questions[Asked]>;
  }): Promise<{ readonly [Asked in Id]: ScriptAnswerOf<Questions[Asked]> }>;
}

/** The ids `Questions` declares as browser hand-offs; any id when the declarations aren't known. */
export type HandOffId<Questions extends ScriptQuestionDeclarations> = string extends keyof Questions
  ? string
  : {
      [Id in keyof Questions & string]: Questions[Id] extends { readonly type: "browser_handoff" }
        ? Id
        : never;
    }[keyof Questions & string];

/**
 * The context's `handOff`: asks one declared `browser_handoff` question and resolves once the
 * person marked the step done.
 */
export type ScriptHandOff<Questions extends ScriptQuestionDeclarations> = <
  Id extends HandOffId<Questions>,
>(
  id: Id,
) => Promise<void>;

/**
 * The context's `askOne`: asks one question through `ask` and returns that answer itself, so
 * `askOne("seat", { options })` gives what `(await ask({ seat: { options } })).seat` does.
 */
export type ScriptAskOne<Questions extends ScriptQuestionDeclarations> = <
  Id extends keyof Questions & string,
>(
  id: Id,
  question?: AskSpecOf<Questions[Id]>,
) => Promise<ScriptAnswerOf<Questions[Id]>>;

/** A spending cap: a decimal amount and its currency code. */
interface SpendingCap {
  readonly amount: string;
  readonly currency: string;
}

export interface KernelOperationContext<
  Input,
  Questions extends ScriptQuestionDeclarations = ScriptQuestionDeclarations,
> {
  /** Kernel's SDK client, `new Kernel({ maxRetries: 0 })` with the sandbox's `KERNEL_API_KEY`. */
  readonly kernel: KernelExecuteClient;
  /** The job's own browser. Every call uses this session and no other. */
  readonly sessionId: string;
  /** The site's primary origin from the host's plan. Code never embeds the site hostname. */
  readonly siteOrigin: string | undefined;
  /**
   * The site's registrable domain, which the host computed from `siteOrigin` with the public
   * suffix list, private suffixes included: every https host equal to it or ending in "." plus it
   * is the site. Undefined when the site has none (an IP address, localhost, a bare suffix) or no
   * live browser; then only `siteOrigin` itself is the site. Never derive it from `siteOrigin`.
   */
  readonly siteDomain: string | undefined;
  /**
   * The IANA zone the job's browser runs in, such as `America/New_York`, as the host set or read
   * it: the zone a page writes the times it computes from a timestamp in, which can differ from
   * the caller's and the script's own. Undefined when the host knows none.
   */
  readonly browserTimeZone: string | undefined;
  readonly input: Input;
  /**
   * Asks the host to decide a native dialog a call left open. Kernel keeps a dialog open between
   * calls, and the deadline pauses while the host decides. The raising call keeps the dialog and
   * returns what it showed, without awaiting the action that raised it:
   *
   *     const shown = new Promise((resolve) => page.once("dialog", (dialog) => {
   *       page.heldDialog = dialog;
   *       resolve({ type: dialog.type(), message: dialog.message(), url: page.url() });
   *     }));
   *     void page.click("#delete").catch(() => {});
   *     return await shown;
   *
   * The script passes that with its step name, and the next call applies the choice with
   * `await page.heldDialog.accept(promptText)` or `await page.heldDialog.dismiss()`.
   */
  readonly decideDialog: (report: DialogReport) => Promise<DialogChoice>;
  /**
   * Asks the job's caller between two calls: a choice only the page offers now (its options
   * passed here), a code the site just sent, or anything else only the caller knows. Each id is
   * declared with its type and prompt in the contract's `questions`. The browser stays open and
   * the deadline pauses while the caller decides; the next call gets the answers written into
   * its code. It throws `ScriptInputFailure` when no usable answer comes, such as `NoResponse`.
   */
  readonly ask: ScriptAsk<Questions>;
  /** Asks one declared question and returns its answer itself, not one answer per id. */
  readonly askOne: ScriptAskOne<Questions>;
  /**
   * Hands the live browser to a person at a step the build's request named, such as reviewing the
   * filled form before it is submitted, and resolves once they mark it done. The id is a declared
   * `browser_handoff` question, asked alone; another id throws `ScriptInputFailure` `Undeclared`.
   * The browser stays open and the deadline pauses while the person works, up to 30 minutes, and
   * no answer by then throws `NoResponse`. A host that cannot show the browser to a person throws
   * `Unavailable`. The person may change anything on the page, so read it again before acting:
   * the same step still waiting, a result such as the site's confirmation, or neither, which is
   * `errors.HandoffStateChanged`. In a write, every declared commit step not yet confirmed reads
   * sent once the host opens the hand-off, since the person may submit it; a hand-off the host
   * refused before showing it marks nothing. Afterwards read the confirmation and call
   * `verified()`, or, when the same form still waits unsubmitted, call `notCommitted(name)` for
   * each step the person did not send, then enter it as usual.
   */
  readonly handOff: ScriptHandOff<Questions>;
  /**
   * Fills the caller's payment method into the card fields of the site's own checkout, on a host
   * that fills the card from a payment method. Pass each field's own selector, even inside a
   * payment processor's frame, with its slot (card_number, card_expiry, card_cvc, or one of the
   * payer's billing details the host fills from the payer's billing profile: billing_postal_code,
   * cardholder_name, cardholder_given_name, cardholder_family_name, billing_address_line1,
   * billing_address_line2, billing_city, billing_region, billing_country (its two-letter code),
   * billing_country_name, billing_email or billing_phone), each slot once, at least one a part of
   * the card, and the order total the checkout shows, or, when it asks for the card before a final total,
   * the caller's limit or the amount it shows so far (caller-input skill). An expiry split into a
   * month and a year field takes card_expiry_month and card_expiry_year in place of card_expiry:
   * the host fills the month as two digits and the year as four. A billing country, region or
   * postal code field may be a native select: the host chooses the one option that names the
   * payer's detail, a country only among countries and a region only among its country's regions,
   * and fails the field when no one option does. The host fills only when the page's top document
   * is on this site and each field is on the site or in a frame on an allowlisted payment
   * processor's origin. It clicks nothing: submit the payment in the same step's calls right
   * after it, under the write's commit rules. It returns `outcome: "filled"` with each field's
   * part and status, and throws `OperationFailure`, with no value in it, when it filled nothing
   * or not every field. After a purchase confirm whose order named the card `site_saved_code`,
   * name only card_cvc, with `savedCard`, the saved card's last four and any brand as the page
   * shows them: the host types that card's security code from the payment method only when the saved
   * card is that payment method.
   */
  readonly fillCard: (step: ScriptCardFillRequest) => Promise<{
    readonly outcome: "filled";
    readonly fields: readonly { readonly slot: string; readonly status: string }[];
  }>;
  /**
   * Gets the cardholder's approval of the payment a later `fillCard` makes, before the step that
   * starts the site's timed hold, such as choosing a slot whose checkout holds a table for a few
   * minutes, on a host that fills the card from a payment method. Pass the total that `fillCard`
   * will pass, the amount due now the page shows before that step (0 for a card the site only
   * holds), right after the caller's yes to the purchase's final confirm with that total. The host
   * asks the cardholder now, and clicks and types nothing. Then choose the slot, read the
   * checkout, and call `fillCard` with the same total and press pay, in the same step: a fill on
   * this site with that total uses the approval without asking again while it lasts, 30 minutes,
   * also after the hold lapsed and the same slot was chosen again. It returns `{ approved: true }`,
   * or `{ approved: false, asksAtFill: true }` when the host approved nothing ahead, such as for a
   * card it can approve only at the fill: go on the same way, since the fill then gets any approval
   * the card needs, asking the cardholder there. It throws
   * `OperationFailure`, with nothing charged, when the cardholder declined or let the approval
   * lapse, or the host refused the total.
   */
  readonly approveCard: (
    request: ScriptCardApprovalRequest,
  ) => Promise<{ readonly approved: true } | { readonly approved: false; readonly asksAtFill: true }>;
  /**
   * True when the host fills the card from a payment method but this run has none: its
   * `approveCard` and `fillCard` then stop the run with nothing charged, and the host tells the
   * caller what to send. False on any other run, and on a host that fills no payment method.
   */
  readonly noPaymentMethod: boolean;
  /**
   * The most the run may spend, as its caller set it, on a host that holds a paying run's purchase
   * to it; undefined otherwise. Read-only.
   */
  readonly spendingCap: SpendingCap | undefined;
  /**
   * One runtime-written call that waits up to 30 s for Kernel's solver to clear a bot challenge,
   * polling `ready`, a code body that returns true once the page is usable. It throws
   * `ChallengeFailure` with the time waited when the challenge stays, so the host can climb.
   */
  readonly waitPastChallenge: (options: { readonly ready: string }) => Promise<void>;
  /**
   * Marks the run's write as landed, once a call has confirmed it from the site: its commit
   * request's 2xx or 3xx response with no error in its body or on the page after it, the
   * confirmation the page shows after the click for this submission (a reference number, or a
   * success message or toast with no error on the page), or the saved record. Call `verified()`
   * with no argument just before returning. A later execute call makes the effect possible again.
   * Never call it for a missing confirmation. An offline run ignores it. The run
   * reports a read-back, and a write declared `unverifiable` throws `WriteConfirmationRefused`,
   * since its declaration says there is none. `{ confirmation: "message" }` stays accepted for
   * revisions published before writes stopped passing it.
   */
  readonly verified: (options?: { readonly confirmation?: WriteConfirmation }) => void;
  /**
   * Marks the write's named commit step, one of its contract's `write.commits`, as sent. Call it
   * right before the execute call whose code can send that step, such as the click on Place
   * order. The mark reads `sent` from then on, even if the call fails, because the site may
   * already have the request. An offline run ignores it. During maintenance, a step the original
   * confirmed, or sent without this run's read-back finding it missing, throws `CommitAlreadySent`
   * before its execute call. Once the caller answered a question that passes `order`, a step in
   * `write.settings` not sent by then throws `OperationFailure` before its mark.
   */
  readonly enteringCommit: (name: string) => void;
  /**
   * Marks the named commit step unsent again, once the page proved that its click saved nothing:
   * `blockingRequiredFields` returned the fields that stopped it, so the same step still shows,
   * every field it flagged is a required one that appeared with the click and is left empty, and
   * no confirmation showed. Call it right then, before asking for those fields, so a run that
   * ends on the question, unanswered or declined, reports the step unsent. Then fill them, check
   * the step again, and call `enteringCommit` right before the click once more. A script that
   * calls it only after the answers, right before `enteringCommit`, still works, with the step
   * reading sent until then.
   * When `blockingRequiredFields(scope, before, { unaskable: true })` returned
   * `{ unaskable: true, labels }` instead after the step's first click, the click saved nothing
   * but no question may ask those fields, such as a card number: call it, then throw
   * `InvalidInput` naming them, and never click again.
   * It also fits a click the site's own answer refused as a whole with nothing created, such as a
   * commit response that reports an expired quote and returns no record: call it with
   * `{ siteRefused: true }`, then return the refusal, or refresh the quote, check it again and
   * enter the step for one more click. Pass `siteRefused` only for such a refusal. The page's own
   * refusal of that write counts, and so does an answer with an error that is not a server error
   * when a fresh read of the same view the script read before the mark shows each field whose sent
   * value differs from that read unchanged, but only to end the run; a timeout, silence or a
   * missing element never does.
   * When the page flags fields or shows a validation message after the click, call
   * `blockingRequiredFields` first; when it returns `null` and the same form shows again, still
   * holding the values the step filled, with no next page or confirmation, the site refused the
   * save as a whole. A host may
   * refuse to let a step be entered again when its click had neither that refusal nor
   * `blockingRequiredFields`' fields.
   * After a browser hand-off (`handOff`), which marks every declared step still unsent as sent, it
   * puts back a step the person did not send: call it when the page shows the same form still
   * waiting to be submitted, with no confirmation, before entering that step yourself.
   * It works once per step in a run, and only for a step in the contract's `write.commits` when it
   * declares any: a second call for the same step, another name, a step this run did not enter
   * from unsent, or one confirmed since throws `CommitAlreadySent`, which ends the run with the
   * step still sent. An offline run ignores it.
   */
  readonly notCommitted: (name: string, options?: NotCommittedOptions) => void;
  /** Time left before the operation's deadline, for choosing `timeout_sec`. */
  readonly remainingMs: () => number;
  /** Inspect a value-free marker on the authorized page; throw only when it is visible. */
  readonly rejectedSignIn: (options: SignInRejectionMarker) => Promise<void>;
  /**
   * Asks the host to make sure the page is still signed in, after a full page load that may have
   * lost the session. The host checks its signed-in marker on the current page without moving it,
   * and signs in again only when the page is signed out: `signedInAgain` says it did, so the script
   * opens the page it was on again. The runtime already calls it once before the script runs. The
   * deadline pauses while the host works, and every other browser call the script makes meanwhile
   * waits until it is done; a call while one is under way joins it. A run with no sign-in, or an
   * offline run, gets `{ signedInAgain: false }`. When the host cannot sign in again it throws
   * `OperationFailure` with `sessionLoss: "session_not_kept"`; a value the site refused throws
   * `CredentialsRejected`. Never call it between a write's commit and its read-back.
   */
  readonly ensureSignedIn: () => Promise<{ readonly signedInAgain: boolean }>;
  /**
   * The run's files: `place` puts a caller's file into a file input on the site, `collect` captures
   * a download the page starts, `collectAll` every download a trigger starts, `fetch` a file at an
   * address the page can read, `screenshot` a picture of the page and `pdf` the page as a PDF. The
   * bytes stay with the host. A run without the host's file service, such as an offline run, throws
   * `OperationFailure` on each.
   */
  readonly files: ScriptFiles;
  readonly errors: typeof operationErrors;
}

export interface KernelOperation<Input, EncodedInput, Output, EncodedOutput> {
  readonly kind: "kernel";
  readonly name: string;
  readonly input: Schema.Schema<Input, EncodedInput>;
  readonly output: Schema.Schema<Output, EncodedOutput>;
  /** The questions `ask` may put to the caller during a run, by id. */
  readonly questions?: ScriptQuestionDeclarations;
  /** Present on every write script. */
  readonly write?: WriteDeclaration;
  /** Only on a read script, never beside `write`. */
  readonly read?: ReadDeclaration;
  readonly run: (context: KernelOperationContext<Input>) => Promise<Output>;
}

const WaitResult = Schema.Struct({ cleared: Schema.Boolean, waitedMs: Schema.Number });

/**
 * The solver wait as one call on Kernel's page, polling the script's own readiness check. A host
 * may hold a call's page actions back, as one does while it loads the site's start page first; the
 * errors of held actions carry `Symbol.for("pomerado.callHeld")`, and the wait ends on one at once
 * rather than checking again until its limit, so the host can answer the call held.
 */
const waitPastChallengeCode = (ready: string, limitMs: number) =>
  `const started = Date.now();
const ready = async () => {
${ready}
};
while (true) {
  try { if (await ready()) return { cleared: true, waitedMs: Date.now() - started }; } catch (error) { if (error?.[Symbol.for("pomerado.callHeld")] === true) throw error; }
  if (Date.now() - started >= ${limitMs}) return { cleared: false, waitedMs: Date.now() - started };
  await new Promise((resolve) => setTimeout(resolve, 250));
}`;

type Declared = ScriptQuestionDeclarations[string];

/** The declared question an ask of exactly one id puts, if it is a browser hand-off. */
const handOffAsked = (
  questions: ScriptQuestionDeclarations | undefined,
  input: Parameters<Context.Tag.Service<ScriptInput>["ask"]>[0],
): string | undefined => {
  const ids =
    typeof input === "string" ? [input] : Array.isArray(input) ? input : Object.keys(input);
  const [id] = ids;
  if (ids.length !== 1 || id === undefined || questions === undefined) return undefined;
  const declaration: unknown = Object.hasOwn(questions, id) ? questions[id] : undefined;
  return handsOff({ [id]: declaration }) ? id : undefined;
};

/**
 * Once a write's browser is handed to a person, who may submit it: every declared commit step
 * still unsent reads sent, entered from unsent, so the script may put back with `notCommitted`
 * one the person left unsubmitted. A confirmed step stays confirmed, and a step maintenance
 * settled stays as it is. A write that declares no steps marks a possible dispatch, unless it
 * already recorded its confirmation, which then stands as a confirmed step does.
 */
const markHandOff = (journal: EffectJournal | undefined, write: WriteDeclaration | undefined) => {
  if (journal === undefined || write === undefined) return;
  const declared: unknown = write.commits;
  const names = Array.isArray(declared)
    ? declared.filter((name): name is string => typeof name === "string")
    : [];
  if (names.length === 0) {
    if (Effect.runSync(journal.confirmation) === undefined)
      Effect.runSync(journal.enteringDispatch);
    return;
  }
  const marks = Effect.runSync(journal.commits);
  for (const name of names)
    if ((marks.find((mark) => mark.name === name)?.state ?? "not_sent") === "not_sent")
      Effect.runSync(Effect.ignore(journal.enteringCommit(name)));
};

/**
 * Failures after which a hand-off may have been shown to the person: it went unanswered, or the
 * caller's access ended while it waited. Any other failure means the host could not show it, or
 * says so by calling `opened` first.
 */
const shownBefore: ReadonlySet<string> = new Set(["NoResponse", "Unauthorized"]);

/**
 * The context's `ask` over the runner's script input. The runtime checks every id and option
 * against the contract's declarations; the declared types only guide the script's author. A
 * browser hand-off marks a write's commit steps sent (`markHandOff`) once the host opens it, and,
 * for a host that never says so, once the person answers or the request ends unanswered. A
 * hand-off the host refused before showing it marks nothing.
 */
const scriptAsk = (
  scriptInput: Context.Tag.Service<ScriptInput> | undefined,
  handingOff: {
    readonly questions?: ScriptQuestionDeclarations;
    readonly journal?: EffectJournal;
    readonly write?: WriteDeclaration;
  } = {},
): ScriptAsk<ScriptQuestionDeclarations> => {
  function ask(id: string): Promise<ScriptAnswerOf<Declared>>;
  function ask<const Ids extends ReadonlyArray<string>>(
    ids: Ids,
  ): Promise<{ readonly [Id in Ids[number]]: ScriptAnswerOf<Declared> }>;
  function ask<Id extends string>(questions: {
    readonly [Asked in Id]: AskSpecOf<Declared>;
  }): Promise<{ readonly [Asked in Id]: ScriptAnswerOf<Declared> }>;
  function ask(
    input: Parameters<Context.Tag.Service<ScriptInput>["ask"]>[0],
  ): Promise<ScriptAnswer | Readonly<Record<string, ScriptAnswer>>> {
    if (scriptInput === undefined)
      return settle(Effect.fail(new ScriptInputFailure({ code: "Unavailable" })));
    if (handOffAsked(handingOff.questions, input) === undefined)
      return settle(scriptInput.ask(input));
    let marked = false;
    const mark = () => {
      if (marked) return;
      marked = true;
      markHandOff(handingOff.journal, handingOff.write);
    };
    return settle(scriptInput.ask(input, { opened: mark })).then(
      (answer) => {
        mark();
        return answer;
      },
      (error: unknown) => {
        if (error instanceof ScriptInputFailure && shownBefore.has(error.code)) mark();
        throw error;
      },
    );
  }
  return ask;
};

/** The context's `askOne`, a thin wrapper over `ask` that unwraps the one answer. */
const scriptAskOne =
  (ask: ScriptAsk<ScriptQuestionDeclarations>): ScriptAskOne<ScriptQuestionDeclarations> =>
  async (id: string, question: AskSpecOf<Declared> = {}) => {
    const answer = (await ask({ [id]: question }))[id];
    if (answer === undefined) throw new ScriptInputFailure({ code: "Unavailable" });
    return answer;
  };

/** The context's `handOff`: `ask` for one declared hand-off, which resolves once it is done. */
const scriptHandOff =
  (
    ask: ScriptAsk<ScriptQuestionDeclarations>,
    questions: ScriptQuestionDeclarations | undefined,
  ): ScriptHandOff<ScriptQuestionDeclarations> =>
  async (id) => {
    if (handOffAsked(questions, id) === undefined)
      throw new ScriptInputFailure({ code: "Undeclared" });
    const answer = await ask(id);
    if (typeof answer !== "object" || !("done" in answer) || answer.done !== true)
      throw new ScriptInputFailure({ code: "Unavailable" });
  };

/** The job's browser a Kernel script runs on, as the runner binds it. */
interface ScriptBrowser {
  readonly kernel: KernelExecuteClient;
  readonly sessionId: string;
  readonly siteOrigin?: string;
  /** The host's registrable domain for `siteOrigin`; the sandbox has no public suffix list. */
  readonly siteDomain?: string;
  /** The zone the host put the browser on or read from its page, the script's `browserTimeZone`. */
  readonly browserTimeZone?: string;
  /** An offline run cannot reach a site, so it never signs in. */
  readonly offline?: boolean;
  readonly dialogs?: DialogDecider;
  /**
   * The host's sign-in for an operation that runs signed in, bound only then: it checks the
   * signed-in marker on the current page and, only when it is absent, signs in again. It rejects
   * when it cannot, such as when its sign-ins are spent or the sign-in did not verify.
   */
  readonly signIn?: () => Promise<{ readonly signedInAgain: boolean }>;
  /**
   * The host's card fill, bound only by a host that types card answers: it types the run's card
   * answers behind the handles into the named fields, or says why not, with no value in either.
   */
  readonly cardFill?: (request: ScriptCardFillRequest) => Promise<ScriptCardFillAnswer>;
  /**
   * The host's card approval ahead of a fill, bound only by a host that fills a payment method and
   * can ask its cardholder before the checkout shows: it asks the cardholder to approve the total
   * now, or says why not, with no value in either.
   */
  readonly cardApproval?: (
    request: ScriptCardApprovalRequest,
  ) => Promise<ScriptCardApprovalAnswer>;
  /**
   * Set by a host that fills a payment method when this run has none, whose `cardApproval` and
   * `cardFill` then stop the run: the script reads it as `noPaymentMethod`, before a site's hold.
   */
  readonly noPaymentMethod?: boolean;
  /** Set by a host that holds a paying run's purchase to a cap: the script's `spendingCap`. */
  readonly spendingCap?: SpendingCap;
  /** Hosted HTTP authoring diagnostics; native browser scripts use the portable errors. */
  readonly scriptError?: (error: unknown, dispatch: Dispatch) => OperationFailure;
  /** The host's file service for this run, bound only when the host moves files. */
  readonly files?: FileChannel;
  /**
   * Set by a host that signs list cursors: the position the caller's cursor holds, once the host
   * checked it, which the script gets beside its input (`withListHost`). Absent, the script
   * refuses any cursor that would continue a runtime list.
   */
  readonly list?: ListHost;
  /**
   * Whether the run reads or writes, which `pickerCode` follows: a read takes a picker's best match
   * at any rank, a write only a clean one. A build's or repair's step passes the build's effect.
   * Absent, a script that declares `write` writes and any other reads.
   */
  readonly effect?: "read" | "write";
}

/** The default wait for a download to finish after its trigger. */
export const downloadWaitMs = 30_000;

/** Refusals the caller's file causes when placed, which the caller fixes with another file. */
const callerFileReasons: ReadonlySet<string> = new Set([
  "too_large",
  "run_limit",
  "type_mismatch",
  "executable",
  "not_accepted",
]);

/**
 * A download the host refused over its size caps, as the script's failure: the page made the
 * file, so it is the host's limit, never the caller's input, and the message names the cap.
 */
export const downloadCapFailures: Partial<Record<FileRefusalReason, string>> = {
  too_large: "The downloaded file is over the host's size limit for one file (too_large)",
  run_limit: "The downloaded file is over the host's limit for one run's files (run_limit)",
};

/**
 * A file refusal, or the host's file service failing, as the script's own failure: the caller's
 * file refused is `InvalidInput`, naming the reason, and anything else an `OperationFailure`.
 * Only a refusal after the host set the input, or after a trigger's own calls, may have sent
 * anything.
 */
const fileFailure = (error: unknown, afterCalls = false) => {
  const refused = error instanceof FileRefused ? error : undefined;
  if (refused !== undefined && callerFileReasons.has(refused.reason))
    return new operationErrors.InvalidInput(refused.message);
  return new OperationFailure(refused?.message ?? "The host's file service failed", {
    cause: error,
    dispatch:
      afterCalls || refused === undefined || refused.dispatched === true ? "unknown" : "not_sent",
  });
};

/**
 * A failed screenshot or PDF of the page, as the script's failure: one over the caps is the host's
 * limit, as a download's is, named for `what` it was; it sent nothing.
 */
const pageFileFailure = (error: unknown, what: string) => {
  const overCap = error instanceof FileRefused ? downloadCapFailures[error.reason] : undefined;
  return overCap === undefined
    ? fileFailure(error)
    : new OperationFailure(overCap.replace("downloaded file", what), {
        cause: error,
        dispatch: "not_sent",
      });
};

/**
 * A failed take of a trigger's downloads, by `files.collect` or `files.collectAll`: a download
 * over the host's caps fails with the cap's own wording, which a build's host reads as its file
 * cap; any other refusal as `fileFailure` after the trigger's calls.
 */
const collectFailure = (error: unknown) => {
  const overCap = error instanceof FileRefused ? downloadCapFailures[error.reason] : undefined;
  return overCap === undefined
    ? fileFailure(error, true)
    : new OperationFailure(overCap, { cause: error, dispatch: "unknown" });
};

/**
 * Runs in the page: fetches `url` with the page's own session, under the page's own CORS rules
 * (once more with cookies for the page's own site only, if that request failed), and, when the site
 * answers a file, hands its bytes to the browser as a download named for the file, which the armed
 * capture takes as it takes any other. A non-2xx answer, or a web page sent without `attachment`,
 * is no file. No answer at all (`unreachable`) is told apart from an answer whose bytes stopped
 * coming (`cut_off`) or did not all come in time (`timed_out`). Past `maxBytes` it reads no more
 * and hands on what came, which the capture refuses over the host's cap as it refuses any download
 * that size. Pasted into the page, so it refers to nothing outside its own body.
 */
async function fetchFileInPage(request: {
  readonly url: string;
  readonly timeoutMs: number;
  readonly extensions: Readonly<Record<string, string>>;
  readonly maxBytes?: number;
}): Promise<
  | { readonly started: true }
  | { readonly failed: "unreachable" | "page" | "cut_off" | "timed_out" }
  | {
      readonly failed: "status";
      readonly status: number;
      readonly contentType: string;
      readonly bytes: number;
    }
> {
  const signal = AbortSignal.timeout(request.timeoutMs);
  let response: Response;
  try {
    response = await fetch(request.url, { credentials: "include", signal });
  } catch {
    // Another site's public link that allows any page (`*`), asked directly or reached through
    // a redirect, refuses a request with cookies, so the address is asked once more, within the
    // same time limit, with cookies only for the page's own site.
    try {
      response = await fetch(request.url, { credentials: "same-origin", signal });
    } catch {
      return { failed: "unreachable" };
    }
  }
  if (!response.ok) {
    const length = Number.parseInt(response.headers.get("content-length") ?? "", 10);
    return {
      failed: "status",
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      bytes: Number.isSafeInteger(length) && length >= 0 ? length : 0,
    };
  }
  const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const disposition = response.headers.get("content-disposition") ?? "";
  if ((type === "text/html" || type === "application/xhtml+xml") && !/^\s*attachment/iu.test(disposition))
    return { failed: "page" };
  const encoded = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/iu.exec(disposition)?.[1];
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/iu.exec(disposition);
  const segment = new URL(response.url || request.url).pathname.split("/").pop();
  let name = "";
  for (const [candidate, escaped] of [
    [encoded, true],
    [plain?.[1] ?? plain?.[2], false],
    [segment, true],
  ] as const) {
    if (name !== "" || candidate === undefined) continue;
    try {
      name = (escaped ? decodeURIComponent(candidate) : candidate).trim();
    } catch {
      name = candidate.trim();
    }
  }
  if (name === "") name = "download";
  const extension = request.extensions[type];
  if (!name.includes(".") && extension !== undefined) name = `${name}.${extension}`;
  const reader = response.body?.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    for (let read = await reader?.read(); read?.done === false; read = await reader?.read()) {
      chunks.push(read.value);
      size += read.value.byteLength;
      if (typeof request.maxBytes === "number" && size > request.maxBytes) {
        reader?.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    return { failed: signal.aborted ? "timed_out" : "cut_off" };
  }
  const blob = new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.style.display = "none";
  (document.body ?? document.documentElement).append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  return { started: true };
}

const FetchedInPage = Schema.Union(
  Schema.Struct({ started: Schema.Literal(true) }),
  Schema.Struct({ failed: Schema.Literal("unreachable", "page", "cut_off", "timed_out") }),
  Schema.Struct({
    failed: Schema.Literal("status"),
    status: Schema.Number,
    contentType: Schema.String,
    bytes: Schema.Number,
  }),
);

/** What a caller's script reads when `files.fetch` took no file from the address. */
const fetchFailureMessages = {
  unreachable:
    "files.fetch could not read the address from the page: it did not answer in time, or it is on another site that does not share it with this page",
  page: "files.fetch got a web page, not a file, from the address; it is usually a sign-in or error page",
  cut_off: "files.fetch got an answer from the address, but the file's transfer was cut off before it finished",
  timed_out: "files.fetch got an answer from the address, but the file did not finish arriving in time",
} as const;

/**
 * The context's `files` over the host's channel. A live run marks a possible dispatch once a
 * placement set the file input, or may have, as an execute call does; a refusal before that
 * reached no page. Collecting only reads what the trigger's own calls made the page download.
 */
const scriptFiles = (
  options: ScriptBrowser & { readonly deadline: Deadline; readonly journal?: EffectJournal },
): ScriptFiles => {
  const channel = () => {
    if (options.files === undefined || options.offline === true)
      throw new OperationFailure("This run has no file service", { dispatch: "not_sent" });
    return options.files;
  };
  const dispatched = () => {
    if (options.journal !== undefined) Effect.runSync(options.journal.enteringDispatch);
  };
  return {
    place: async (reference, { field, timeoutSec, maxBytes, extensions }) => {
      const files = channel();
      if (typeof reference !== "string")
        throw new OperationFailure("files.place takes the input's file reference", {
          dispatch: "not_sent",
        });
      // A field is data naming one input; anything else, such as page code, names none.
      if (Either.isLeft(Schema.decodeUnknownEither(FileField)(field)))
        throw fileFailure(new FileRefused({ reason: "field_not_found" }));
      // The site's limits go to the host only when the script names them, and only as limits.
      const limits = Schema.decodeUnknownEither(SiteFileLimits)({
        ...(maxBytes === undefined ? {} : { maxBytes }),
        ...(extensions === undefined ? {} : { extensions }),
      });
      if (Either.isLeft(limits))
        throw new OperationFailure(
          'files.place takes maxBytes as a positive whole number of bytes and extensions as file name endings such as ".pdf"',
          { dispatch: "not_sent" },
        );
      try {
        const placed = await settle(
          files.place({
            reference,
            field,
            timeoutSec: kernelTimeoutSec(
              Math.min((timeoutSec ?? 30) * 1000, options.deadline.remainingMs()),
            ),
            ...limits.right,
          }),
        );
        dispatched();
        return placed;
      } catch (error) {
        if (!(error instanceof FileRefused) || error.dispatched === true) dispatched();
        throw fileFailure(error);
      }
    },
    collect: async (trigger, collectOptions) => {
      const files = channel();
      let slot: string;
      try {
        slot = await settle(files.arm());
      } catch (error) {
        throw fileFailure(error);
      }
      try {
        await trigger();
      } catch (error) {
        // The capture ends with the trigger, so nothing it armed outlives the failure.
        await Effect.runPromise(Effect.ignore(files.collect({ slot, timeoutMs: 0 })));
        throw error;
      }
      const timeoutMs = Math.min(
        collectOptions?.timeoutMs ?? downloadWaitMs,
        Math.max(0, options.deadline.remainingMs()),
      );
      try {
        return await settle(files.collect({ slot, timeoutMs }));
      } catch (error) {
        throw collectFailure(error);
      }
    },
    collectAll: async (trigger, collectOptions) => {
      const files = channel();
      const collectAll = files.collectAll;
      if (collectAll === undefined)
        throw new OperationFailure(
          "This host cannot collect every download a trigger starts (files.collectAll); use files.collect for one download",
          { dispatch: "not_sent" },
        );
      const max = collectOptions?.max;
      if (max !== undefined && !(Number.isSafeInteger(max) && max >= 1))
        throw new OperationFailure("files.collectAll takes max as a positive whole number", {
          dispatch: "not_sent",
        });
      let slot: string;
      try {
        slot = await settle(files.arm());
      } catch (error) {
        throw fileFailure(error);
      }
      try {
        await trigger();
      } catch (error) {
        // The capture ends with the trigger, so nothing it armed outlives the failure.
        await Effect.runPromise(Effect.ignore(collectAll({ slot, timeoutMs: 0, max: 1 })));
        throw error;
      }
      const timeoutMs = Math.min(
        collectOptions?.timeoutMs ?? downloadWaitMs,
        Math.max(0, options.deadline.remainingMs()),
      );
      try {
        return await settle(
          collectAll({ slot, timeoutMs, ...(max === undefined ? {} : { max }) }),
        );
      } catch (error) {
        throw collectFailure(error);
      }
    },
    fetch: async (url, fetchOptions) => {
      const files = channel();
      const address = typeof url === "string" ? URL.parse(url) : null;
      if (
        address === null ||
        (address.protocol !== "https:" && address.protocol !== "http:") ||
        address.href.length > downloadUrlMaxLength
      )
        throw new OperationFailure("files.fetch takes the file's http: or https: address", {
          dispatch: "not_sent",
        });
      const timeoutMs = Math.min(
        fetchOptions?.timeoutMs ?? downloadWaitMs,
        Math.max(0, options.deadline.remainingMs()),
      );
      let slot: string;
      try {
        slot = await settle(files.arm());
      } catch (error) {
        throw fileFailure(error);
      }
      const request = {
        url: address.href,
        timeoutMs,
        extensions: typeExtensions,
        maxBytes: files.fileBytes,
      };
      const ended = () => Effect.runPromise(Effect.ignore(files.collect({ slot, timeoutMs: 0 })));
      let fetched: typeof FetchedInPage.Type;
      try {
        const answer = await options.kernel.browsers.playwright.execute(options.sessionId, {
          code: `return await page.evaluate(${fetchFileInPage.toString()}, ${JSON.stringify(request)});`,
          timeout_sec: kernelTimeoutSec(Math.min(timeoutMs + 10_000, options.deadline.remainingMs())),
        });
        if (answer.success !== true) throw new Error(String(answer.error));
        fetched = Schema.decodeUnknownSync(FetchedInPage)(answer.result);
      } catch (error) {
        // The capture ends with the fetch, so nothing it armed outlives the failure.
        await ended();
        throw new OperationFailure(`files.fetch failed in the page: ${String(error)}`, {
          cause: error,
          dispatch: "unknown",
        });
      }
      if ("failed" in fetched) {
        await ended();
        throw new OperationFailure(
          fetched.failed === "status"
            ? `files.fetch got HTTP ${fetched.status} from the address, not a file`
            : fetchFailureMessages[fetched.failed],
          {
            dispatch: "unknown",
            // The site's 403 to the file carries its answer as `readText`'s does, with the
            // transport `files.fetch`, so a host can tell the site refused this file even
            // when a script wraps the failure.
            ...(fetched.failed === "status" && fetched.status === 403
              ? {
                  http: {
                    class: "destination_status",
                    request: { method: "GET", url: address.href },
                    status: fetched.status,
                    contentType: fetched.contentType,
                    transport: "files.fetch",
                    bytes: fetched.bytes,
                  },
                }
              : {}),
          },
        );
      }
      try {
        return await settle(files.collect({ slot, timeoutMs }));
      } catch (error) {
        throw collectFailure(error);
      }
    },
    screenshot: async (shot = {}) => {
      const files = channel();
      if (files.screenshot === undefined)
        throw new OperationFailure("This run's host takes no screenshots", { dispatch: "not_sent" });
      // The target is data the host writes into its own locator; anything else names no element.
      // An option left undefined is no option; anything but an options object still names no
      // target.
      const given =
        typeof shot === "object" && shot !== null && !Array.isArray(shot)
          ? Object.fromEntries(Object.entries(shot).filter(([, value]) => value !== undefined))
          : shot;
      const target = Schema.decodeUnknownEither(ScreenshotTarget)(given);
      if (Either.isLeft(target)) throw fileFailure(new FileRefused({ reason: "field_not_found" }));
      try {
        return await settle(
          files.screenshot({
            ...target.right,
            timeoutMs: Math.min(
              shot.timeoutMs ?? downloadWaitMs,
              Math.max(0, options.deadline.remainingMs()),
            ),
          }),
        );
      } catch (error) {
        throw pageFileFailure(error, "screenshot");
      }
    },
    pdf: async (pdfOptions) => {
      const files = channel();
      if (files.pdf === undefined)
        throw new OperationFailure("This run's host saves no PDFs of the page", {
          dispatch: "not_sent",
        });
      try {
        return await settle(
          files.pdf({
            timeoutMs: Math.min(
              pdfOptions?.timeoutMs ?? downloadWaitMs,
              Math.max(0, options.deadline.remainingMs()),
            ),
          }),
        );
      } catch (error) {
        throw pageFileFailure(error, "PDF of the page");
      }
    },
  };
};

/**
 * The context's `fillCard` over the host's card fill. A refusal typed nothing; once a value may
 * have reached the page, a live run marks a possible dispatch, as a file placement does.
 */
const scriptFillCard =
  (
    options: ScriptBrowser & { readonly deadline: Deadline; readonly journal?: EffectJournal },
  ): KernelOperationContext<unknown>["fillCard"] =>
  async (step) => {
    const cardFill = options.cardFill;
    if (cardFill === undefined || options.offline === true)
      throw new OperationFailure("This run has no card fill", { dispatch: "not_sent" });
    const request = Schema.decodeUnknownEither(ScriptCardFillRequest)(step, {
      onExcessProperty: "error",
    });
    if (Either.isLeft(request))
      throw new OperationFailure(
        "fillCard takes one to five fields, each its own selector and a card handle ask returned, each handle once; or fields that each name their own selector and a card slot, each slot once, at least one a part of the card besides the billing details, with the checkout's total, and savedCard only beside the card_cvc slot alone",
        { dispatch: "not_sent" },
      );
    const resume = options.deadline.suspend();
    try {
      const answer = Schema.decodeUnknownSync(ScriptCardFillAnswer)(
        await cardFill(request.right),
      );
      const typed = answer.outcome === "filled" || answer.typed;
      if (typed && options.journal !== undefined) Effect.runSync(options.journal.enteringDispatch);
      if (answer.outcome === "filled") return { outcome: answer.outcome, fields: answer.fields };
      throw new OperationFailure(answer.message, { dispatch: typed ? "unknown" : "not_sent" });
    } finally {
      resume();
    }
  };

/** What `approveCard` answers when the host approved nothing ahead, so its fill gets any approval. */
const asksAtFill = () => ({ approved: false, asksAtFill: true }) as const;

/**
 * The context's `approveCard` over the host's card approval. A host without one, or an offline
 * run, approves nothing ahead, so the fill gets any approval the card needs, as before (offline,
 * `fillCard` fails as not sent); a refusal charged nothing.
 */
const scriptApproveCard =
  (
    options: ScriptBrowser & { readonly deadline: Deadline },
  ): KernelOperationContext<unknown>["approveCard"] =>
  async (step) => {
    const request = Schema.decodeUnknownEither(ScriptCardApprovalRequest)(step, {
      onExcessProperty: "error",
    });
    if (Either.isLeft(request))
      throw new OperationFailure(
        "approveCard takes the total its fillCard will pass, as { total: { amount, currency } }",
        { dispatch: "not_sent" },
      );
    const cardApproval = options.cardApproval;
    if (cardApproval === undefined || options.offline === true) return asksAtFill();
    const resume = options.deadline.suspend();
    try {
      const answer = Schema.decodeUnknownSync(ScriptCardApprovalAnswer)(
        await cardApproval(request.right),
      );
      if (answer.outcome === "refused")
        throw new OperationFailure(answer.message, { dispatch: "not_sent" });
      return answer.outcome === "approved" ? { approved: true } : asksAtFill();
    } finally {
      resume();
    }
  };

/** Builds the context the runtime hands a Kernel script. */
const makeKernelOperationContext = <Input>(
  options: ScriptBrowser & {
    readonly input: Input;
    readonly deadline: Deadline;
    readonly ensureSignedIn: KernelOperationContext<Input>["ensureSignedIn"];
    /** The runner's caller questions; the login hooks get none, so they can never ask. */
    readonly scriptInput?: Context.Tag.Service<ScriptInput>;
    /** A live run's journal. An offline run has none, so its effect stays not started. */
    readonly journal?: EffectJournal;
    /** The script's write declaration; the login hooks get none. */
    readonly write?: WriteDeclaration;
    /** The script's declared questions, which tell a browser hand-off from any other ask. */
    readonly questions?: ScriptQuestionDeclarations;
  },
): KernelOperationContext<Input> => {
  const ask = scriptAsk(options.scriptInput, options);
  return {
    kernel: options.kernel,
    sessionId: options.sessionId,
    siteOrigin: options.siteOrigin,
    siteDomain: options.siteDomain,
    browserTimeZone: options.browserTimeZone,
    input: options.input,
    // Records how the run proved its effect, a read-back unless the site's message says so.
    verified: (proof) => {
      const kind = proof?.confirmation ?? "readback";
      if (options.write?.confirmation === "unverifiable")
        throw new WriteConfirmationRefused({ declared: "unverifiable", recorded: kind });
      if (options.journal !== undefined) Effect.runSync(options.journal.confirmed(kind));
    },
    // Marks a named commit step sent just before the execute call that dispatches it.
    enteringCommit: (name) => {
      if (options.journal === undefined) return;
      const entered = Effect.runSync(Effect.either(options.journal.enteringCommit(name)));
      if (entered._tag === "Left") throw entered.left;
    },
    // A host journal without it cannot record the click unsent, so the step stays sent.
    // `siteRefused` goes to the host only as the script's own word, so a host that checks each
    // step's proof can tell it from a bare call.
    notCommitted: (name, said) => {
      if (options.journal === undefined) return;
      const revert = options.journal.notCommitted;
      if (revert === undefined) throw new CommitAlreadySent({ name });
      const reverted = Effect.runSync(
        Effect.either(said?.siteRefused === true ? revert(name, { siteRefused: true }) : revert(name)),
      );
      if (reverted._tag === "Left") throw reverted.left;
    },
    remainingMs: () => options.deadline.remainingMs(),
    errors: operationErrors,
    rejectedSignIn: (request) => settle(inspectSignInRejection(options, request)),
    ensureSignedIn: options.ensureSignedIn,
    decideDialog: async (shown) => {
      const decide = options.dialogs;
      if (decide === undefined) throw new DialogFailure({ reason: "unavailable" });
      const report = Schema.decodeUnknownEither(DialogReport)(shown);
      if (Either.isLeft(report)) throw new DialogFailure({ reason: "invalid_request" });
      const resume = options.deadline.suspend();
      try {
        const choice = await settle(
          decide({
            interactionId: crypto.randomUUID(),
            ...report.right,
            message: report.right.message.slice(0, dialogMessageLimit),
          }),
        );
        return Schema.decodeUnknownSync(DialogChoice)(choice, { onExcessProperty: "error" });
      } finally {
        resume();
      }
    },
    // The runtime checks every id and option against the declarations; the types only guide.
    ask,
    askOne: scriptAskOne(ask),
    handOff: scriptHandOff(ask, options.questions),
    fillCard: scriptFillCard(options),
    approveCard: scriptApproveCard(options),
    noPaymentMethod: options.noPaymentMethod === true,
    spendingCap:
      options.spendingCap === undefined
        ? undefined
        : Object.freeze({
            amount: options.spendingCap.amount,
            currency: options.spendingCap.currency,
          }),
    files: scriptFiles(options),
    waitPastChallenge: async ({ ready }) => {
      // The SDK accepts only a whole-millisecond request timeout.
      const limitMs = Math.floor(Math.min(challengeSolverWaitMs, options.deadline.remainingMs()));
      const answer = await options.kernel.browsers.playwright.execute(
        options.sessionId,
        {
          code: waitPastChallengeCode(ready, limitMs),
          timeout_sec: kernelTimeoutSec(Math.min(limitMs + 10_000, options.deadline.remainingMs())),
        },
        { maxRetries: 0, timeout: limitMs + 20_000 },
      );
      if (answer.success !== true)
        throw new OperationFailure(`waitPastChallenge failed: ${String(answer.error)}`, {
          stderr: answer.stderr,
        });
      const result = Schema.decodeUnknownSync(WaitResult)(answer.result);
      if (!result.cleared)
        throw new ChallengeFailure({
          code: "Unavailable",
          solverWaitMs: Math.max(0, Math.round(result.waitedMs)),
        });
    },
  };
};

export const isKernelOperation = (
  value: unknown,
): value is KernelOperation<unknown, unknown, unknown, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Reflect.get(value, "kind") === "kernel" &&
  typeof Reflect.get(value, "run") === "function";

/**
 * Page code that wraps the page's and locators' `click` for one call. A click Playwright made that
 * timed out only waiting for the page load it started counts as done once the main frame next
 * commits, within the navigation budget from the click and before the call's own limit. Only a
 * commit after the timeout counts, so a URL the click's own handler changed in place doesn't. A
 * page that doesn't commit by then leaves the click's own timeout, as before. A click, not a
 * trial, that timed out because another element took the pointer at its last look, its target
 * found, visible, enabled and stable, tries again a second at a time while a whole try fits in the
 * next 10 s and before the call's own limit, and while that cover keeps changing or the page keeps
 * sending or answering requests: it stops once the same cover has held for
 * `timeoutDefaults.unchanged` with no request in flight. Playwright blocks a press its target
 * doesn't get, so trying again never clicks twice. A click still covered then ends with its first
 * timeout, which names the cover; one that fails otherwise ends with its own error. Every other
 * click is Playwright's own, with no wait added, and a `page` that isn't Playwright's is left as it
 * is. Each wrapper holds Playwright's own click, which the next call wraps instead of a wrapper a
 * call left behind. It is one line, so the call's code keeps its line numbers.
 */
const clickNavigationWait = String.raw`(until) => {
  if (typeof page === "undefined" || typeof page?.mainFrame !== "function" || typeof page.locator !== "function") return () => {};
  const own = Symbol.for("pomerado.clickNavigation.original");
  const coveredBy = (error) => [...String(error.message).matchAll(/-\s+(?:element is |(.+) intercepts pointer events)/gu)].at(-1)?.[1];
  const wrap = (prototype) => {
    const click = prototype.click?.[own] ?? prototype.click;
    const waited = async function (...args) {
      const tab = typeof this.mainFrame === "function" ? this : this.page();
      const at = tab === this ? 1 : 0;
      const pending = new Set();
      let changedAt;
      const sent = (request) => {
        pending.add(request);
        changedAt = Date.now();
      };
      const done = (request) => {
        pending.delete(request);
        changedAt = Date.now();
      };
      let tries = args;
      let timedOut;
      let cover;
      let ends;
      try {
        while (true) {
          const startedAt = Date.now();
          try {
            return await click.apply(this, tries);
          } catch (error) {
            if (error?.name !== "TimeoutError") throw error;
            if (/-\s+click action done[^\n]*\n[^\n]*-\s+waiting for scheduled navigations to finish[^\n]*\s*$/u.test(String(error.message))) {
              let seen;
              let timer;
              const committed = await new Promise((resolve) => {
                seen = (frame) => {
                  if (frame === tab.mainFrame()) resolve(true);
                };
                tab.on("framenavigated", seen);
                timer = setTimeout(resolve, Math.min(startedAt + ${timeoutDefaults.navigation}, until) - Date.now(), false);
              });
              tab.off("framenavigated", seen);
              clearTimeout(timer);
              if (committed) return;
              throw error;
            }
            const hit = coveredBy(error);
            if (hit === undefined || args[at]?.trial === true) throw error;
            if (timedOut === undefined) {
              timedOut = error;
              changedAt = Date.now();
              ends = Math.min(changedAt + 10000, until);
              tab.on("request", sent);
              tab.on("requestfinished", done);
              tab.on("requestfailed", done);
            } else if (hit !== cover) changedAt = Date.now();
            cover = hit;
            const left = ends - Date.now();
            if (left < 1000 || (pending.size === 0 && Date.now() - changedAt >= ${timeoutDefaults.unchanged})) {
              timedOut.message = String(timedOut.message).replace(/^[^\n]*/u, (line) => line + " Covered by " + cover + ".");
              throw timedOut;
            }
            tries = [...args];
            tries[at] = { ...args[at], timeout: 1000 };
          }
        }
      } finally {
        if (timedOut !== undefined) {
          tab.off("request", sent);
          tab.off("requestfinished", done);
          tab.off("requestfailed", done);
        }
      }
    };
    waited[own] = click;
    prototype.click = waited;
    return () => {
      if (prototype.click === waited) prototype.click = click;
    };
  };
  const restores = [wrap(Object.getPrototypeOf(page)), wrap(Object.getPrototypeOf(page.locator(":root")))];
  return () => restores.forEach((restore) => restore());
}`.replace(/\n\s*/gu, " ");

/**
 * A call's code with the run's effect declared ahead of it, on the same line, as `pickerCode`
 * reads it (`__pomeradoEffect`).
 */
export const withRunEffect = (code: string, effect: "read" | "write") =>
  `const __pomeradoEffect = ${JSON.stringify(effect)};${code}`;

/**
 * A commit's own call, the first a script sends after `enteringCommit`, with that declared ahead of
 * its code on the same line (`__pomeradoCommitting`): an outcome wait its click starts then reads
 * the site's refusal on the page before it ends `outcome_unknown` (`waitCode`).
 */
export const withCommitCall = (code: string) => `const __pomeradoCommitting = true;${code}`;

/** An `ask` whose question passes an `order`: a purchase's final confirm (`ScriptInput`). */
const passesOrder = (input: unknown) =>
  typeof input === "object" &&
  input !== null &&
  !Array.isArray(input) &&
  Object.values(input).some(
    (spec: unknown) =>
      typeof spec === "object" && spec !== null && Reflect.get(spec, "order") !== undefined,
  );

/** A commit call that failed because its outcome wait read the site's refusal on the page. */
const siteRefusedCall = (answer: { readonly success: boolean; readonly error?: string }) =>
  answer.success === false &&
  typeof answer.error === "string" &&
  /^(?:OutcomeWaitFailure:\s*)?outcome_refused after \d+ ms\b/u.test(answer.error);

/** Such a call whose wait read that the site ended its session. */
const sessionEndedCall = (answer: { readonly error?: string }) =>
  /^(?:OutcomeWaitFailure:\s*)?outcome_refused after \d+ ms, no outcome showing, the page shows the site ended its session\b/u.test(
    answer.error ?? "",
  );

/**
 * A call's code inside `clickNavigationWait`, which ends a second before its `timeout_sec`, with
 * that end declared as `__pomeradoCallEnds`, where a pending `waitForOutcome` ends its hold.
 */
const withClickNavigationWait = (code: string, timeoutSec = 60) =>
  `const __pomeradoCallEnds = Date.now() + ${timeoutSec * 1000 - 1000}; const __pomeradoClickNavigation = (${clickNavigationWait})(__pomeradoCallEnds); try {${code}
} finally { __pomeradoClickNavigation(); }`;

/**
 * One run of a script's function against a Kernel client: Kernel's own, or the saved-DOM stand-in.
 * A throw that is not one of its typed errors becomes an `OperationFailure`.
 */
export const runKernelScript = <Input, EncodedInput, Output, EncodedOutput>(
  operation: KernelOperation<Input, EncodedInput, Output, EncodedOutput>,
  input: Input,
  browser: ScriptBrowser & {
    readonly deadline: Deadline;
    readonly scriptInput?: Context.Tag.Service<ScriptInput>;
    readonly journal?: EffectJournal;
  },
): Effect.Effect<Output, ScriptFailure> =>
  Effect.suspend(() => {
    let actionTimeout: string | undefined;
    let calls = 0;
    // The commit step the script entered last, until its own next call goes out
    // (`withCommitCall`), or it asks a question, since a person may send the step meanwhile.
    let entering: string | undefined;
    // Steps the runtime put back after their call's `outcome_refused`, until entered again: the
    // script's own put-back of one still unsent finds it done.
    const putBack = new Set<string>();
    // The steps already sent when the caller last answered a purchase confirm (an `ask` passing
    // `order`). A setting step not among them changes the order after that answer, so it is
    // refused before its mark; one sent before it may be set again, as a hold taken again does.
    let sentAtConfirm: ReadonlySet<string> | undefined;
    const declaredSettings: unknown = operation.write?.settings;
    const settings: readonly unknown[] = Array.isArray(declaredSettings) ? declaredSettings : [];
    const effect = browser.effect ?? (operation.write === undefined ? "read" : "write");
    // The host's sign-in under way. Every browser call the script starts meanwhile, from a timer
    // or an un-awaited promise too, waits for it and is only then sent, in order, so its own
    // timeout starts then. A failed sign-in releases them as well.
    let signingIn: Promise<{ readonly signedInAgain: boolean }> | undefined;
    const afterSignIn = <A>(call: () => Promise<A>): Promise<A> =>
      signingIn === undefined ? call() : signingIn.then(call, call);
    const send = (
      commit: string | undefined,
      ...[sessionId, body, options]: Parameters<KernelExecuteClient["browsers"]["playwright"]["execute"]>
    ) => {
      // Counted when made: a held call goes out later, even after the script ends.
      calls += 1;
      return afterSignIn(() =>
        settle(
          Effect.sync(() => {
            actionTimeout = undefined;
          }).pipe(
            Effect.flatMap(() =>
              Effect.tryPromise({
                try: () =>
                  browser.kernel.browsers.playwright.execute(
                    sessionId,
                    {
                      ...body,
                      code: withClickNavigationWait(
                        withRunEffect(commit === undefined ? body.code : withCommitCall(body.code), effect),
                        body.timeout_sec,
                      ),
                    },
                    options,
                  ),
                catch: (error) =>
                  error instanceof Error ? error : new Error(String(error), { cause: error }),
              }),
            ),
            Effect.tap((answer) =>
              Effect.sync(() => {
                actionTimeout = nativeActionTimeout(answer);
                // The site refused the commit's click and its wait read that on the page:
                // the step goes back unsent, once, as the script's own put-back would. A
                // step the journal can't put back stays sent.
                const revert = browser.journal?.notCommitted;
                if (commit !== undefined && revert !== undefined && siteRefusedCall(answer)) {
                  const reverted = Effect.runSync(
                    Effect.either(
                      revert(commit, {
                        siteRefused: true,
                        outcomeRefused: true,
                        ...(sessionEndedCall(answer) ? { sessionEnded: true as const } : {}),
                      }),
                    ),
                  );
                  if (Either.isRight(reverted)) putBack.add(commit);
                }
              }),
            ),
          ),
        ),
      );
    };
    // The runtime's own calls, such as a challenge wait or a sign-in check, are never a commit's.
    const kernel: KernelExecuteClient = {
      browsers: { playwright: { execute: (...call) => send(undefined, ...call) } },
    };
    // The script's own: the first after `enteringCommit` is that step's.
    const scriptKernel: KernelExecuteClient = {
      browsers: {
        playwright: {
          execute: (...call) => {
            const commit = entering;
            entering = undefined;
            return send(commit, ...call);
          },
        },
      },
    };
    const scriptInput = browser.scriptInput;
    // The host's sign-in, with the deadline paused. A refusal before the script's first call
    // sent nothing; after it, the script's own calls may have.
    const signInOnce = async (signIn: NonNullable<ScriptBrowser["signIn"]>) => {
      const resume = browser.deadline.suspend();
      try {
        const { signedInAgain } = await signIn();
        return { signedInAgain: signedInAgain === true };
      } catch (error) {
        if (error instanceof CredentialsRejected) throw error;
        throw new OperationFailure("The host could not sign the site in again", {
          cause: error,
          dispatch: calls === 0 ? "not_sent" : "unknown",
          sessionLoss: "session_not_kept",
        });
      } finally {
        resume();
      }
    };
    // A call while one is under way joins it rather than signing in again.
    const ensureSignedIn = async () => {
      const signIn = browser.signIn;
      if (signIn === undefined || browser.offline === true) return { signedInAgain: false };
      signingIn ??= signInOnce(signIn).finally(() => {
        signingIn = undefined;
      });
      return signingIn;
    };
    return Effect.tryPromise({
      try: async () => {
        // A page that lost its session since the host signed in is signed in again first.
        await ensureSignedIn();
        const context = makeKernelOperationContext({
          ...browser,
          kernel,
          ...(scriptInput === undefined
            ? {}
            : {
                scriptInput: {
                  ...scriptInput,
                  ask: (...question: Parameters<typeof scriptInput.ask>) => {
                    entering = undefined;
                    return scriptInput.ask(...question).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          const journal = browser.journal;
                          if (journal === undefined || !passesOrder(question[0])) return;
                          sentAtConfirm = new Set(
                            Effect.runSync(journal.commits)
                              .filter((mark) => mark.state !== "not_sent")
                              .map((mark) => mark.name),
                          );
                        }),
                      ),
                    );
                  },
                },
              }),
          input,
          ensureSignedIn,
          ...(operation.write === undefined ? {} : { write: operation.write }),
          ...(operation.questions === undefined ? {} : { questions: operation.questions }),
        });
        const output = await operation.run({
          ...context,
          kernel: scriptKernel,
          // The next call is that step's own (`withCommitCall`).
          enteringCommit: (name) => {
            if (sentAtConfirm !== undefined && settings.includes(name) && !sentAtConfirm.has(name))
              throw new OperationFailure(
                `The setting step "${name}" comes after the caller answered a question that passes an order: pass \`order\` only on the confirm right before the commit that pays, once every setting is saved.`,
              );
            context.enteringCommit(name);
            putBack.delete(name);
            entering = name;
          },
          // A hand-off since enters the step again without the script, and the journal's rule
          // then holds.
          notCommitted: (name, said) => {
            const journal = browser.journal;
            const done =
              putBack.has(name) &&
              journal !== undefined &&
              Effect.runSync(journal.commits).some((mark) => mark.name === name && mark.state === "not_sent");
            if (!done) context.notCommitted(name, said);
          },
          decideDialog: (report) => afterSignIn(() => context.decideDialog(report)),
          // Typing a card is a browser call too.
          fillCard: (step) => {
            calls += 1;
            return afterSignIn(() => context.fillCard(step));
          },
          // An approval reads the page's address, so it waits for a sign-in under way too.
          approveCard: (request) => afterSignIn(() => context.approveCard(request)),
          // Placing a file is a browser call: it waits for a sign-in under way and counts as one.
          files: {
            ...context.files,
            place: (reference, options) => {
              calls += 1;
              return afterSignIn(() => context.files.place(reference, options));
            },
          },
        });
        // A returned Effect never ran, so only the script's own execute calls may have sent.
        if (Effect.isEffect(output))
          throw scriptFailure(output, browser.scriptError, calls === 0 ? "not_sent" : "unknown");
        return output;
      },
      catch: (error) => {
        const failure = scriptFailure(closestRefusal(error, input), browser.scriptError);
        return failure instanceof OperationFailure &&
          actionTimeout !== undefined &&
          failure.message === actionTimeout.slice(0, 4096)
          ? new BrowserActionTimeout(failure)
          : failure;
      },
    });
  });
