import { Clock, Duration, Effect } from "effect";
import type { YieldableError } from "effect/Cause";
import { type AutofillRecipeStep, handsOffSignIn, type RejectedMarker } from "../destinations/autofill-recipe.js";
import { handOffPrompt, type SignInMethodChoice } from "../destinations/autofill-contracts.js";
import { urlOrigin, withCheck } from "../destinations/autofill-refusal.js";
import { resolvedPage } from "../destinations/sign-in-recipe.js";
import { refusalEvidence } from "../destinations/autofill-refusal-evidence.js";
import {
  type AutofillInspection,
  type AutofillRefusal,
  type AutofillSlot,
  type AutofillStep,
  hostSubmits,
  type PrimaryIdentifierKind,
} from "../destinations/autofill-step.js";
import {
  addsDismiss,
  blankFingerprint,
  containsFingerprint,
  describeFingerprint,
  type FingerprintShape,
  fingerprintOf,
  fingerprintShape,
  fingerprintText,
  heldOpener,
  type Look,
  type ObservedState,
  openerLook,
  openerOf,
  readsOn,
  sameBoxes,
  sameFingerprint,
  type SignedInEntry,
  type SignInStates,
  type SignInStatesChoices,
  signInStatesStepUpRecipe,
  standingFingerprint,
  stateAfter,
  type StateEntry,
  type StateFingerprint,
  takesAgree,
  takesLost,
  toldApart,
  withOpenerLook,
} from "../destinations/sign-in-states.js";
import type { AutofillSignInState } from "./autofill-state.js";
import { maySend } from "../destinations/autofill-refusal.js";
import { recordedRejections } from "./autofill-rejection.js";
import {
  approvalNumber,
  approvalScreen,
  confirmApproval,
  confirmPush,
  openPastedLink,
} from "./autofill-replay-approval.js";
import { settleCarried, type StepValues } from "./autofill-replay-fill.js";
import { landingSettleMs, type OffScreens } from "./autofill-replay-pages.js";
import { codeShownAgain, stillShows, unrecordedCode } from "./autofill-replay-code-screen.js";
import { entryCantTell, entryShape, holdsShown, inPlaceShape, inspectSettled, notShownYet } from "./autofill-replay-screens.js";
import { alreadySignedIn, makeReplay, type Replay, workspaceOf } from "./autofill-replay-session.js";
import {
  askOne,
  type AutofillReplayInput,
  type AutofillReplayOutcome,
  emptyReplayFields,
  emptyRetryFields,
  fillFailure,
  isTwoFactorOption,
  stepDiagnostic,
  valuesNeeded,
} from "./autofill-replay-steps.js";
import { admitScreen, noteExactSent } from "./autofill-replay-workspace.js";
import { codeRowFields, isCodeRowByPlace } from "./autofill-unrecorded-code.js";
import { isExtraSecret, isIdentifier, provesLogin, screenSubmit, submittedLoginProof } from "./autofill-state.js";
import { type AutofillLogin, guessRefused } from "./autofill-values.js";
import { sameSite } from "./same-site.js";
import { workspaceHost } from "./workspace-origin.js";

// A sign-in replayed from a library of states, never from a recipe: the page is looked at again
// after each action, typing one box or pressing, and each state it shows is matched to a known one
// and handled as recorded there. It reuses the recipe replay's own pieces for values, fills,
// origins and the signed-in check, so every box typed passes the same checks.

/**
 * How long a press waits for the page to hold still, and at most, when the state it is in may
 * still grow into another known state; and how long a page that was to send what was typed itself
 * gets to move before Enter is pressed there (`enterMs`, `enterAfterTyping`).
 */
export interface StatesQuiet {
  readonly quietMs: number;
  readonly capMs: number;
  readonly enterMs?: number | undefined;
}
export const statesQuiet = { quietMs: 1_000, capMs: 15_000, enterMs: 3_000 } satisfies StatesQuiet;
/** How many states one replay acts in at most. */
export const maximumStateVisits = 12;

export interface SignInStatesReplayInput<
  E extends YieldableError = YieldableError,
  V extends string = string,
  L extends AutofillLogin = AutofillLogin,
> extends Omit<AutofillReplayInput<E, V, L>, "recipe" | "onScreen"> {
  readonly library: SignInStates;
  /** The login's own picks as its last replay gave them back (`choices` of a signed-in outcome). */
  readonly choices?: SignInStatesChoices | undefined;
  /**
   * The method that orders known states sharing a look where the login's own picks name none, such
   * as the one its caller asked for or the one it saved. It picks nothing among a page's methods
   * itself, though a state it ranks first may press its recorded method there.
   */
  readonly rankMethod?: SignInMethodChoice | undefined;
  /**
   * How the login signs in, as its host knows it before its values are read: with a password or a
   * code alone (`way`), the kind of identifier it signs in with (`kind`), and every kind it holds
   * (`heldKinds`; absent when unknown). It orders known states sharing a look after the login's own
   * route, as a host picks a tool's sign-in path for a login: one off its way, then one whose first
   * identifier takes the kind less well, its own before another it holds before none, goes after the
   * rest where the look offers one that fits better (`ranked`). A code login never takes a state
   * that types a password. Absent, none of it orders anything.
   */
  readonly loginWay?:
    | {
        readonly way: "password" | "code";
        readonly kind?: PrimaryIdentifierKind | undefined;
        readonly heldKinds?: readonly PrimaryIdentifierKind[] | undefined;
      }
    | undefined;
  /** The page as a state, as `observeSignInState` reads it. */
  readonly observe: Effect.Effect<ObservedState | undefined, E>;
  readonly quiet?: StatesQuiet | undefined;
  /**
   * Where a value-free replay on this browser stopped for the login's values (`stop`), for this
   * replay with them to go on from: it opens no entry URL when the page still shows that state, one
   * the login's own route takes (`stillShown`), and otherwise opens it as any replay does. Absent,
   * the replay opens it.
   */
  readonly from?: SignInStatesStop | undefined;
  /**
   * Whether a code state whose recorded boxes never show, on a page that shows its look, has the
   * code typed by place into the row of code boxes the page shows instead (`byPlace`), as by
   * default; false for a caller that goes on from the page itself, as a build's or repair's minter
   * does, so the page is left for it to record.
   */
  readonly codeRowByPlace?: boolean | undefined;
  /**
   * Whether the replay goes on from the page as it is (in place), for a session already signed in
   * that a later stage of the site, or a pop-up a page of the session opened, asks for the login
   * again (a step-up). It opens no entry URL and starts only in a known state the page shows
   * (`shownHere`) that leads to a marker the page does not show yet (`leadsToNewMarker`), else
   * ends `state_not_shown` having done nothing, or at once with the origin
   * rule's refusal of a state that shows. Only a marker the states it acted in led to, and that
   * the page did not show before it acted, signs it in (`markersNow`), checked on the page as it
   * is, and never a page that can't tell. A state in a pop-up is told by its controls there
   * (`inPopup`). The login's own picks come back as they were given. Absent, the replay opens the
   * entry URL as before.
   */
  readonly inPlace?: boolean | undefined;
}

/**
 * Where a value-free replay stopped for the login's values: the states it acted in, the last the
 * one it stopped in (`state`), and the page as read when it reached the state before, if it acted
 * in one, which the state's look was told against (`stateAfter`).
 */
export interface SignInStatesStop {
  readonly visited: readonly string[];
  readonly state: string;
  readonly before?: ObservedState | undefined;
}

/**
 * How a replay from states ended: as a recipe's replay ends, with the states it acted in
 * (`visited`) and, once signed in, the login's picks to keep (`choices`). At a state no one knows
 * it fails with `unknown_state`, `unclear` when anything may have reached the site, else `unsent`,
 * and `unknownState`: the state's fingerprint and value-free description, the known state it came
 * from (`after`), whether anything may have been sent (`sent`), the replay's own sign-in
 * (`signIn`), which a repair on the same browser goes on from: a call, so the outcome itself holds
 * no typed value and logs none; and, for a log, the page's shape, a part of its path only where a
 * stored page's path has it, and those of the stored states on its origin with or without boxes as
 * it is, at most eight, the newest first (`shapes`). A value-free replay that stopped in a state it
 * reached, for the login's values, gives where (`stop`), a call too, as the page it read stays out
 * of the outcome. A replay given `from` says whether it went on from there (`fromStop`), or why not.
 */
export type SignInStatesOutcome<V extends string = string> = AutofillReplayOutcome<V> & {
  readonly visited: readonly string[];
  readonly choices?: SignInStatesChoices;
  readonly stop?: () => SignInStatesStop;
  readonly fromStop?: { readonly continued: true } | { readonly continued: false; readonly reason: string };
  /**
   * A replay that signed in after it gave the code on a page no state knew (`walk`): that page's
   * fingerprint, the key of the state acted in before it (`after`), and the page as a recorded
   * screen a library can keep (`step`, `recordedCodeScreen`), its boxes by the selectors that name
   * them alone and no value, where each has one, for a host to have the page recorded.
   */
  readonly unrecordedCode?: {
    readonly fingerprint: StateFingerprint;
    readonly after?: string;
    readonly step?: AutofillRecipeStep;
  };
  readonly unknownState?: {
    readonly fingerprint: StateFingerprint;
    readonly description: string;
    readonly after?: string;
    readonly sent: boolean;
    readonly signIn: () => AutofillSignInState;
    readonly shapes?: {
      readonly observed: FingerprintShape;
      readonly stored: readonly (FingerprintShape & { readonly key: string })[];
    };
  };
};

interface Run<E extends YieldableError, V extends string, L extends AutofillLogin> {
  /** The replay's input, its library with a pop-up's states in the main tab once `mainTab`. */
  input: SignInStatesReplayInput<E, V, L>;
  /** Whether a pop-up's states moved to the main tab, which a replay does once (`inMainTab`). */
  mainTab: boolean;
  readonly as: AutofillReplayInput<E, V, L>;
  readonly replay: Replay<E, V, L>;
  readonly quiet: StatesQuiet;
  readonly markers: readonly SignedInEntry[];
  readonly visited: string[];
  /**
   * The one look again this replay gives a state whose fill failed before anything was sent, or
   * Enter in place of a submit that went once its identifiers were typed.
   */
  gone: boolean;
  /** The states whose site's answer the host gave. */
  readonly answered: Set<string>;
  /**
   * Each value resolved before its state's first box was typed, by its box's slot, until a fill of
   * a box of that kind takes it (`heldFor`): in a fuller state, the state looked for again, or the
   * state of the next page, that box gets the held value and nothing is asked again. A recovery
   * code held when the replay ends, with no such box shown, goes back unspent (`giveBackHeld`).
   */
  readonly held: Map<AutofillSlot, StepValues>;
  /** The page's address as the last marker check read it, for an unknown state's shape. */
  page: string | undefined;
  /** The page's look as last read, and the known state of that look whose controls did not show. */
  seen: StateFingerprint | undefined;
  missing: string | undefined;
  /**
   * For each state taking a private answer that this replay acted in, the page's message and its
   * question (`questionOf`) each time it reached that state, held in memory alone.
   */
  readonly asked: Map<string, { readonly message?: string | undefined; readonly question?: string | undefined }[]>;
  /**
   * Whether the method picked last is the host's hint (`rankMethod`) as a lone method beside a way
   * in, for a login that names no method of its own, in a state the hint may have ranked first: it
   * is never stored as a pick (`choices.method`); the route that signed in is kept as any route is.
   */
  hinted: boolean;
  /**
   * The origin rule's refusal of a known state whose controls showed, at the look matched last
   * (`admitScreen`): the page is a sign-in on a host this login may not type on.
   */
  admission: string | undefined;
  /**
   * The host's refusal of the controls `shownOn` looked for last, or of a press (`submitsChanged`),
   * with their state's key, for the step event of a replay that ends with its reason
   * (`refusedState`); none once they showed. Where several states of one look were refused for the
   * same reason, it is the last one looked for, where `matchState` ends with the first one's reason.
   */
  refused: { readonly state: string; readonly refusal: AutofillRefusal } | undefined;
  /**
   * Why each known state was not the page in this wait, by its key, as a code: its controls'
   * refusal (`shownOn`), or why one was not told by its controls (`byControl`),
   * from the last match that looked for states by their control too (`matchState`) and any after
   * it; and how many reads of the page came back empty while the replay waited for one.
   */
  readonly checks: Map<string, string>;
  unread: number;
  /**
   * In place (`inPlace`), the markers the page showed before the replay acted, which tell nothing
   * of a step-up's own sign-in (`markersNow`).
   */
  readonly shownBefore: Set<string>;
}

/**
 * A known state the page shows, told by its control and address alone (`byControl`), a method
 * choice by its methods' controls (`byMethods`), an approval by its recorded origin (`byApproval`),
 * with its code typed by place into the row the page shows (`byPlace`), learned after the login's
 * own state of its look whose box is gone (`newer`, `matchState`), a hand-off on a page that
 * settled (`settled`, `arrive`), or as recorded.
 */
type Shown = {
  readonly state: StateEntry;
  readonly inspection: AutofillInspection;
  readonly by?: "control" | "methods" | "origin" | "row" | "newer" | "filled" | "settled";
};
type Ended<V extends string> = { readonly ended: SignInStatesOutcome<V> };
/**
 * What the state just acted in, showing again, asks of the replay: its press once more
 * (`repress`), a new code for a code it refused (`code`), or the emailed link the site's own answer
 * says it sent (`link`).
 */
type Again =
  | { readonly again: "repress" }
  | { readonly again: "code"; readonly explicit: boolean }
  | { readonly again: "link" };
const isAgain = (value: object): value is Again => "again" in value;
/** The state a replay last acted in, and the page as read when it reached it. */
type Acted = {
  readonly acted: StateEntry;
  readonly reached: ObservedState;
  /**
   * The press it made with nothing typed and no method picked, where no state it leads to takes a
   * code or an approval, which a page that kept the state gets once more.
   */
  readonly press?: AutofillStep;
  /** Its press picked a method the site sends something by: a text, a call, an email or a push. */
  readonly sends?: true;
  /** The state's controls went before anything was sent: it is looked for once more. */
  readonly gone?: true;
};

const now = Clock.currentTimeMillis;
const pause = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) => Effect.sleep(Duration.millis(run.replay.timing.pollMs));

/** The step a state's recorded step resolves to for this login, with how it submits. */
const resolved = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  step: AutofillRecipeStep,
): AutofillStep => ({
  ...run.replay.resolve({ fields: step.fields, ...screenSubmit(step) }),
  ...(step.rejectedMarkers === undefined ? {} : { rejectedMarkers: step.rejectedMarkers }),
});

/**
 * The step a state acts with (`resolved`), with the dismiss of the newest look-alike a sign-in
 * learned that only adds one to it, by its look or as the `page` reads (`addsDismiss`): a notice
 * that came to cover the state for one login covers it for every login, and a fill clicks it only
 * where the page shows it. The state keeps its key, its route and what it leads to.
 */
const actedStep = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  page: StateFingerprint,
): AutofillStep => {
  const full = resolved(run, state.step);
  const dismiss = run.input.library.states.findLast((other) => addsDismiss(other, state, page))?.step.dismiss;
  return dismiss === undefined ? full : { ...full, dismiss };
};

/**
 * Whether each control, and each frame above it, sits on the state's top origin, its recorded
 * origin or a frame its boxes were read on, named as the scan names them (`workspace`).
 */
const onStateFrames = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  inspection: AutofillInspection,
) => {
  const parent = run.input.library.workspace?.parent;
  const { siteOrigin, targets } = inspection;
  const named = (origin: string) =>
    parent !== undefined && origin !== siteOrigin && workspaceHost(siteOrigin, parent, origin)
      ? "workspace"
      : origin;
  const fingerprint = state.fingerprint;
  const allowed = new Set([
    fingerprint.top,
    state.step.origin === "workspace" ? "workspace" : named(urlOrigin(state.step.page)),
    ...fingerprint.boxes.map((box) => box.frame),
  ]);
  return [...targets.fields, ...(targets.submit === null ? [] : [targets.submit])].every((target) =>
    [urlOrigin(target.ownerUrl ?? inspection.page), ...(target.ancestors ?? [])].every((origin) =>
      allowed.has(named(origin)),
    ),
  );
};

/**
 * A step's controls found on the page and admitted on the state's recorded origin, each on a frame
 * of the state (`onStateFrames`), or why not, the host's refusal kept for its evidence (`refused`);
 * found by the host's inspection, or by `inspect`.
 */
const shownOn = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  step: AutofillStep,
  inspect: (step: AutofillStep) => Effect.Effect<AutofillInspection | AutofillRefusal, E> = run.input.hooks.inspect,
) =>
  Effect.gen(function* () {
    const inspection = yield* inspect(step);
    run.refused = "outcome" in inspection ? { state: state.key, refusal: inspection } : undefined;
    if ("outcome" in inspection) return inspection.reason;
    if (!onStateFrames(run, state, inspection)) return "screen_origin_changed" as const;
    if (placed.has(state) && step.fields.length > 0 && !(yield* placedRow(run, state, inspection)))
      return "ambiguous_match" as const;
    const refused = yield* admitScreen(run.as, run.replay, state.step, inspection.page, inspection);
    if (refused !== undefined) run.admission = refused;
    return refused ?? inspection;
  }).pipe(Effect.tap((shown) => Effect.sync(() => typeof shown === "string" && run.checks.set(state.key, shown))));

/** The states whose code is typed by place (`byPlace`). */
const placed = new WeakSet<StateEntry>();

/**
 * A code state's row as its look holds it: one code box with a count, a row of one-character
 * boxes (`row`), else as many code boxes as it shows.
 */
const codeRowOf = (state: StateEntry) => {
  const { boxes } = state.fingerprint;
  const row = boxes.length === 1 && boxes[0]?.count !== undefined;
  return { row, count: row ? (boxes[0]?.count ?? 0) : boxes.length };
};

/**
 * Whether a state typed by place shows its row as taken: each field the next box of the row, none
 * labelled for a PIN, a social security number or a date (`isCodeRowByPlace`), and no box at the
 * place after it, as a box the scan does not count, such as one drawn transparent, would put every
 * character a box over.
 */
const placedRow = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  inspection: AutofillInspection,
) =>
  Effect.gen(function* () {
    const { row, count } = codeRowOf(state);
    if (!isCodeRowByPlace(inspection.screen.fields, count, row)) return false;
    const after = yield* run.input.hooks.inspect({ fields: codeRowFields(count + 1, row).slice(count) });
    return "outcome" in after && after.reason === "not_found";
  });

/**
 * `shownOn` within the step wait, or until `until`, as a recipe screen's wait looks: controls not
 * shown yet (`notShownYet`: absent, not yet editable, in a pop-up that closed, or matching more than
 * one element on a page that redraws once a step ran) are looked for again, and a page call that
 * failed is tried once more after a short settle (`inspectSettled`); any other refusal stands at
 * once. Controls absent, which a challenge may hide, get the host's challenge look once, after they
 * stayed missing `landingSettleMs` from the start of the wait, whatever the page did meanwhile, and
 * again at the wait's end: a challenge it can't clear ends the replay, and one it cleared gives the
 * controls the step wait again.
 */
const shownWithin = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  step: AutofillStep,
  until?: number,
) =>
  Effect.gen(function* () {
    const start = yield* now;
    let deadline = until ?? start + run.replay.timing.stepWaitMs;
    let gate = run.input.hooks.challenge;
    let looked = false;
    for (;;) {
      const shown = yield* shownOn(run, state, step, (asked) => inspectSettled(run.input, asked));
      if (typeof shown !== "string") return shown;
      const at = yield* now;
      const look =
        gate === undefined || shown !== "not_found"
          ? undefined
          : at >= deadline
            ? "deadline"
            : !looked && at - start >= landingSettleMs
              ? "early"
              : undefined;
      if (gate !== undefined && look !== undefined) {
        looked = true;
        const challenge = yield* lookForChallenge(run, gate, look);
        if (typeof challenge === "object") return challenge;
        if (challenge === "cleared") {
          gate = undefined;
          deadline = (yield* now) + run.replay.timing.stepWaitMs;
        }
      }
      const due = (yield* now) >= deadline;
      if (due || !notShownYet(run.replay.progress, { reason: shown }, due)) return shown;
      yield* pause(run);
    }
  });

/** Whether a look shows a code box. */
const showsCode = (fingerprint: StateFingerprint) => fingerprint.boxes.some((box) => box.kind === "code");

/** Whether a known state has the whole look `look`, its step telling what its boxes take (`Look`). */
const looksLike = (look: Look) => (state: StateEntry) => sameFingerprint(state, look);

/** Whether a known state has the page's look as the page reads, not only on its top (`readsOn`). */
const plainly = (state: StateEntry, page: StateFingerprint) => sameFingerprint(state, page) && !readsOn(page, state);

/**
 * Whether a page that has a state's look only as read on its top origin (`readsOn`) is not that
 * state: another state the login may take (`forLogin`) has the page's look plainly (`plainly`), or
 * the state's controls don't show there or the origin rule refuses them (`shownOn`), which leaves
 * no refusal of its own.
 */
const apartFrom = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  page: StateFingerprint,
) =>
  Effect.gen(function* () {
    if (run.input.library.states.some((other) => other !== state && forLogin(run, other) && plainly(other, page)))
      return true;
    const admission = run.admission;
    const shown = yield* shownOn(run, state, resolved(run, state.step));
    run.admission = admission;
    return typeof shown === "string";
  });

/**
 * Whether a state's step takes a private answer and its look holds no words of the page's message,
 * which may hold its question (`noteSignInState`): none, or its shape alone.
 */
const untold = (state: StateEntry) => !/\p{L}/u.test(state.fingerprint.message ?? "") && takesPrivateAnswer(state);

/** Whether a state's step takes a private answer. */
const takesPrivateAnswer = (state: StateEntry) =>
  state.step.fields.some((field) => "slot" in field && field.slot === "private_answer");

/** Whether a known state has the look `look`, one noted without its question (`untold`) whatever its message. */
const lookedFor = (state: StateEntry, look: StateFingerprint) =>
  untold(state)
    ? sameFingerprint(
        { ...state, fingerprint: { ...state.fingerprint, message: undefined } },
        withOpenerLook({ ...look, message: undefined }, { ...openerLook(look), message: undefined }),
      )
    : sameFingerprint(state, look);

/**
 * A state's look, one noted without its question (`untold`) with the message the page showed when
 * this replay last reached it, as a look noted with that question reads.
 */
const seenLook = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
): { readonly fingerprint: StateFingerprint; readonly step: AutofillRecipeStep } => {
  if (!untold(state)) return state;
  const { message: _shape, ...look } = state.fingerprint;
  const message = run.asked.get(state.key)?.at(-1)?.message;
  return { fingerprint: message === undefined ? look : { ...look, message }, step: state.step };
};

/**
 * The questions a step's private-answer fields show, as its inspection read them by their recorded
 * selectors, else their labels; undefined where one shows neither.
 */
const questionOf = (inspection: AutofillInspection) => {
  const questions = inspection.screen.fields
    .filter((field) => field.slot === "private_answer")
    .map((field) => field.questionText ?? (field.label || undefined));
  return questions.every((question) => question !== undefined) ? JSON.stringify(questions) : undefined;
};

/** Whether a page asks a question (`questionOf`) this replay answered, as a site asks after a wrong answer. */
const askedBefore = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  inspection: AutofillInspection,
) => {
  const question = questionOf(inspection);
  return question !== undefined && [...run.asked.values()].flat().some((visit) => visit.question === question);
};

/**
 * A state noted without its question (`untold`) that the page shows, of its look whatever the
 * page's message (`lookedFor`), in the order this login takes them (`ranked`), one this replay has
 * not acted in or that the sign-in learned to come after the state acted in last (`next`), whose
 * controls show on its recorded origin and whose question (`questionOf`) is none this replay
 * answered; one whose question can't be read only while it answered none. Its refusals count for
 * nothing, so a page no state is still ends as an unknown state.
 */
const askedHere = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fingerprint: StateFingerprint,
  after: StateEntry | undefined,
  next: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const told = (state: StateEntry) =>
      untold(state) &&
      lookedFor(state, fingerprint) &&
      !readsOn(fingerprint, state) &&
      (!run.visited.includes(state.key) || next.has(state.key)) &&
      (after !== undefined || run.input.inPlace !== true || leadsToNewMarker(run, state));
    const answered = [...run.asked.values()].flat().map((visit) => visit.question);
    for (const state of ranked(run, run.input.library.states.filter(told), told, next, fingerprint)) {
      const shown = yield* shownOn(run, state, resolved(run, state.step));
      if (typeof shown === "string") continue;
      const question = questionOf(shown);
      if (question === undefined ? answered.length === 0 : !answered.includes(question))
        return { state, inspection: shown } satisfies Shown;
    }
    return undefined;
  });

/**
 * In place (`inPlace`), whether a state sits in a pop-up, where it is told by its controls there:
 * the page read is the one that opened it, which tells nothing of the pop-up.
 */
const inPopup = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) => run.input.inPlace === true && state.step.popup !== undefined;

/**
 * The markers that may sign the replay in: each one, or in place (`inPlace`) only those the
 * states it acted in led to, through the states after them, and the page did not show before it
 * acted (`shownBefore`), so a page signed in already, as a step-up's is, never ends it, nor does
 * the marker of another sign-in.
 */
const markersNow = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) => {
  if (run.input.inPlace !== true) return run.markers;
  const reached = new Set(run.visited);
  const queue = [...reached];
  for (const at of queue)
    for (const { from, to } of run.input.library.transitions)
      if (from === at && !reached.has(to)) {
        reached.add(to);
        queue.push(to);
      }
  return run.markers.filter((marker) => reached.has(marker.key) && !run.shownBefore.has(marker.key));
};

/**
 * In place (`inPlace`), whether a state leads, through the states after it, to a marker the page
 * did not show before the replay acted (`shownBefore`): only such a state is acted in at the
 * start, so a step-up page that looks like a state of the site's own sign-in, whose marker shows
 * there already, has nothing typed into it.
 */
const leadsToNewMarker = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) => {
  const markers = new Set(run.markers.filter((marker) => !run.shownBefore.has(marker.key)).map((marker) => marker.key));
  const reached = new Set([state.key]);
  const queue = [state.key];
  for (const at of queue)
    for (const { from, to } of run.input.library.transitions)
      if (from === at && !reached.has(to)) {
        if (markers.has(to)) return true;
        reached.add(to);
        queue.push(to);
      }
  return false;
};

/**
 * A marker verified in full; in place (`inPlace`) on the page as it is, its account page
 * (`openPath`) never opened, as the task's page must stay.
 */
const verifyMarker = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  marker: SignedInEntry,
) =>
  run.replay.verify(
    run.input.inPlace === true
      ? {
          ...(marker.selector === undefined ? {} : { selector: marker.selector }),
          ...(marker.urlPath === undefined ? {} : { urlPath: marker.urlPath }),
        }
      : marker,
  );

/** `matchState`'s refusal where none of the login's own states shows, as an unknown state. */
const ownStateNotShown = "own_state_not_shown";

/** Whether a state's step types a password. */
const typesPassword = (state: StateEntry) =>
  state.step.fields.some((field) => "slot" in field && field.slot === "password");

/** Whether the login may take a state: one that types a password never, for a code login (`loginWay`). */
const forLogin = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) => run.input.loginWay?.way !== "code" || !typesPassword(state);

/**
 * A state and the states it leads to, through the states after them, nearest first: the sign-in
 * on from it, judged whole as a tool's sign-in path is.
 */
const onFrom = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) => {
  const { states, transitions } = run.input.library;
  const on = [state];
  for (const at of on)
    for (const { from, to } of transitions) {
      const next = from === at.key ? states.find((known) => known.key === to) : undefined;
      if (next !== undefined && !on.includes(next)) on.push(next);
    }
  return on;
};

/**
 * Whether a state is on the login's way, as a tool's sign-in path is of a password login's way
 * when any of its screens types a password and of a code login's when none does: for a password
 * login it types a password or leads to one (`onFrom`); for a code login it leads to a signed-in
 * marker through states none of which types a password.
 */
const onWay = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  way: "password" | "code",
) => {
  if (way === "password") return onFrom(run, state).some(typesPassword);
  const { states, transitions, signedIn } = run.input.library;
  const on = typesPassword(state) ? [] : [state.key];
  for (const at of on)
    for (const { from, to } of transitions) {
      if (from !== at || on.includes(to)) continue;
      if (signedIn.some((marker) => marker.key === to)) return true;
      const next = states.find((known) => known.key === to);
      if (next !== undefined && !typesPassword(next)) on.push(to);
    }
  return false;
};

/**
 * Whether the first identifier field of the sign-in on from a state (`onFrom`) takes the login's
 * kind, as a tool's sign-in path's first identifier fits a login: a username's, whose shape no field
 * can tell, any; else one that accepts that kind, or a username alone, which any login's identifier
 * is. Undefined where no identifier field comes on from it.
 */
const takesKind = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  kind: PrimaryIdentifierKind,
) => {
  const accepts = onFrom(run, state)
    .flatMap((known) => known.step.fields)
    .flatMap((field) => ("accepts" in field ? [field.accepts.filter((taken) => taken !== "private_identifier")] : []))
    .find((taken) => taken.length > 0);
  return accepts === undefined
    ? undefined
    : kind === "username" || accepts.includes(kind) || accepts.every((taken) => taken === "username");
};

/**
 * Known states that share one look (`alike`), in the order this login takes them. Where its
 * own route, the states it last signed in through (`choices.states`), holds a state with that look
 * besides the one it last acted in, unless that one is looked for again, only its own are taken,
 * in their order there from the last state it acted in that the route holds, then the earlier ones:
 * a login never goes on along another login's route, so one whose own state no longer shows stops
 * there, for a repair of its own, but where a box its own state types is gone and a look-alike
 * learned after it shows by the step wait (`matchState`). Otherwise first a state whose picked
 * method is the login's (`choices.method`, else `rankMethod`), then one the last state led to, or
 * at the start one no state leads to (`next`), then the most recently learned, as a library holds
 * its states in the order learned. Given the page's look (`page`), a state whose recorded instruction and ways stand
 * further from the page's than another's do (`toldApart`) goes after the rest, next after the
 * login's own route; one recorded without them is never moved by them. Given how the login signs
 * in (`loginWay`), as a host takes a tool's path of the login's way, next one off its way goes
 * after the rest where another is on it (`onWay`), until a password login acted in a state that
 * types the password; then, as a host takes the first path whose identifier takes the login's own
 * kind, else one it holds, one whose first identifier field takes neither goes after one that takes
 * a kind it holds, which goes after one that takes its own (`takesKind`). Each only moves a state
 * back, and only where the look offers a state that fits better, so a look-alike from earlier or
 * later in a sign-in, or one with no identifier field on from it, keeps its place. A code login
 * takes no state that types a password (`forLogin`). In place (`inPlace`), the route
 * takes no part, as a step-up is no part of the login's own sign-in.
 */
const ranked = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  candidates: readonly StateEntry[],
  alike: (state: StateEntry) => boolean,
  next: ReadonlySet<string> = new Set(),
  page?: StateFingerprint,
) => {
  const route = run.input.choices?.states ?? [];
  const method = run.input.choices?.method ?? run.input.rankMethod;
  const { loginWay } = run.input;
  const { states } = run.input.library;
  const taken = candidates.filter((state) => forLogin(run, state));
  // The state last acted in, when it is not looked for again, leaves the route no say: where its
  // page stays, the route goes no further there, so a look-alike a repair learned after it may go on.
  const last = run.visited.at(-1);
  // In place, the route is the login's own sign-in's, of which a step-up is no part.
  const own =
    run.input.inPlace !== true &&
    states.some(
      (state) =>
        (state.key !== last || candidates.includes(state)) &&
        route.includes(state.key) &&
        alike(state) &&
        forLogin(run, state),
    );
  const picks = (state: StateEntry) =>
    method !== undefined && state.step.methods?.find((option) => option.selector === state.step.submit)?.method === method;
  // Along the route from the last state acted in that it holds, so a look the route holds twice
  // goes on, after a page of another login's too.
  const at = route.indexOf([...run.visited].reverse().find((key) => route.includes(key)) ?? "");
  const along = (state: StateEntry) => {
    const index = route.indexOf(state.key);
    return index > at ? index - at : route.length + index;
  };
  const told = (state: StateEntry) => (page === undefined ? undefined : toldApart(state.fingerprint, page));
  const nearest = Math.min(...taken.flatMap((state) => told(state) ?? []));
  // A password login's way is behind it once it acted in a state that types the password.
  const way =
    loginWay?.way === "code" ||
    (loginWay?.way === "password" && !states.some((state) => run.visited.includes(state.key) && typesPassword(state)))
      ? loginWay.way
      : undefined;
  const offWay =
    way !== undefined && taken.some((state) => onWay(run, state, way))
      ? (state: StateEntry) => !onWay(run, state, way)
      : () => false;
  // How well a state's first identifier takes the login's kinds: its own (0), another it holds (1),
  // neither (2); undefined with no identifier field on from it, or no kind given.
  const fit = (state: StateEntry) => {
    const kind = loginWay?.kind;
    const primary = kind === undefined ? undefined : takesKind(run, state, kind);
    if (primary !== false) return primary === undefined ? undefined : 0;
    return loginWay?.heldKinds?.some((held) => takesKind(run, state, held) === true) === true ? 1 : 2;
  };
  const best = Math.min(...taken.flatMap((state) => fit(state) ?? []));
  const order = (state: StateEntry) => [
    own ? along(state) : 0,
    Number((told(state) ?? nearest) > nearest),
    Number(offWay(state)),
    Number.isFinite(best) ? (fit(state) ?? best) - best : 0,
    Number(!picks(state)),
    Number(!next.has(state.key)),
    -states.indexOf(state),
  ];
  return taken
    .filter((state) => !own || route.includes(state.key))
    .map((state) => ({ state, by: order(state) }))
    .sort((a, b) => {
      const at = a.by.findIndex((value, index) => value !== b.by[index]);
      return at < 0 ? 0 : (a.by[at] ?? 0) - (b.by[at] ?? 0);
    })
    .map(({ state }) => state);
};

/**
 * Whether the page shows again, after something went out, a state acted in: `state` itself, or
 * a look-alike of one acted in whose own recorded controls show now, as a recording that names the
 * same control by another selector or picks another method does. It is never acted in again.
 */
const returnedTo = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) =>
  Effect.gen(function* () {
    if (!run.replay.progress.anythingSent && run.replay.sent.maySent.size === 0) return false;
    for (const other of run.input.library.states) {
      if (!run.visited.includes(other.key) || !sameFingerprint(other, state)) continue;
      if (other === state) return true;
      if (typeof (yield* shownOn(run, other, resolved(run, other.step))) !== "string") return true;
    }
    return false;
  });

/** Whether a state's step types a password or identifier this replay saw go out. */
const typesSent = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) =>
  resolved(run, state.step).fields.some(
    (field) => (field.slot === "password" || isIdentifier(field.slot)) && run.replay.sent.seenSent(field.slot),
  );

/**
 * The states a sign-in learned to come after `after` that this replay has not acted in: a page
 * that looks like one acted in, where a sign-in learned another step, is that state, not the one
 * acted in come back. Never one that would type again a password or identifier that went out
 * (`typesSent`), nor one that may have the site send something again: a press alone that may send
 * a code or link (`sendsOnPress`), a method choice or an approval; and none after an approval,
 * whose page stays while the owner answers. Without `throughChoice`, a press alone is judged
 * through no method choice it leads to (`sendsOnPress`), as that choice's own pick has the site send.
 */
const learnedNext = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  after: StateEntry | undefined,
  throughChoice = true,
) => {
  if (after?.step.approval !== undefined) return [];
  const next = new Set(
    run.input.library.transitions.filter((t) => t.from === after?.key).map((t) => t.to),
  );
  return run.input.library.states.filter(
    (state) =>
      next.has(state.key) &&
      !run.visited.includes(state.key) &&
      !typesSent(run, state) &&
      state.step.approval === undefined &&
      state.step.methods === undefined &&
      (resolved(run, state.step).fields.length > 0 || !sendsOnPress(run, state, false, throughChoice)),
  );
};

/**
 * The host's challenge look (`gate`), heard as `challenge_look`: `cleared`, `none`, or the
 * replay's end at a challenge the host can't clear (`challenge_unsolved`). Once it cleared one, the
 * host may send the step the replay ran last again (`hosted.resubmit`), as after a recipe screen's.
 */
const lookForChallenge = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  gate: NonNullable<SignInStatesReplayInput<E, V, L>["hooks"]["challenge"]>,
  look: "early" | "deadline",
) =>
  Effect.gen(function* () {
    const challenge = yield* run.replay.clearThenResubmit(gate);
    yield* run.input.emit({ stage: "challenge_look", look, outcome: challenge?.outcome ?? "none" });
    if (challenge === undefined) return "none" as const;
    if (challenge.outcome === "cleared") return "cleared" as const;
    run.replay.progress.challenge = challenge.vendor;
    return stopped(run, "challenge_unsolved", { challenge: challenge.vendor });
  });

/** Whether the login's own route (`choices.states`) holds `next` right after `state`. */
const routeNext = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  next: StateEntry,
) => {
  const route = run.input.choices?.states ?? [];
  return route.some((key, index) => key === state.key && route[index + 1] === next.key);
};

/**
 * The first learned look-alike of the state just acted in (`learnedNext`) that the page is, or in
 * place one in a pop-up (`inPopup`), and whose controls show, in the order this login takes them
 * (`ranked`): one that types something (`typing`), and a press alone only where that state's own
 * press alone was made (`pressing`), in place of it once more, once its own control shows and differs
 * from that state's, as a recipe presses its next screen's button once it shows; never one that
 * presses that state's own control, as that press would go out once more after it. Before the step
 * wait (`routed`), only a press alone the login's own route holds right after that state
 * (`routeNext`), as another login's press may lead elsewhere while that state's own may still be
 * under way. After a state that picked no method, so had the site send nothing by a pick, a press
 * alone that leads to a method choice is taken (`learnedNext`), as the choice's own pick sends.
 * With `again`, given only where the page was judged that state again by its look, never for a state
 * in a pop-up judged by its boxes alone, a look-alike with that state's own recorded look is the page
 * too where none the login may take has the page's look plainly, as the look the page had when that
 * state was taken, such as by its control alone, may differ from it.
 */
const learnedAlike = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  after: StateEntry,
  fingerprint: StateFingerprint,
  allowed: {
    readonly typing: boolean;
    readonly pressing: boolean | "routed";
    readonly sent: boolean;
    readonly again?: true;
  },
) =>
  Effect.gen(function* () {
    const plain = (state: StateEntry) => plainly(state, fingerprint) || inPopup(run, state);
    // One the page has the look of only as read on its top origin (`readsOn`) only where none other
    // the login may take (`forLogin`) is.
    const afterIt = learnedNext(run, after, after.step.methods !== undefined);
    const told = afterIt.some((state) => forLogin(run, state) && plain(state))
      ? plain
      : (state: StateEntry) =>
          sameFingerprint(fingerprint, state) ||
          inPopup(run, state) ||
          (allowed.again === true && sameFingerprint(state, after));
    const learned = afterIt.filter(told);
    for (const next of ranked(run, learned, told, undefined, fingerprint)) {
      const types = resolved(run, next.step).fields.length > 0;
      const presses = allowed.pressing === "routed" ? routeNext(run, after, next) : allowed.pressing;
      if (!(types ? allowed.typing : presses && next.step.submit !== after.step.submit)) continue;
      // After a press that may have had a code or link sent (`sent`), one that takes no code and
      // whose own press may have one sent could have the site send a second.
      if (types && allowed.sent && !takesCodeIn(run, next) && sendsOnPress(run, next)) continue;
      const shown = yield* shownOn(run, next, resolved(run, next.step));
      if (typeof shown !== "string") return { state: next, inspection: shown } satisfies Shown;
    }
    return undefined;
  });

/**
 * Whether a state that types nothing may be told by its control and address alone (`byControl`)
 * where neither it nor the page shows a box: it presses one recorded control, with no method,
 * choice, approval or pop-up, and its press has the site send nothing the library knows of
 * (`sendsOnPress`), so taking it never has anything sent twice.
 */
const pressesOnly = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) => {
  const { step } = state;
  return (
    step.submit !== undefined &&
    step.fields.length === 0 &&
    step.methods === undefined &&
    step.choice === undefined &&
    step.approval === undefined &&
    step.popup === undefined &&
    !sendsOnPress(run, state)
  );
};

/**
 * At the start, the first state that types nothing, such as a choice of account, that leads to
 * `state` on its own page: `state` is not taken then, as the page may still draw that first
 * state's control and looks like `state` until then, and the recipe replay never passes a screen
 * that types nothing for a later one on its page. A login the page never shows that choice goes
 * on at the step wait (`waited`) only where `state` types an identifier, which says the account
 * itself; else it stops there with the choice's own refusal (`matchState`), never pressing a later
 * state's control, such as a Continue shown beside the choice, or typing a password, for the
 * account the page picked. One whose own route (`choices.states`) holds `state` but not that first
 * state, and a replay in place, on the login's own session, never wait for it. A `state` so held
 * back still counts for the login's own route where states of its look are taken (`ranked`), so a
 * look-alike that route leaves out, such as another login's method choice no choice leads to, is
 * never taken in its place.
 */
const firstChoice = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  after: StateEntry | undefined,
  waited: boolean,
) => {
  const { states, transitions } = run.input.library;
  if (after !== undefined || run.input.inPlace === true) return undefined;
  if (waited && resolved(run, state.step).fields.some((field) => isIdentifier(field.slot))) return undefined;
  const route = run.input.choices?.states ?? [];
  return states.find(
    (first) =>
      first.step.fields.length === 0 &&
      transitions.some(({ from, to }) => from === first.key && to === state.key) &&
      (route.includes(first.key) || !route.includes(state.key)) &&
      !transitions.some(({ to }) => to === first.key) &&
      sameAddress(first.step.page, state.step.page),
  );
};

/** Whether two absolute URLs share their host and path. */
const sameAddress = (a: string, b: string) => {
  const left = URL.parse(a);
  const right = URL.parse(b);
  return left !== null && right !== null && left.host === right.host && left.pathname === right.pathname;
};
/** Whether a page is at a recorded step's page, as a state told by its control is (`addresses`). */
type At = (page: string, step: AutofillRecipeStep) => boolean;
/**
 * The ways a page is at a state's recorded page, in the order a state told by its control is
 * looked for: the same host and path, as first; then as the recipe replay tells a recorded
 * screen's page (`matchesRecorded`), a segment recorded `*` (`anySegments`) taking any, a trailing
 * slash but the root's dropped from both, and a workspace step's path on the workspace origin this
 * replay knows, or while it knows none one that passes its gates.
 */
const addresses = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
): readonly At[] => [(page, step) => sameAddress(page, step.page), run.replay.matchesRecorded];
/**
 * Whether an absolute URL has no hash: a control's inspection reads its page's origin and path
 * alone, so it can never confirm a hash route.
 */
const hashless = (url: string) => URL.parse(url)?.hash === "";

/**
 * Where no known state has the page's whole look, the known state the page is by the controls its
 * step types and presses, as the recipe replay finds a recorded screen, as one page shows other
 * labels, boxes or another main message in another browser or place, while nothing this sign-in
 * typed may have reached the site: a state that types, or one with no box that presses only
 * (`pressesOnly`) on a page with none, whose identifier boxes take what the page's do
 * (`takesAgree`), with the page's top origin, at its recorded page (`at`) as the last marker check
 * read the address (`page`), neither address with a hash, and, on the page of the state just acted
 * in, one that state led to; never the state just acted in nor one acted in that came back
 * (`returnedTo`), nor at the start one a first state that types nothing leads to on its page
 * (`firstChoice`). Why each other such state was not taken is noted (`checks`). They are taken in
 * the order this login takes states of one look (`ranked`), so a route that holds one there besides
 * the state last acted in takes only its own: the first whose controls show, one match each on its
 * recorded origin, on a page at its recorded page whose live address, as the inspection read it,
 * has no hash either. With no address read, none.
 */
const byControl = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fingerprint: StateFingerprint,
  after: StateEntry | undefined,
  skip: StateEntry | undefined,
  next: ReadonlySet<string>,
  at: At,
  waited: boolean,
) =>
  Effect.gen(function* () {
    const { page } = run;
    if (page === undefined || !hashless(page) || mayHaveSent(run) || run.replay.sent.maySent.size > 0) return undefined;
    const stayed = after !== undefined && at(page, after.step);
    // Each state here counts for the login's own route, one that came back too, as `ranked` reads
    // it, which leaves out the state last acted in as it does for a look.
    const offPlace = (state: StateEntry) =>
      !hashless(URL.parse(state.step.page, page)?.href ?? "") || !at(page, state.step)
        ? "address"
        : stayed && !next.has(state.key)
          ? "not_next"
          : undefined;
    const pressable = (state: StateEntry) =>
      state.fingerprint.top === fingerprint.top &&
      (state.step.fields.length > 0 ||
        (fingerprint.boxes.length === 0 && state.fingerprint.boxes.length === 0 && pressesOnly(run, state))) &&
      takesAgree(state, fingerprint, true);
    const here = (state: StateEntry) => pressable(state) && offPlace(state) === undefined;
    const pressing: StateEntry[] = [];
    for (const state of run.input.library.states) {
      if (state === skip || !pressable(state)) continue;
      const check =
        offPlace(state) ??
        (firstChoice(run, state, after, waited) !== undefined
          ? "held_back"
          : (yield* returnedTo(run, state))
            ? "returned"
            : undefined);
      if (check === undefined) pressing.push(state);
      else run.checks.set(state.key, check);
    }
    for (const state of ranked(run, pressing, here, next)) {
      const found = yield* shownOn(run, state, resolved(run, state.step));
      const moved =
        found === "popup_missing" ? yield* inMainTab(run, state, fingerprint) : undefined;
      const inspection = moved?.inspection ?? found;
      const taken = moved?.state ?? state;
      // The live address as the inspection read it, whose hash a host's marker check may leave out.
      if (
        typeof inspection !== "string" &&
        inspection.url !== undefined &&
        hashless(inspection.url) &&
        at(inspection.page, taken.step)
      ) {
        if (moved !== undefined) {
          run.input = { ...run.input, library: moved.library };
          run.mainTab = true;
          // The recipe this replay built moves too: its checks and marker reads take each state's
          // step from it, by the state's place in the library.
          const steps = run.as.recipe.steps as AutofillRecipeStep[];
          for (const [index, step] of steps.entries())
            if (moved.library.states[index]?.step.popup === undefined)
              steps[index] = withoutPopup(step);
        }
        return { state: taken, inspection, by: "control" } satisfies Shown;
      }
    }
    return undefined;
  });

/** A look or a step without its pop-up, as the main tab shows it. */
const withoutPopup = <S extends { readonly popup?: unknown }>({ popup: _popup, ...rest }: S) =>
  rest;

/**
 * A known state in a pop-up whose controls found no pop-up open (`popup_missing`) on a page read
 * in the main tab, as a login page may show in its main tab the screens a site's link opens in a
 * pop-up: the library with every state of that pop-up in the main tab, its look and step without
 * the pop-up, as a host's check of a pop-up's steps in the main tab moves them, with that state
 * and its controls as they show there, on its own origin (`shownOn`); else none, the state's
 * refusal kept as `popup_missing`. Only once in a replay (`mainTab`), and only where `byControl`
 * looks, before anything may have been sent.
 */
const inMainTab = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  fingerprint: StateFingerprint,
) =>
  Effect.gen(function* () {
    const origin = state.step.popup?.origin;
    if (origin === undefined || fingerprint.popup === true || run.mainTab) return undefined;
    const { library } = run.input;
    const states = library.states.map((other): StateEntry =>
      other.step.popup?.origin === origin
        ? { ...other, fingerprint: withoutPopup(other.fingerprint), step: withoutPopup(other.step) }
        : other,
    );
    const moved = states[library.states.indexOf(state)] as StateEntry;
    const { refused } = run;
    const inspection = yield* shownOn(run, moved, resolved(run, moved.step));
    if (typeof inspection !== "string")
      return { state: moved, inspection, library: { ...library, states } };
    // Why the state was not the page stays that no pop-up opened.
    run.refused = refused;
    run.checks.set(state.key, "popup_missing");
    return undefined;
  });

/**
 * Whether a state's recorded buttons tell its page from another at its address that shows its
 * control: two or more, not each a lone word the scan masks alike (`~`), as "Continue", "Next" and
 * "OK" read.
 */
const toldByButtons = (state: StateEntry) => {
  const buttons = state.fingerprint.buttons ?? [];
  return buttons.length >= 2 && buttons.some((label) => label !== "~");
};

/**
 * Once anything this sign-in typed may have reached the site, where no known state has the page's
 * whole look, the known state a page with no box is by the control it presses, as a page after the
 * login whose words the site changed, such as one asking to remember the browser: only one the
 * state just acted in led to (`learnedNext`) that shows no box and presses only (`pressesOnly`),
 * and none while a control that state pressed, its submit or a method, still shows, as another
 * state's selector may name that same control, so nothing that state sent goes out again; with the
 * page's whole look but its message, its buttons as recorded (`toldByButtons`), so another page at
 * that address with the same control, such as one asking for more, is none of it; at its recorded
 * page (`at`) as the last marker check read the address, neither with a hash, and never one acted
 * in that came back (`returnedTo`). They are taken in the order this login takes states of one look
 * (`ranked`), the first whose control shows as `byControl` takes one.
 */
const ledToByControl = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fingerprint: StateFingerprint,
  after: StateEntry | undefined,
  next: ReadonlySet<string>,
  at: At,
) =>
  Effect.gen(function* () {
    const { page } = run;
    if (
      after === undefined ||
      fingerprint.boxes.length > 0 ||
      page === undefined ||
      !hashless(page) ||
      (!mayHaveSent(run) && run.replay.sent.maySent.size === 0)
    )
      return undefined;
    // The page's look but its message, which is where a site rewords such a page, as either reads
    // it: a page read apart from a dialog or notice keeps the page's message as its instruction.
    const unworded = { ...fingerprint, message: undefined, instruction: undefined };
    const here = (state: StateEntry) =>
      sameFingerprint({ ...state.fingerprint, message: undefined, instruction: undefined }, unworded) &&
      toldByButtons(state) &&
      state.fingerprint.boxes.length === 0 &&
      pressesOnly(run, state) &&
      hashless(URL.parse(state.step.page, page)?.href ?? "") &&
      at(page, state.step);
    const pressing: StateEntry[] = [];
    for (const state of learnedNext(run, after))
      if (here(state) && !(yield* returnedTo(run, state))) pressing.push(state);
    if (pressing.length === 0) return undefined;
    for (const pressed of [after.step.submit, ...(after.step.methods ?? []).map((option) => option.selector)])
      if (pressed !== undefined && !("outcome" in (yield* run.input.hooks.inspect({ fields: [], submit: pressed }))))
        return undefined;
    for (const state of ranked(run, pressing, here, next)) {
      const inspection = yield* shownOn(run, state, resolved(run, state.step));
      if (
        typeof inspection !== "string" &&
        inspection.url !== undefined &&
        hashless(inspection.url) &&
        at(inspection.page, state.step)
      )
        return { state, inspection, by: "control" } satisfies Shown;
    }
    return undefined;
  });

/**
 * Where no known state has the page's whole look, nor one by its control alone (`byControl`), the
 * method choice a page with no box is, as a recipe finds its method screen by any of its methods'
 * controls (`screenProbes`), so a chooser that offers one login other methods than the one it was
 * learned on is still that choice: a state with no box whose step lists methods, with the page's
 * top origin and main message, never one acted in nor at the start one a first state that types
 * nothing leads to on its page (`firstChoice`), taken in the order this login takes states of one
 * look (`ranked`), the first one of whose method controls shows, one match on its recorded
 * origin (`shownOn`). It then picks among its methods as recorded (`methodFor`). None once this
 * replay picked a method (`chosen`), nor right after a method choice (`after`), whatever it picked:
 * a chooser still drawn after that pick, pressed again, may have the site send once more, as a
 * learned look-alike is never a method choice (`learnedNext`).
 */
const byMethods = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fingerprint: StateFingerprint,
  after: StateEntry | undefined,
  next: ReadonlySet<string>,
  waited: boolean,
) =>
  Effect.gen(function* () {
    if (fingerprint.boxes.length > 0 || run.replay.progress.chosen !== undefined || after?.step.methods !== undefined)
      return undefined;
    const here = (state: StateEntry) =>
      state.fingerprint.boxes.length === 0 &&
      state.step.methods !== undefined &&
      state.fingerprint.top === fingerprint.top &&
      state.fingerprint.message === fingerprint.message;
    const choices = run.input.library.states.filter(
      (state) => here(state) && firstChoice(run, state, after, waited) === undefined && !run.visited.includes(state.key),
    );
    for (const state of ranked(run, choices, here, next, fingerprint))
      for (const { selector } of state.step.methods ?? []) {
        const popup = state.step.popup === undefined ? {} : { popup: state.step.popup };
        const shown = yield* shownOn(run, state, { fields: [], submit: selector, ...popup });
        if (typeof shown !== "string") return { state, inspection: shown, by: "methods" } satisfies Shown;
      }
    return undefined;
  });

/**
 * Whether an approval `after` led to, other than a hand-off, is one this login takes there: one its
 * own route (`choices.states`) holds, or any where it has none, as the recipe replay has only its
 * recipe's own approval screen; in place, any.
 */
const ownApproval = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  next: ReadonlySet<string>,
  state: StateEntry,
) => {
  const route = run.input.inPlace === true ? [] : (run.input.choices?.states ?? []);
  return (
    next.has(state.key) &&
    state.step.approval !== undefined &&
    state.step.approval !== "handoff" &&
    (route.length === 0 || route.includes(state.key))
  );
};

/**
 * An approval state's controls on the page, where the recipe replay admits the page as its
 * approval screen (`approvalScreen`): its recorded page, or any other page of that page's origin
 * that is no recorded state's page nor the entry, shows no password field, no credential screen
 * that came back and no marker yet, as a site's approval page may hold a code of its own in its path.
 */
const approvalShown = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) =>
  Effect.gen(function* () {
    const shown = yield* shownOn(run, state, resolved(run, state.step));
    if (typeof shown === "string") return undefined;
    const recorded = resolvedPage(state.step, run.replay.progress.workspace) ?? state.step.page;
    return (yield* approvalScreen(run.as, run.replay, state.step, recorded, shown.page)) === "admitted"
      ? shown
      : undefined;
  });

/**
 * Where nothing else is, an approval the state just acted in led to that this login takes there
 * (`ownApproval`), on a page with no box the recipe replay admits as its approval screen
 * (`approvalShown`) other than its own recorded page, where it is told by its look, so a page of
 * another look there, such as an error, is none; never one acted in, taken in the order this login
 * takes them (`ranked`). One the login's own route names next is taken once the page settled
 * (`loose`), as a hand-off it names is (`handOffAfter`); any other only at the step wait (`waited`),
 * as a page the site shows a moment before a known one is no approval.
 */
const byApproval = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fingerprint: StateFingerprint,
  after: StateEntry | undefined,
  next: ReadonlySet<string>,
  waited: boolean,
) =>
  Effect.gen(function* () {
    if (after === undefined || fingerprint.boxes.length > 0) return undefined;
    const led = (state: StateEntry) => ownApproval(run, next, state) && (waited || routeNext(run, after, state));
    const approvals = run.input.library.states.filter((state) => led(state) && !run.visited.includes(state.key));
    for (const state of ranked(run, approvals, led, next, fingerprint)) {
      const shown = yield* approvalShown(run, state);
      if (shown !== undefined && !run.replay.matchesRecorded(shown.page, state.step))
        return { state, inspection: shown, by: "origin" } satisfies Shown;
    }
    return undefined;
  });

/**
 * A code state of the page's look whose recorded boxes never showed (`missing`, in the order this
 * login takes them), with its code typed by place into the row of code boxes the page shows
 * instead: the first whose step types a code alone, one character a box, into as many fields as
 * its look's one row of code boxes in one frame holds, two or more, as its own step with the row's
 * fields (`codeRowFields`), once they show on its frames and pass its origin rule as that row, at
 * this and every later look (`shownOn`, `placedRow`). Its own submit, Enter or the page's own send
 * then goes as recorded.
 */
const byPlace = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  missing: readonly StateEntry[],
) =>
  Effect.gen(function* () {
    for (const state of missing) {
      const { boxes } = state.fingerprint;
      const { row, count } = codeRowOf(state);
      if (
        count < 2 ||
        state.step.fields.length !== count ||
        !state.step.fields.every((field) => "slot" in field && field.slot === "code") ||
        !boxes.every((box) => box.kind === "code" && box.frame === boxes[0]?.frame)
      )
        continue;
      const typed: StateEntry = { ...state, step: { ...state.step, fields: codeRowFields(count, row) } };
      placed.add(typed);
      const shown = yield* shownOn(run, typed, resolved(run, typed.step));
      if (typeof shown !== "string") return { state: typed, inspection: shown, by: "row" } satisfies Shown;
    }
    return undefined;
  });

/**
 * Where no known state has the page's look and nothing may have gone out, typed or sent by a
 * press, as for a state told by its control alone (`byControl`), a state whose look is the page's
 * with each box it shows filled already counted empty, as a site that kept a login's email shows it
 * filled on a page that asks for the password again: one whose step types each such box by its
 * kind, never the state just acted in, in the order this login takes them (`ranked`), the first
 * whose controls show (`shownOn`). It comes with the page as read with those boxes empty
 * (`observed`), so what its step types there stands as typed (`standingFingerprint`), as on the page
 * it was recorded on.
 */
const byFilled = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  read: ObservedState,
  skip: StateEntry | undefined,
) =>
  Effect.gen(function* () {
    const filled = read.boxes.filter((box) => !box.empty);
    if (filled.length === 0 || mayHaveSent(run) || run.replay.sent.maySent.size > 0) return undefined;
    const boxes = [...read.fingerprint.boxes, ...filled.map(({ empty: _empty, submit: _submit, ...box }) => box)];
    const submit = read.fingerprint.submit || filled.some((box) => box.submit);
    const { top } = read.fingerprint;
    const look = fingerprintOf(
      read.fingerprint.boxes.length > 0 ? { ...read.fingerprint, boxes: boxes.slice(0, 24), submit } : { top, boxes: boxes.slice(0, 24), submit },
    );
    const types = (state: StateEntry) => {
      const fields = resolved(run, state.step).fields;
      return filled.every((box) =>
        fields.some((field) => (box.kind === "identifier" ? isIdentifier(field.slot) : field.slot === box.kind)),
      );
    };
    const here = (state: StateEntry) => state !== skip && types(state) && sameFingerprint(state, look);
    for (const state of ranked(run, run.input.library.states.filter(here), here, undefined, look)) {
      const shown = yield* shownOn(run, state, resolved(run, state.step));
      if (typeof shown !== "string" && !askedBefore(run, shown))
        return {
          state,
          inspection: shown,
          by: "filled",
          observed: { ...read, fingerprint: look, boxes: read.boxes.map((box) => (box.empty ? box : { ...box, empty: true })) },
        } satisfies Shown & { readonly observed: ObservedState };
    }
    return undefined;
  });

/**
 * The keys of the states `after` led to, or at the start of those no state leads to, as a recorded
 * sign-in's first.
 */
const nextKeys = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  after: StateEntry | undefined,
) => {
  const { states, transitions } = run.input.library;
  return new Set(
    after === undefined
      ? states.filter((state) => !transitions.some((t) => t.to === state.key)).map((state) => state.key)
      : transitions.filter((t) => t.from === after.key).map((t) => t.to),
  );
};

/**
 * The known state the page shows: one whose fingerprint it is and whose recorded controls show,
 * one match each, on its recorded origin, in the order this login takes them (`ranked`), never
 * the state just acted in again; in place, one in a pop-up (`inPopup`) that no state leads to, or
 * that `after` led to, whatever the look; at the start, never one a first state that types nothing
 * leads to on its page (`firstChoice`), but at the step wait one that types an identifier; the page
 * of any other is that choice's then: taken where its control shows, else ended with its refusal,
 * as the recipe replay's first screen is. A state acted in before
 * something went out that the page shows again, with no other, is `returned`, unless a sign-in
 * learned it after the last one (`learnedNext`), and before the step wait (`waited`) not while a
 * look-alike so learned has yet to show, as a known next screen that looks the same as an earlier
 * one may still be drawing; such a look-alike is looked for there even where the login's own
 * route, kept before it was learned, leaves it out. With `loose`, states of its look none of whose
 * recorded controls showed may be a code state typed by place into the row the page shows
 * (`byPlace`); with no state of its whole look, the page may be a state told by its controls
 * and address alone (`byControl`), else, once anything may have gone out, one the state
 * just acted in led to (`ledToByControl`), else a method choice told by its methods' controls
 * (`byMethods`), else an approval `after` led to on its recorded origin (`byApproval`), once the
 * page settled where the login's own route names it next and else at the step wait; their refusals
 * count for nothing, so a page no state is still ends as an unknown state. Where none
 * shows and the origin rule refused one whose controls showed (`admission`), that refusal
 * (`refusedOrigin`). Where no state has the page's look, one it has only as read on that state's
 * top origin (`readsOn`) is taken where it shows and is admitted, its refusals counting for
 * nothing. A state noted without its question (`untold`) is taken so only on a page with no
 * message, and else, or acted in again, apart, before one that came back (`askedHere`). None is
 * taken where the page asks a question this replay answered (`askedBefore`). Where the login's own
 * route left other logins' states out and none of its own shows by the step wait (`waited`), for a
 * box its own state types that is gone, as one the site renamed, a look-alike learned after its
 * own that types too, presses the same submit and picks no method is taken in its place, the first
 * whose controls show in the order a login with no route there takes them (`newer`). On a page of
 * code boxes the press just made had the site send a code to (`sent`), the code goes in first: a
 * state is taken only where that press led, or, with `loose`, once the page held still, as a late
 * notice that the site couldn't send it shows first, where it types a code into the boxes the page
 * shows, whatever its text, as one recorded for another method does.
 */
const matchState = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fingerprint: StateFingerprint,
  after: StateEntry | undefined,
  skip: StateEntry | undefined,
  loose: boolean,
  waited = false,
  sent = false,
) =>
  Effect.gen(function* () {
    const { states } = run.input.library;
    run.admission = undefined;
    // Kept from the last pass that looked for states by their control too (`byControl`).
    if (loose) run.checks.clear();
    const next = nextKeys(run, after);
    const learned = learnedNext(run, after);
    const codeSent = sent && showsCode(fingerprint);
    // In place, a state in a pop-up where the route leads is told by its controls, not the look.
    const shows = (state: StateEntry) =>
      ((sameFingerprint(state, fingerprint) && (fingerprint.message === undefined || !untold(state))) ||
        (inPopup(run, state) && next.has(state.key)) ||
        (codeSent && loose && takesCodeIn(run, state) && sameBoxes(state, fingerprint, true))) &&
      (after !== undefined || run.input.inPlace !== true || leadsToNewMarker(run, state));
    const held = (state: StateEntry) => firstChoice(run, state, after, waited) !== undefined;
    // A state of the page's look only as the page reads on its top origin (`readsOn`).
    const framed = (state: StateEntry) => readsOn(fingerprint, state) && !(inPopup(run, state) && next.has(state.key));
    const told = (state: StateEntry) => shows(state) && !framed(state);
    const taken = (state: StateEntry) =>
      state !== skip && (!codeSent || next.has(state.key) || (loose && takesCodeIn(run, state)));
    const candidates = states.filter((state) => told(state) && !held(state) && taken(state) && forLogin(run, state));
    const alike = ranked(run, candidates, told, next, fingerprint);
    let refused: string | undefined;
    let returned: StateEntry | undefined;
    // A look-alike a sign-in learned after the last one whose controls have not shown yet.
    let pending = false;
    const missing: StateEntry[] = [];
    for (const state of alike) {
      if (!learned.includes(state) && (yield* returnedTo(run, state))) {
        returned ??= state;
        continue;
      }
      const shown = yield* shownOn(run, state, resolved(run, state.step));
      if (typeof shown !== "string") {
        if (askedBefore(run, shown)) continue;
        return { state, inspection: shown } satisfies Shown;
      }
      refused ??= shown;
      pending ||= learned.includes(state);
      if (shown === "not_found") missing.push(state);
    }
    // Where a state of the login's own route came back, a look-alike learned after the last one
    // that the route left out, as one learned after the route was kept, is looked for as well.
    const left =
      returned === undefined ? [] : learned.filter((state) => candidates.includes(state) && !alike.includes(state));
    for (const state of ranked(run, left, (other) => left.includes(other), next, fingerprint)) {
      const shown = yield* shownOn(run, state, resolved(run, state.step));
      if (typeof shown !== "string") {
        if (askedBefore(run, shown)) continue;
        return { state, inspection: shown } satisfies Shown;
      }
      refused ??= shown;
      pending = true;
    }
    const asked = yield* askedHere(run, fingerprint, after, next);
    if (asked !== undefined) return asked;
    if (returned !== undefined) return waited || !pending ? { returned: returned as StateEntry } : refused;
    if (run.admission !== undefined) return { refusedOrigin: run.admission };
    // Where no state has the page's look, one it has only as read on its top origin, as a site's
    // page that frames a sign-in host's form, is taken where its controls show and the origin rule
    // admits them, never one acted in that came back. Its refusals count for nothing, so the page
    // ends as it did before it had that look.
    if (candidates.length === 0) {
      const reading = states.filter((state) => framed(state) && shows(state) && !held(state) && taken(state));
      let back: StateEntry | undefined;
      // A held-back state with the page's look, plainly or as read, still counts for the route.
      for (const state of ranked(run, reading, (other) => shows(other) && taken(other), next, fingerprint)) {
        const shown = yield* shownOn(run, state, resolved(run, state.step));
        if (typeof shown === "string") continue;
        if (yield* returnedTo(run, state)) back ??= state;
        else if (!askedBefore(run, shown)) return { state, inspection: shown } satisfies Shown;
      }
      run.admission = undefined;
      if (back !== undefined) return { returned: back };
    }
    if (missing[0] !== undefined) run.missing = missing[0].key;
    if (loose && refused === "not_found" && run.input.codeRowByPlace !== false) {
      const row = yield* byPlace(run, missing);
      if (row !== undefined) return row;
    }
    // Where the login's own route left other logins' states out, none of its own showing by the
    // step wait is a page it does not know, for a repair of its own to go on from, unless a box its
    // own state types is gone, as one the site renamed, and a look-alike learned after its own
    // that types too, presses the same submit and picks no method shows then. A page that lost
    // only a press, such as a method's, keeps to the route, as does another form drawn in place of
    // its own, whose submit is its own.
    if (alike.length < candidates.length && refused === "not_found") {
      const [first] = alike;
      const lost = waited && first !== undefined ? yield* run.input.hooks.inspect(resolved(run, first.step)) : undefined;
      if (lost !== undefined && "outcome" in lost && lost.reason === "not_found" && typeof lost.target === "number") {
        const own = Math.max(...alike.map((state) => states.indexOf(state)));
        const newer = candidates.filter(
          (state) =>
            states.indexOf(state) > own &&
            state.step.submit === first?.step.submit &&
            state.step.methods === undefined &&
            resolved(run, state.step).fields.length > 0,
        );
        for (const state of ranked(run, newer, (other) => newer.includes(other), next, fingerprint)) {
          const shown = yield* shownOn(run, state, resolved(run, state.step));
          if (typeof shown !== "string" && !askedBefore(run, shown))
            return { state, inspection: shown, by: "newer" } satisfies Shown;
        }
      }
      return ownStateNotShown;
    }
    // At the step wait, a page with the look of a state the login may take that a first choice
    // holds back (`firstChoice`) is that choice's, never that state's or another's by its control.
    const choice = waited
      ? states
          .filter((state) => sameFingerprint(state, fingerprint) && forLogin(run, state))
          .map((state) => firstChoice(run, state, after, waited))
          .find((first) => first !== undefined)
      : undefined;
    if (choice !== undefined) {
      const shown = yield* shownOn(run, choice, resolved(run, choice.step));
      return typeof shown === "string" ? shown : ({ state: choice, inspection: shown } satisfies Shown);
    }
    if (candidates.length > 0 || !loose) return refused;
    // Each match by control looks only where the ones before it found none, the first as it was:
    // by host and path, then as the recipe replay tells a recorded page (`addresses`). A state the
    // one just acted in led to is looked for only where `byControl` finds none, as it finds none
    // once anything may have gone out. So every page a state was taken on before is taken as before.
    for (const at of addresses(run)) {
      const known =
        (yield* byControl(run, fingerprint, after, skip, next, at, waited)) ??
        (yield* ledToByControl(run, fingerprint, after, next, at));
      if (known !== undefined) return known;
    }
    return (yield* byMethods(run, fingerprint, after, next, waited)) ?? (yield* byApproval(run, fingerprint, after, next, waited));
  });

const signedIn = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  marker: SignedInEntry,
): Ended<V> => {
  const { replay, visited } = run;
  const method = (run.hinted ? undefined : replay.progress.chosen) ?? run.input.choices?.method;
  // In place, the route is a step-up's, never the login's own: its picks go back as given.
  const choices: SignInStatesChoices | undefined =
    run.input.inPlace === true
      ? run.input.choices
      : { states: [...new Set(visited)], ...(method === undefined ? {} : { method }), signedIn: marker.key };
  const sent = replay.progress.anythingSent;
  return {
    ended: {
      outcome: "signed_in",
      ...(sent
        ? { alreadySignedIn: false, loginProved: submittedLoginProof(replay.state) }
        : { alreadySignedIn: true }),
      ...workspaceOf(replay),
      visited,
      ...(choices === undefined ? {} : { choices }),
    } as SignInStatesOutcome<V>,
  };
};

/** Whether anything this replay typed may have reached the site. */
const mayHaveSent = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) =>
  run.replay.progress.anythingSent ||
  run.replay.state.submittedSlots.size > 0 ||
  run.replay.state.filled.size > 0;

/** A replay's end, `unclear` once anything it typed may have reached the site, as a press may. */
const stopped = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  reason: string,
  more: object = {},
): Ended<V> => ({
  ended: {
    ...run.replay.outcome(reason),
    ...(mayHaveSent(run) ? { outcome: "unclear" as const } : {}),
    ...more,
    visited: run.visited,
  } as SignInStatesOutcome<V>,
});

/**
 * For a log, a replay that ended for the reason the host refused the controls `shownOn` looked for
 * last (`refused`): that state's step event, with the check that fired and its evidence, and the
 * first load that failed after the last submit where the replay heard one (`firstCause`), as the
 * recipe replay's step event for a screen the host refused has (`refusedScreen`).
 */
const refusedState = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  reason: string,
) => {
  const kept = run.refused;
  if (kept === undefined || kept.refusal.reason !== reason) return Effect.void;
  return run.input.emit({
    stage: "step",
    outcome: "refused",
    state: kept.state,
    reason,
    ...refusalEvidence(kept.refusal),
    ...run.replay.firstCause.evidence(kept.refusal),
  });
};

/** How many stored states an unknown state's shapes hold at most. */
const shapesStored = 8;

const unknownState = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fingerprint: StateFingerprint,
  after: StateEntry | undefined,
): Ended<V> => {
  const sent = mayHaveSent(run);
  const boxed = (shown: StateFingerprint) => shown.boxes.length > 0;
  const stored = run.input.library.states
    .filter((state) => state.fingerprint.top === fingerprint.top && boxed(state.fingerprint) === boxed(fingerprint))
    .slice(-shapesStored)
    .reverse()
    .map((state) => ({ key: state.key, ...fingerprintShape(state.fingerprint, state.step.page) }));
  return {
    ended: {
      outcome: sent ? "unclear" : "unsent",
      reason: "unknown_state",
      visited: run.visited,
      unknownState: {
        fingerprint,
        description: describeFingerprint(fingerprint),
        ...(after === undefined ? {} : { after: after.key }),
        sent,
        signIn: () => run.replay.state,
        shapes: {
          observed: fingerprintShape(fingerprint, run.page, run.input.library.states.map((state) => state.step.page)),
          stored,
        },
      },
    },
  };
};

/**
 * For a log, a replay that ended `not_found`: the known state whose controls did not show, else
 * the one it acted in last, the page's look as last read, as an unknown state's is shaped, and the
 * first load that failed after the last submit (`firstCause`), as a recipe screen that never shows
 * names it.
 */
const notFound = <E extends YieldableError, V extends string, L extends AutofillLogin>(run: Run<E, V, L>) => {
  const state = run.missing ?? run.visited.at(-1);
  const { states } = run.input.library;
  return run.input.emit({
    stage: "state_not_found",
    ...(state === undefined ? {} : { state }),
    ...run.replay.firstCause.evidence({ outcome: "refused", reason: "not_found" }),
    ...(run.seen === undefined
      ? {}
      : { shape: fingerprintShape(run.seen, run.page, states.map((known) => known.step.page)) }),
  });
};

/**
 * A signed-in marker that may sign the replay in (`markersNow`) on the page as it is, checked
 * without opening anything, then verified in full (`verifyMarker`); a marker that shows but fails
 * the full check, with no other that passes, stops the replay.
 */
const signedInHere = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) =>
  Effect.gen(function* () {
    const { replay, input } = run;
    let failed = false;
    for (const marker of markersNow(run)) {
      const onPage = { selector: marker.selector, urlPath: marker.urlPath };
      if (onPage.selector === undefined && onPage.urlPath === undefined) continue;
      const check = yield* input.hooks.check(onPage, run.as.recipe.steps, replay.state.steps);
      run.page = check.url;
      if (!check.signedIn) continue;
      if (yield* verifyMarker(run, marker)) return signedIn(run, marker);
      failed = true;
    }
    return failed ? stopped(run, "sign_in_check_failed") : undefined;
  });

/**
 * Before a replay ends at a state no one knows, or with none shown, the recipe replay's last
 * check: each marker that may sign it in verified in full (`markersNow`, `verifyMarker`), opening
 * its account page save in place, then the host's look at a page that can't tell
 * (`alreadySignedIn`, `endedCantTell`). Never while the state just acted in still stands, or the
 * page shows a password or code box, as no signed-in page does: a repair goes on from that page as
 * it is. Before the step wait ran out (`waitedOut`), the can't-tell look keeps the early guard
 * (`mayCantTell`).
 */
const endCheck = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  observed: ObservedState | undefined,
  stood: boolean,
  last: StateEntry | undefined,
  waitedOut: boolean,
) =>
  Effect.gen(function* () {
    const { replay } = run;
    if (stood || asksSecret(observed)) return undefined;
    for (const marker of markersNow(run)) if (yield* verifyMarker(run, marker)) return signedIn(run, marker);
    const marker = run.markers[0];
    if (marker === undefined || run.input.hooks.confirmCantTell === undefined || !mayCantTell(run, last, !waitedOut))
      return undefined;
    if (!replay.progress.anythingSent) {
      const already = yield* alreadySignedIn(run.as, replay, undefined);
      return already.outcome === "signed_in"
        ? ({ ended: { ...signedIn(run, marker).ended, ...already } } as Ended<V>)
        : undefined;
    }
    return (yield* replay.endedCantTell(undefined)) ? cantTellEnd(run, marker) : undefined;
  });

/** Whether the page shows a password or code box, as no signed-in page does. */
const asksSecret = (observed: ObservedState | undefined) =>
  observed?.boxes.some((box) => box.kind === "password" || box.kind === "code") === true;

/**
 * Whether a page that can't tell may sign in, as the recipe replay's screen wait decides
 * (`landedCantTell`): never in place (`inPlace`), as a task's page can't tell; never once a
 * pop-up's states moved to the main tab (`mainTab`), as a pop-up that hands its sign-in back to the
 * page that opened it leaves the main tab on a page that can't tell, signed in or not; never on a
 * browser that started empty before a password or code of the library went in (`loginUnproved`),
 * nor `early`, before the step wait ends, after a state whose press leads to a code or an
 * approval, as a code screen's wait never ends so; at its end a site may have skipped its code, as
 * the recipe replay's settle allows.
 */
const mayCantTell = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  last: StateEntry | undefined,
  early: boolean,
) => {
  const { hooks, library } = run.input;
  if (run.input.inPlace === true || run.mainTab) return false;
  const unproved =
    hooks.startedEmpty === true &&
    hooks.signedInBefore !== true &&
    !run.replay.progress.ran.some((step) => step.fields.some((field) => provesLogin(field.slot))) &&
    library.states.some((state) => state.step.fields.some((field) => "slot" in field && provesLogin(field.slot)));
  return !unproved && (!early || last === undefined || !sendsOnPress(run, last));
};

/**
 * Whether a page that held still is where a sign-in whose states all sit on the page it opened, as
 * one in a dialog, landed, as the recipe replay's wait for a later screen reads it
 * (`inPlaceShape`): `last` led to a known state, and neither that nor any state after it takes a
 * secret or an approval, every one of them counted as a later screen, so no one screen is awaited.
 */
const landsInPlace = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  last: StateEntry,
) =>
  Effect.gen(function* () {
    const { replay } = run;
    const { states, transitions } = run.input.library;
    const reached = new Set<string>();
    const queue = [last.key];
    for (const at of queue)
      for (const { from, to } of transitions)
        if (from === at && !reached.has(to)) {
          reached.add(to);
          queue.push(to);
        }
    const later = states.filter((state) => reached.has(state.key)).map((state) => state.step);
    if (later.length === 0) return false;
    const screens = { onScreens: replay.onScreens, matches: replay.matchesRecorded };
    const here = yield* replay.checkHere;
    return (yield* inPlaceShape(run.as, replay.progress, { fields: [] }, later, here, screens, replay.resolve)) !== undefined;
  });

/** Signed in on a page that can't tell, as the host confirmed (`endedCantTell`). */
const cantTellEnd = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  marker: SignedInEntry,
) => ({ ended: { ...signedIn(run, marker).ended, cantTell: true } }) as Ended<V>;

/**
 * What the recorded error markers that show say, as the recipe replay reads them
 * (`screenRejection`): where they name only extras besides a code, such as a date of birth
 * (`isExtraSecret`), those extras, to retype (`retypeExtras`); else a password or an identifier
 * refused, named by the first, so a login never goes through a retype.
 */
const rejection = (marked: readonly RejectedMarker["slot"][]) => {
  const named = marked.filter((slot) => slot !== "code");
  if (named.every(isExtraSecret)) return named;
  return marked[0] === "password" ? "password_rejected" : "username_rejected";
};

/**
 * Extras the site refused at their markers in the state just acted in, retyped as corrected with
 * the state's own press, as the recipe replay corrects them on their screen (`correctReplayExtras`):
 * only where the state takes each of them and the site refused a value this replay typed there,
 * else the replay ends `extra_rejected`. A recovery code box of that state the site emptied goes in
 * beside them with a fresh code, from the host's ledger where it keeps one, never the one used.
 */
const retypeExtras = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  acted: Acted,
  slots: readonly AutofillSlot[],
) =>
  Effect.gen(function* () {
    const { replay } = run;
    const full = actedStep(run, acted.acted, acted.reached.fingerprint);
    const fields = full.fields.filter((field) => slots.includes(field.slot));
    if (fields.length !== slots.length || slots.some((slot) => !replay.rejectedValues[slot]?.size))
      return stopped(run, "extra_rejected");
    const emptied = yield* emptyReplayFields(
      run.input.hooks,
      full.fields.filter((field) => field.slot === "recovery_code" && !slots.includes(field.slot)),
      full.popup,
    );
    const step: AutofillStep = { ...full, fields: [...fields, ...emptied] };
    // A field whose only refusal is a guessed username asks as before, as no correction.
    const { credentials, answers } = run.input;
    const asCorrected = slots.filter(
      (slot) => !guessRefused(slot, replay.rejectedValues[slot], credentials, answers?.given.current ?? {}),
    );
    const corrected = new Set([...asCorrected, ...emptied.map((field) => field.slot)]);
    const here = yield* shownOn(run, acted.acted, step);
    const failed =
      typeof here === "string" ? "extra_rejected" : yield* replay.runStep(step, here, undefined, false, corrected);
    return failed === undefined ? undefined : stopped(run, failed);
  });

/** Whether a state's step takes a code. */
const takesCodeIn = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) => resolved(run, state.step).fields.some((field) => field.slot === "code");

/**
 * The texts the site's answer to a code is read on: those the page shows now as a person reads them
 * (`shownTexts`), else, from a host whose reading has none, as read, less any that either list of
 * the page as read `before` held, so a dialog found in one read and not the other adds none of its
 * own words.
 */
const newTexts = (now: ObservedState, before: ObservedState | undefined) =>
  (now.shownTexts ?? now.texts).filter(
    (text) => before === undefined || (!before.texts.includes(text) && !(before.shownTexts ?? []).includes(text)),
  );

/**
 * The site's own answer to a state whose password or identifier went out and that shows again, as
 * the host reads it (`hosted.siteAnswer`), as the recipe replay reads it for a credential screen
 * that came back: never once an emailed link was asked for, never for a state that takes a code,
 * and once per state at most.
 */
const siteAnswer = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) =>
  Effect.gen(function* () {
    const { replay } = run;
    const read = run.input.hosted?.siteAnswer;
    const fields = resolved(run, state.step).fields;
    if (
      read === undefined ||
      replay.progress.linkAsked ||
      replay.state.steps.some((step) => step.approval === "email_link") ||
      run.answered.has(state.key) ||
      fields.some((field) => field.slot === "code") ||
      !fields.some(
        (field) => (field.slot === "password" || isIdentifier(field.slot)) && replay.sent.seenSent(field.slot),
      )
    )
      return undefined;
    const said = yield* read();
    if (said !== undefined) run.answered.add(state.key);
    return said;
  });

/**
 * The recorded error markers that show now of the states this replay acted in, as the recipe
 * replay reads its screens' while it waits (`screenRejection`), kept for the outcome.
 */
const markedNow = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) =>
  Effect.gen(function* () {
    const marked = yield* markersShown(run);
    if (marked !== "unavailable" && marked.length > 0) run.replay.recordRejected(marked);
    return marked;
  });

/** The recorded error markers that show now of the states this replay acted in, read alone. */
const markersShown = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) => {
  const { replay, input } = run;
  const acted = new Set(run.visited);
  const steps = replay
    .resolvedSteps()
    .filter((_, index) => acted.has(input.library.states[index]?.key ?? ""));
  return recordedRejections(input.hooks, steps, input.correlation);
};

/**
 * Why a state acted in shows again with nothing to explain it: its password or identifier went out
 * and came back (`credential_screen_returned`), as the recipe replay names a credential screen
 * that returns, so no host sends it again; else the state itself (`state_repeated`).
 */
const returnedReason = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) => (typesSent(run, state) ? "credential_screen_returned" : "state_repeated");

/**
 * The hand-off state the login's own route holds right after `state` (`routeNext`), which this
 * replay has not acted in. A hand-off the route doesn't name there is taken only by its recorded
 * look, as a recipe knows only its own route: an identifier screen may lead one login to its
 * password and another to a provider, and a page that settled after it is no hand-off of the first.
 */
const handOffAfter = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
) =>
  run.input.library.states.find(
    (next) => next.step.approval === "handoff" && !run.visited.includes(next.key) && routeNext(run, state, next),
  );

/**
 * Whether a page with boxes no known state has or holds ends the replay once it held still
 * `quietMs`, before the step wait: for a caller that goes on from the page itself
 * (`codeRowByPlace: false`), as a build's or repair's minter does, and once the password went out
 * for a page that shows a code box while no code may have gone out, which the code probe after it
 * answers (`unrecordedCode`). Any other ends so only at the step wait, as a recipe screen's wait
 * gives a slow page the whole wait, with the host's challenge look once it held still
 * `landingSettleMs` and again at the step wait's end; its end check keeps the guard of a page
 * that ends early (`mayCantTell`), as it had when it ended once it held still. Once it held still
 * `quietMs`, with no password or code box, the marker's full check runs there once, as it did
 * when such a page ended then, so a signed-in page with a box of its own signs in at once.
 */
const endsEarly = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  shape: StateFingerprint,
) =>
  run.input.codeRowByPlace === false ||
  (run.replay.sent.seenSent("password") &&
    !run.replay.sent.maySent.has("code") &&
    shape.boxes.some((box) => box.kind === "code"));

/**
 * Waits for the page to show a known state after `last`, or at the start, as the recipe replay
 * waits for a screen. The marker signs in. Once anything may have gone out, a recorded error marker
 * of a state acted in stops the replay as that rejection, whatever else the page shows, unless it
 * names only extras, which are retyped as corrected in the state just acted in (`retypeExtras`);
 * and on a page that shows a password or code box (`asksSecret`), the marker signs in only where
 * no known state shows, nor before the step wait one not acted in yet with the page's boxes, whose
 * controls may still draw, as the recipe replay looks for its screens before its marker. A known
 * state is taken once its controls show and pass its origin rule, in the order this login takes
 * them (`ranked`); where the login's own route left another login's out, none of its own showing,
 * nor by the step wait one learned after it for a box it types that is gone (`matchState`), is an
 * unknown state; a known state whose controls show on a host the origin rule refuses for this
 * login ends it at once (`refusedOrigin`), as a recipe screen does. In place, once the controls of a
 * state acted in within a pop-up went from it, a state it led to there that shows is taken
 * (`inPopup`, `learnedAlike`). One acted in before something went out showing again stops it
 * after the last check (`returnedReason`), at the step wait or, on a page of boxes no known state
 * grows into, once it held still `quietMs`, unless a sign-in learned a look-alike after the last
 * (`learnedNext`) or the state just acted in stands.
 * It stands while the page shows its boxes as they were, with or without a new text, or a notice
 * state's boxes beside its text, a state noted without its question read with the one it showed
 * (`seenLook`); through the step wait, as the recipe replay waits for its next
 * screen, a code state whose code went asks for a new one at its code marker or at the step wait
 * (`code`), though at the step wait, with no code marker, a locked account the site's own answer
 * names ends it at once (`account_locked`), with no code asked again; the site's own answer, read
 * once it held still and again at the step wait, opens an emailed link (`link`) or ends a refused
 * login; a page of a state that typed nothing, or of a code state whose code and own controls
 * went, held still `quietMs`, and `landingSettleMs` at least, with every box empty and no code
 * marker, is a look-alike learned after it that types something, or, after no code, one the
 * login's own route holds next that presses another control alone in place of the press made
 * once more, or after any state that typed nothing and picked no method, such as a press that may
 * lead to a code or link, which never goes once more (`routeNext`), once its controls show
 * (`learnedAlike`) and the host's challenge look found none there, for any host, the page
 * settling again after a look that cleared one; at the step wait, a new text no known
 * state has is an unknown state, else a press alone learned after it is taken so (`learnedAlike`),
 * else a press that typed nothing and sends no code or link is made once more (`repress`), and
 * otherwise it stops
 * (`returnedReason`), as nothing is sent twice. A box that sent itself counts as sent first
 * (`settleCarried`). A page with boxes no known state has or holds ends the replay once it held
 * still `quietMs` at the step wait, or before it where the code probe or a caller that goes on
 * from the page relies on it (`endsEarly`); a page of
 * text alone, one a known state may still grow into, or one a known state's controls have not
 * shown on, gets the whole step wait, as a slow page is no unknown state. The host's challenge
 * look runs on such a page once it held still `quietMs`, and `landingSettleMs` at least, once for
 * each page it holds, and always at the step wait's end, as at a recipe screen (`challengeLook`):
 * never early for a host that reads no page state, or where a known state sits in a pop-up. A look
 * that cleared a challenge gives the page the whole step wait again, with no look after it, and
 * each look is heard (`challenge_look`). Once the login went out, a
 * page of text alone that held still `landingSettleMs` and can't tell signs in, as at the recipe
 * replay's marker wait, and where every state sits on the page it opened, so can one there that
 * shows no state acted in before (`landsInPlace`). As at a recipe's screens: a value-free check
 * holds a state with boxes it found, with nothing run, until the page's look stayed
 * `landingSettleMs` (`holdsShown`), and ends on its login entry that settled showing no known
 * state of its look, no marker and no password box as one that can't tell (`entryCantTell`);
 * after a state whose hand-off the login's own route names next (`handOffAfter`), a page with no
 * known state of its look that settled `landingSettleMs`, or any at the step wait, is that
 * hand-off once the marker's full check failed there and the page settled again
 * (`handOffShown`). Before an unknown state, a returned one, or none, the recipe replay's last
 * check runs (`endCheck`); with nothing sent, on a top origin no state has, the host's refusal of
 * the next state's controls ends it (`offOriginRefused`).
 */
const arrive = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  last: Acted | undefined,
) =>
  Effect.gen(function* () {
    const { replay, quiet } = run;
    const after = last?.acted;
    const acted = last !== undefined && last.gone !== true ? last : undefined;
    let start = yield* now;
    let held: { readonly text: string; readonly since: number } | undefined;
    let shape: StateFingerprint | undefined;
    let observed: ObservedState | undefined;
    let refused: string | undefined;
    let stood = false;
    // A state acted in that the page shows again (`returnedReason`), judged at the step wait.
    let back: StateEntry | undefined;
    let challenged = false;
    const looked = new Set<string>();
    // Early looks as at a recipe screen: never for a host that reads no page state, nor where a
    // state sits in a pop-up and holds the look of the tab that opened it (`heldOpener`), as that
    // tab tells nothing of the pop-up.
    const lookEarly = run.input.hooks.pageState !== undefined && !run.input.library.states.some(heldOpener);
    let answerRead = false;
    let cantTellRead: string | undefined;
    let waitedOut = false;
    // The last look a state was looked for by its control alone (`byControl`).
    let byControlRead: string | undefined;
    // The hand-off the login's own route names next after the state just acted in
    // (`handOffAfter`), and whether the marker's full check ran on a page that settled.
    const handOff = acted === undefined ? undefined : handOffAfter(run, acted.acted);
    let lateChecked = false;
    // A value-free check's login entry, while it may end as one that can't tell (`entryCantTell`).
    const entry: { at: OffScreens | undefined } = { at: undefined };
    run.unread = 0;
    run.checks.clear();
    for (;;) {
      const read = yield* run.input.observe;
      if (read === undefined) run.unread += 1;
      const at = yield* now;
      // Once anything may have gone out, on a page that shows a password or code box the marker
      // signs in only where no known state shows, nor until the step wait one not acted in yet with
      // the page's boxes, whose controls may still draw, as the recipe replay looks for its screens
      // first; before, it is a session signed in already, as one beside a step-up's form is.
      const markerLast = mayHaveSent(run) && asksSecret(read);
      if (!markerLast) {
        const signed = yield* signedInHere(run);
        if (signed !== undefined) return signed;
      }
      if (acted !== undefined) settleCarried(replay);
      let codeMarked = false;
      if (acted !== undefined && mayHaveSent(run)) {
        const marked = yield* markedNow(run);
        if (marked === "unavailable") return stopped(run, "ambiguous_combined_rejection");
        const first = marked[0];
        if (first !== undefined && first !== "code") {
          const said = rejection(marked);
          if (typeof said === "string") return stopped(run, said);
          const retyped = yield* retypeExtras(run, acted, said);
          if (retyped !== undefined) return retyped;
          // The page gets the whole step wait again after the press, as after a cleared challenge,
          // and a moment first, so a marker it drew before that press has a moment to go.
          start = yield* now;
          held = undefined;
          yield* pause(run);
          continue;
        }
        codeMarked = first === "code";
      }
      stood = false;
      // A page with boxes no known state has or holds, at the step wait (`endsEarly`).
      let unknownBoxes = false;
      if (read !== undefined) {
        back = undefined;
        observed = read;
        shape = acted === undefined ? read.fingerprint : stateAfter(acted.reached, read);
        run.seen = shape;
        run.missing = undefined;
        const text = fingerprintText(shape);
        if (held?.text !== text) held = { text, since: at };
        const still = at - held.since >= quiet.quietMs;
        const capped = at - start >= replay.timing.stepWaitMs;
        // One noted without its question looks as it did with the question it showed (`seenLook`).
        const look = acted === undefined ? undefined : seenLook(run, acted.acted);
        const fingerprint = look?.fingerprint;
        // A pop-up state that holds the look of the tab that opened it is told by that tab, as read
        // beside the pop-up (`heldOpener`).
        const byOpener = acted !== undefined && heldOpener(acted.acted);
        const seen = byOpener ? openerOf(read) : read;
        // A box that lost a kind it took when the state was reached is a new page, whatever the
        // state's own look says (`takesLost`).
        const moved = acted !== undefined && takesLost(byOpener ? openerOf(acted.reached) : acted.reached, seen);
        // A page with no box that still looks as it did when its state was taken is that state,
        // as one told by its control alone (`byControl`) is.
        const looksAgain =
          acted !== undefined &&
          look !== undefined &&
          !moved &&
          (sameFingerprint(shape, look) ||
            (look.fingerprint.boxes.length === 0 &&
              sameFingerprint(
                byOpener ? openerLook(shape) : shape,
                (byOpener ? openerOf(acted.reached) : acted.reached).fingerprint,
              )) ||
            (look.fingerprint.message !== undefined &&
              look.fingerprint.boxes.length > 0 &&
              sameBoxes(shape, look) &&
              seen.texts.includes(look.fingerprint.message)));
        const stands =
          acted !== undefined &&
          fingerprint !== undefined &&
          !moved &&
          (looksAgain || (fingerprint.boxes.length > 0 && sameBoxes(shape, acted.acted)));
        // A page with the state's boxes that has its look only as read on its top origin is that
        // state only where nothing sets them apart (`apartFrom`); else it is matched as any page is.
        const apart =
          stands &&
          acted !== undefined &&
          fingerprint !== undefined &&
          fingerprint.boxes.length > 0 &&
          readsOn(shape, acted.acted) &&
          (yield* apartFrom(run, acted.acted, shape));
        const again = looksAgain && !apart;
        stood = stands && !apart;
        if (!again && !blankFingerprint(shape)) {
          // A state by its control alone, once for each look that settled as for an early look,
          // and at the step wait, as a whole look may still draw.
          const loose =
            capped || (at - held.since >= Math.max(quiet.quietMs, landingSettleMs) && byControlRead !== text);
          if (loose) byControlRead = text;
          const shown = yield* matchState(run, shape, after, acted?.acted, loose, capped, acted?.sends === true);
          // Only where no known state has the page's look, once it held still: one whose step types
          // the boxes it shows filled (`byFilled`).
          const filled = shown === undefined && (still || loose) && !stood ? yield* byFilled(run, read, acted?.acted) : undefined;
          if (filled !== undefined) return filled;
          refused = typeof shown === "object" ? undefined : shown;
          if (typeof shown === "object") {
            // A known state on a host this login may not type on ends it at once, as at a recipe
            // screen, after the step wait's last check, which may find the login's session still good.
            if ("refusedOrigin" in shown)
              return (yield* endCheck(run, read, stood, after, false)) ?? stopped(run, shown.refusedOrigin);
            if (!("returned" in shown)) {
              // A value-free check holds a form it found until the page's look stayed so
              // `landingSettleMs`, as a recipe screen's wait holds one (`holdsShown`): a
              // single-page app may show a signed-in browser its form a moment before it sends it on.
              if (
                !capped &&
                at - held.since < landingSettleMs &&
                holdsShown(run.input, replay.progress, resolved(run, shown.state.step))
              ) {
                yield* pause(run);
                continue;
              }
              // An approval told by its origin alone is taken once the host's challenge look found
              // none there, as a learned look-alike is, and the page settles again after one it cleared.
              const gate = challenged || (shown as Shown).by !== "origin" ? undefined : run.input.hooks.challenge;
              const challenge = gate === undefined ? "none" : yield* lookForChallenge(run, gate, capped ? "deadline" : "early");
              if (typeof challenge === "object") return challenge;
              if (challenge === "cleared") {
                challenged = true;
                start = yield* now;
                held = undefined;
                yield* pause(run);
                continue;
              }
              return { ...shown, observed: read };
            }
            // Judged after the last check, as the recipe replay judges a screen that came back once
            // its marker wait ran out (`awaitIndicator`, `lastCheck`): at the step wait, or for a page
            // of boxes no known state grows into once it held still, as any such page ends.
            back = shown.returned;
          }
        }
        // A known state not acted in yet with the page's boxes may still draw its controls, which
        // may change its look too, such as a submit drawn after its box.
        const boxes = shape;
        const drawing =
          refused !== undefined ||
          run.input.library.states.some((state) => !run.visited.includes(state.key) && sameBoxes(state, boxes, true));
        if (markerLast && (capped || !drawing)) {
          const signed = yield* signedInHere(run);
          if (signed !== undefined) return signed;
        }
        // A page that settled with no marker, and no known state of its look, after a state whose
        // hand-off the login's own route names next is that hand-off, wherever it is, as at a
        // recipe's hand-off screen (`handOffShown`): first the marker's full check (`signedInLate`),
        // which may open the account page, then a page that settles again.
        if (
          handOff !== undefined &&
          !stood &&
          (capped || (refused === undefined && at - held.since >= Math.max(quiet.quietMs, landingSettleMs)))
        ) {
          if (!lateChecked) {
            lateChecked = true;
            for (const marker of markersNow(run)) if (yield* verifyMarker(run, marker)) return signedIn(run, marker);
            start = yield* now;
            held = undefined;
            yield* pause(run);
            continue;
          }
          const inspection = yield* run.input.hooks.inspect(resolved(run, handOff.step));
          if (!("outcome" in inspection))
            return { state: handOff, inspection, by: "settled" as const, observed: read };
        }
        // A value-free check's login entry that settled showing no known state of its look, no
        // marker and no password box can't tell, and the run's next operation decides, as at a
        // recipe's first screen (`entryCantTell`).
        if (
          last === undefined &&
          replay.valueFree &&
          refused === undefined &&
          run.input.inPlace !== true &&
          run.input.hooks.confirmCantTell !== undefined &&
          run.markers[0] !== undefined
        ) {
          const here = yield* replay.checkHere;
          const screens = { onScreens: replay.onScreens, matches: replay.matchesRecorded };
          const shown = yield* entryShape(run.as, replay.progress, here, screens);
          if (entryCantTell(replay.progress, entry, shown, at, start + replay.timing.stepWaitMs))
            return cantTellEnd(run, run.markers[0]);
        }
        if (acted !== undefined && stood) {
          const state = acted.acted;
          if (takesCodeIn(run, state) && replay.sent.maySent.has("code") && (codeMarked || capped)) {
            // The site's answer to the code: the texts the page shows that it didn't as the state showed.
            const answer = codeMarked ? undefined : run.input.hosted?.siteAnswer;
            if (answer !== undefined) {
              const said = yield* answer(newTexts(read, acted.reached));
              if (said === "locked") return stopped(run, "account_locked");
            }
            return { again: "code", explicit: codeMarked } satisfies Again;
          }
          if ((still && !answerRead) || capped) {
            answerRead = true;
            const said = yield* siteAnswer(run, state);
            if (said === "link") return { again: "link" } satisfies Again;
            if (said === "refused") return stopped(run, "credential_screen_returned");
          }
          // In place, a state in a pop-up stands on the page that opened it, which tells nothing:
          // once its own controls went from the pop-up, a state it led to there that shows goes on.
          if (
            inPopup(run, state) &&
            !codeMarked &&
            (yield* shownOn(run, state, resolved(run, state.step))) === "not_found"
          ) {
            const next = yield* learnedAlike(run, state, shape, {
              typing: true,
              pressing: true,
              sent: acted.sends === true || sendsOnPress(run, state, true),
            });
            if (next !== undefined) return { ...next, observed: read };
          }
          // A fresh page that settled looking like the state just acted in, a press that typed
          // nothing or a code state whose code went and whose own controls went too, with no
          // answer of the site's to explain it, is a look-alike a sign-in learned to come after it,
          // if one shows and the host's look finds no challenge there. While a code state's own
          // controls show, the site may still be taking its code there. It settles as for an early
          // look, so a challenge drawn late shows first, as a recipe's button-only screen holds
          // `landingSettleMs` before the wait passes on to it. One that presses alone is pressed
          // so only where the login's own route holds it next, else at the step wait, and never
          // after a code or a method's pick. So is one after any other state that typed nothing and
          // picked no method, such as a press alone that may lead to a code or link, which never
          // goes once more: a repair that went on from it, where its page stayed, learned that
          // look-alike there.
          const settledHere = at - held.since >= Math.max(quiet.quietMs, landingSettleMs);
          const codeWent = takesCodeIn(run, state) && replay.sent.maySent.has("code");
          const pressedAlone =
            acted.press !== undefined ||
            (resolved(run, state.step).fields.length === 0 && state.step.methods === undefined);
          if (
            again &&
            (settledHere || capped) &&
            !codeMarked &&
            (resolved(run, state.step).fields.length === 0 || codeWent) &&
            state.step.approval === undefined &&
            seen.boxes.every((box) => box.empty) &&
            (!codeWent ||
              (learnedNext(run, state).length > 0 && (yield* goneFrom(run, resolved(run, state.step)))))
          ) {
            const alike = yield* learnedAlike(run, state, shape, {
              typing: settledHere,
              pressing: pressedAlone ? capped || "routed" : false,
              sent: acted.sends === true || sendsOnPress(run, state, true),
              again: true,
            });
            const gate = challenged ? undefined : run.input.hooks.challenge;
            const challenge =
              alike === undefined || gate === undefined
                ? "none"
                : yield* lookForChallenge(run, gate, capped ? "deadline" : "early");
            if (typeof challenge === "object") return challenge;
            if (challenge === "cleared") {
              // The page settles again before a look-alike is taken, as the site may still be
              // acting on what the challenge held.
              challenged = true;
              start = yield* now;
              held = undefined;
              yield* pause(run);
              continue;
            }
            if (alike !== undefined) return { ...alike, observed: read };
          }
          if (capped) {
            if (!again && back !== undefined) return stopped(run, returnedReason(run, back));
            if (!again) break;
            // A press on a code page is never made again, as it may have the site send once more.
            return acted.press === undefined || showsCode(state.fingerprint)
              ? stopped(run, returnedReason(run, state))
              : ({ again: "repress" } satisfies Again);
          }
        } else if (shape.boxes.length === 0) {
          const marker = run.markers[0];
          if (
            replay.progress.anythingSent &&
            marker !== undefined &&
            at - held.since >= landingSettleMs &&
            cantTellRead !== held.text &&
            mayCantTell(run, after, true)
          ) {
            cantTellRead = held.text;
            if (back === undefined && after !== undefined && (yield* landsInPlace(run, after)))
              replay.progress.landedInPlace = true;
            if (yield* replay.endedCantTell(undefined)) return cantTellEnd(run, marker);
          }
        } else if (
          refused === undefined &&
          !(markerLast && drawing) &&
          still &&
          !run.input.library.states.some(
            (state) => forLogin(run, state) && containsFingerprint(shape as StateFingerprint, state),
          )
        ) {
          if (endsEarly(run, shape)) break;
          // The marker's full check once, which may open the account page, then a page that
          // settles again (`endsEarly`).
          if (!lateChecked && !read.boxes.some((box) => box.kind === "password" || box.kind === "code")) {
            lateChecked = true;
            for (const marker of markersNow(run)) if (yield* verifyMarker(run, marker)) return signedIn(run, marker);
            held = undefined;
            yield* pause(run);
            continue;
          }
          // At the step wait it ends after the host's deadline look, as any page there does.
          unknownBoxes = capped;
        }
      }
      const waited = at - start >= replay.timing.stepWaitMs;
      // Held as long as a page that can't tell is before it signs in, so that check goes first.
      const settled =
        lookEarly &&
        read !== undefined &&
        !stood &&
        held !== undefined &&
        at - held.since >= Math.max(quiet.quietMs, landingSettleMs) &&
        !looked.has(held.text);
      const gate = challenged ? undefined : run.input.hooks.challenge;
      const look = waited ? "deadline" : settled ? "early" : undefined;
      if (gate !== undefined && look !== undefined) {
        if (held !== undefined) looked.add(held.text);
        const challenge = yield* lookForChallenge(run, gate, look);
        if (typeof challenge === "object") return challenge;
        if (challenge === "cleared") {
          challenged = true;
          start = yield* now;
        } else if (waited) {
          waitedOut = !unknownBoxes;
          break;
        }
      } else if (waited) {
        waitedOut = !unknownBoxes;
        break;
      }
      yield* pause(run);
    }
    const checked = yield* endCheck(run, observed, stood, after, waitedOut);
    if (checked !== undefined) return checked;
    if (back !== undefined) return stopped(run, returnedReason(run, back));
    if (refused === ownStateNotShown && shape !== undefined) return unknownState(run, shape, after);
    if (refused !== undefined) return stopped(run, refused);
    if (shape !== undefined && (yield* offOriginRefused(run, shape, after)))
      return stopped(run, "credential_target_refused");
    return shape === undefined || blankFingerprint(shape)
      ? stopped(run, "state_not_shown")
      : unknownState(run, shape, after);
  });

/**
 * Whether, with nothing sent, on a page whose top origin no state has, the host refuses the
 * controls of the state the replay goes to next, the first in the order this login takes them
 * (`ranked`), as the recipe replay's inspection of its next screen refuses a sign-in off its
 * origins (`credential_target_refused`). Only inspected, never typed in.
 */
const offOriginRefused = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  shape: StateFingerprint,
  after: StateEntry | undefined,
) =>
  Effect.gen(function* () {
    const { states } = run.input.library;
    if (mayHaveSent(run) || states.some((state) => state.fingerprint.top === shape.top)) return false;
    const next = nextKeys(run, after);
    const [state] = ranked(run, states.filter((other) => next.has(other.key)), (other) => next.has(other.key), next);
    if (state === undefined) return false;
    const inspection = yield* run.input.hooks.inspect(resolved(run, state.step));
    if (!("outcome" in inspection) || inspection.reason !== "credential_target_refused") return false;
    // Kept for the step event of the replay's end (`refusedState`).
    run.refused = { state: state.key, refusal: inspection };
    return true;
  });

/**
 * After a box was typed, or while a press waits: `same` while the page shows the state's boxes,
 * grown or not, a notice state's beside its text, or, for a state told by its text alone, as one
 * whose boxes are drawn transparent, while the page still looks as the state does (`seenLook`);
 * another known state it now shows in full with what was typed (`fuller`), never one acted in
 * before something went out; or `moved` once a box of the state went. In place, a state in a pop-up
 * stays `same`, as the page read is the one that opened it (`inPopup`).
 */
const lookAgain = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  reached: ObservedState,
) =>
  Effect.gen(function* () {
    if (inPopup(run, state)) return { kind: "same" as const, text: "" };
    const observed = yield* run.input.observe;
    if (observed === undefined) return { kind: "same" as const, text: "" };
    const shape = standingFingerprint(reached, observed);
    const text = fingerprintText(shape);
    const notice = state.fingerprint.message !== undefined && state.fingerprint.boxes.length > 0;
    // A state told by its text alone, whose boxes the look never counts, stands while the page
    // still looks as the state does.
    const toldByText =
      state.fingerprint.boxes.length === 0 && sameFingerprint(observed.fingerprint, seenLook(run, state));
    const kept = sameFingerprint(shape, state) || (notice && sameBoxes(shape, state));
    const grows = containsFingerprint(state, shape);
    // Where the page has the state's look only as read on its top origin, it is that state only
    // where nothing sets them apart (`apartFrom`).
    const apart = (kept || grows) && readsOn(shape, state) && (yield* apartFrom(run, state, shape));
    if ((kept && !apart) || toldByText) return { kind: "same" as const, text };
    // One the page has the look of only as read on its top origin (`readsOn`) only where none other
    // the login may take (`forLogin`) has it.
    const plain = (known: StateEntry) => plainly(known, shape);
    const alike = run.input.library.states.some((known) => known !== state && forLogin(run, known) && plain(known))
      ? plain
      : looksLike(shape);
    for (const other of ranked(
      run,
      run.input.library.states.filter((known) => known !== state && alike(known)),
      alike,
    )) {
      if (yield* returnedTo(run, other)) continue;
      const shown = yield* shownOn(run, other, resolved(run, other.step));
      if (typeof shown !== "string") return { kind: "fuller" as const, state: other, observed };
    }
    return grows && !apart
      ? { kind: "same" as const, text }
      : { kind: "moved" as const };
  });

/**
 * Before a press in a state another known state holds, as an email box alone that a password box
 * may join: the page gets to hold still `quietMs`, at most `capMs`, and a fuller known state it
 * draws meanwhile is taken instead.
 */
const holdStill = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  reached: ObservedState,
) =>
  Effect.gen(function* () {
    const start = yield* now;
    let held: { readonly text: string; readonly since: number } | undefined;
    for (;;) {
      const look = yield* lookAgain(run, state, reached);
      if (look.kind !== "same") return look;
      const at = yield* now;
      if (held?.text !== look.text) held = { text: look.text, since: at };
      if (at - held.since >= run.quiet.quietMs || at - start >= run.quiet.capMs) return look;
      yield* pause(run);
    }
  });

/** A state's code boxes go in as one action; every other box alone. */
const actions = (fields: AutofillStep["fields"]) =>
  fields.reduce<AutofillStep["fields"][]>((groups, field) => {
    const last = groups.at(-1);
    if (last !== undefined && field.slot === "code" && last.at(-1)?.slot === "code")
      return [...groups.slice(0, -1), [...last, field]];
    return [...groups, [field]];
  }, []);

/**
 * The value held for a box typed alone (`held`), handed to that box's fill as it starts, with the
 * kind it was resolved as: from then on the fill settles the recovery codes it took. The box is the
 * one typed now, which may be another state's than the box it was resolved for.
 */
const heldFor = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  fields: AutofillStep["fields"],
  typing: AutofillStep,
) => {
  const [box] = fields;
  const held = box === undefined || fields.length > 1 ? undefined : run.held.get(box.slot);
  if (box === undefined || held === undefined) return undefined;
  return Effect.sync(() => {
    run.held.delete(box.slot);
    const fields = typing.fields.map((field, index) => ({
      ...field,
      slot: held.step.fields[index]?.slot ?? field.slot,
      ...(held.step.fields[index]?.guessed === true ? { guessed: true as const } : {}),
    }));
    return { ...held, step: { ...typing, fields } } satisfies StepValues;
  });
};

/** The recovery codes taken for values still held go back unspent: no box took them. */
const giveBackHeld = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) =>
  Effect.suspend(() => {
    const taken = [...run.held.values()].flatMap((held) => held.recoveryCodes);
    run.held.clear();
    if (taken.length === 0) return Effect.void;
    return run.input.hosted?.settleRecoveryCodes?.(taken, false) ?? Effect.void;
  });

const codeMethods: ReadonlySet<string> = new Set(["sms", "call", "email", "totp"]);
/** The methods by which the site sends something once picked: a code, or a push. */
const sendMethods: ReadonlySet<string> = new Set(["sms", "call", "email", "push"]);

/**
 * A method choice's pick, as a recipe's replay picks: the way in the recording took, a lone
 * two-factor method beside a way in, or the host's pick (`hosted.method`), else the login's own
 * (`choices.method`), else the caller's. The host's hint (`rankMethod`) picks nothing here; a lone
 * method that is the hint, in a state the hint may have ranked first, is never stored as a pick
 * (`hinted`).
 */
const methodFor = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  step: AutofillRecipeStep,
) =>
  Effect.gen(function* () {
    const methods = step.methods ?? [];
    const twoFactor = methods.filter(isTwoFactorOption);
    const own = twoFactor.find((option) => option.method === run.input.choices?.method);
    const codeOnly =
      run.input.credentials?.password === undefined &&
      twoFactor.length > 0 &&
      twoFactor.every((option) => codeMethods.has(option.method));
    const lone = twoFactor.length === 1 && twoFactor.length < methods.length ? twoFactor[0] : undefined;
    const picked =
      methods.find(
        (option) =>
          !isTwoFactorOption(option) &&
          !(codeOnly && option.method === "password") &&
          option.option === undefined &&
          option.selector === step.submit,
      ) ??
      lone ??
      (own === undefined
        ? yield* run.replay.pickMethod(twoFactor)
        : ((yield* run.input.hosted?.method?.(twoFactor) ?? Effect.succeed(undefined)) ?? own));
    if (isTwoFactorOption(picked)) {
      run.replay.progress.chosen = picked.method;
      run.hinted =
        picked === lone && run.input.choices?.method === undefined && picked.method === run.input.rankMethod;
    }
    return picked;
  });

/**
 * A look at an approval's page (`confirmApproval`), read without opening anything: it landed once a
 * marker that may sign the replay in shows (`markersNow`), or the page has, in place of the
 * approval's look, the look of a state a sign-in learned right after it that this replay has not
 * acted in. The approval's look, or the look the replay found it on (`arrived`), as on another page
 * of its recorded origin, is `shown`, and any page nobody recorded, such as one saying the request
 * expired, or one the look couldn't observe, is `other`.
 */
const approvalLanded = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  arrived: StateFingerprint,
) =>
  Effect.gen(function* () {
    const { input, replay } = run;
    for (const marker of markersNow(run)) {
      const onPage = { selector: marker.selector, urlPath: marker.urlPath };
      if (onPage.selector === undefined && onPage.urlPath === undefined) continue;
      if ((yield* input.hooks.check(onPage, run.as.recipe.steps, replay.state.steps)).signedIn)
        return "landed" as const;
    }
    const observed = yield* input.observe;
    if (observed === undefined) return "other" as const;
    if (sameFingerprint(observed.fingerprint, state) || sameFingerprint(observed.fingerprint, arrived))
      return "shown" as const;
    const { states, transitions } = input.library;
    const next = new Set(transitions.filter((t) => t.from === state.key).map((t) => t.to));
    return states.some(
      (known) => next.has(known.key) && !run.visited.includes(known.key) && plainly(known, observed.fingerprint),
    )
      ? ("landed" as const)
      : ("other" as const);
  });

/**
 * An approval off the page, as the recipe replay asks for one: the emailed link the caller pastes
 * where the recording says so (`delivery: "paste"`), else the link or a device's request, confirmed,
 * which goes on by itself once the page shows it landed (`approvalLanded`).
 */
const approve = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  inspection: AutofillInspection,
  arrived: StateFingerprint,
) =>
  Effect.gen(function* () {
    const { replay, input, as } = run;
    const step = state.step;
    settleCarried(replay);
    if (![...replay.state.submittedSlots].some(isIdentifier))
      return stopped(run, "identifier_not_submitted");
    const popup = step.popup === undefined ? {} : { popup: step.popup };
    if (step.approval === "email_link" && step.delivery === "paste") {
      const opened = yield* openPastedLink(as, inspection);
      if (opened !== "opened") return stopped(run, opened);
      replay.state.steps.push({ page: inspection.page, fields: [], approval: "email_link", delivery: "paste", ...popup });
      return undefined;
    }
    const number =
      step.approval === "device"
        ? yield* approvalNumber(input.hooks, step.matchSelector, inspection.page, step.popup)
        : undefined;
    const look = approvalLanded(run, state, arrived);
    if (!(yield* confirmApproval(input, step.approval, number, look, replay.timing.pollMs)))
      return stopped(run, "approval_declined");
    replay.state.steps.push({
      page: inspection.page,
      fields: [],
      approval: step.approval === "email_link" ? "email_link" : "device",
      ...(step.matchSelector === undefined ? {} : { matchSelector: step.matchSelector }),
      ...popup,
    });
    return undefined;
  });

/**
 * A hand-off state, once it shows, as at the recipe replay's hand-off screen: a replay that may
 * not hand off (`handOff`) stops there for values (`valuesNeeded`); one that may asks the person
 * one `browser_handoff` question, with no values, and then only a marker that may sign it in and
 * verifies (`markersNow`, `verifyMarker`) does so (`handedOff`), never a page that can't tell;
 * else it ends `handoff_not_signed_in`.
 */
const handOff = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  inspection: AutofillInspection,
) =>
  Effect.gen(function* () {
    const { replay, input } = run;
    if (input.handOff !== true) return stopped(run, valuesNeeded);
    const done = yield* askOne(input, {
      id: "signed_in",
      type: "browser_handoff",
      prompt: handOffPrompt(input.site),
      show_inputs: [],
      signIn: { purpose: "other" },
    });
    if (done?.type !== "browser_handoff") return stopped(run, "approval_declined");
    replay.state.steps.push({ page: inspection.page, fields: [], approval: "handoff" });
    for (const marker of markersNow(run))
      if (yield* verifyMarker(run, marker))
        return {
          ended: { ...signedIn(run, marker).ended, alreadySignedIn: false, loginProved: false, handedOff: true },
        } as Ended<V>;
    return stopped(run, "handoff_not_signed_in");
  });

/**
 * Whether a state's press may have the site send a code or link: a state it led to takes one or an
 * approval other than a hand-off, which the site sends nothing for, or shows a code box where the
 * pressed state's page shows none, unless its step types an identifier and no fewer fields than the
 * boxes it shows, so it types each, as a login-name box named like a one-time code reads as a code
 * box; or one it led to through states that take nothing, as a "code sent" page before the code's
 * box. A press on a page that shows a code box already, as one that dismisses a notice there or
 * opens other ways in, goes through no method choice, whose own pick has the site send.
 * With `alone`, never through a state with its look, which is another press on its page, such as
 * one another sign-in learned there. Without `throughChoice`, through no method choice either.
 */
const sendsOnPress = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  alone = false,
  throughChoice = true,
) => {
  const { states, transitions } = run.input.library;
  const onCodePage = showsCode(state.fingerprint);
  const seen = new Set([state.key]);
  const queue = [state.key];
  for (const from of queue)
    for (const { to } of transitions.filter((t) => t.from === from && !seen.has(t.to))) {
      seen.add(to);
      const next = states.find((other) => other.key === to);
      if (next === undefined) continue;
      if (
        (next.step.approval !== undefined && next.step.approval !== "handoff") ||
        next.step.fields.some((field) => "slot" in field && field.slot === "code") ||
        (!onCodePage &&
          showsCode(next.fingerprint) &&
          !(next.step.fields.some((field) => "accepts" in field) && next.fingerprint.boxes.length <= next.step.fields.length))
      )
        return true;
      const pressOnly =
        next.step.fields.length === 0 && !((onCodePage || !throughChoice) && next.step.methods !== undefined);
      if (pressOnly && !(alone && sameFingerprint(next, state))) queue.push(to);
    }
  return false;
};

/**
 * How a control's form submits, as a reading judged it, in what may put a typed value where no
 * reading judged it: whether its submission goes by GET (`submitMethod`), as the host's guard
 * judges it; whether its form or a control in it names GET (`explicitGet`), which a control that
 * never submits it may name all along; and the origins of its destinations.
 */
type Submits = { readonly get: boolean; readonly namesGet: boolean; readonly origins: string };
const submitsBy = (target: AutofillInspection["targets"]["fields"][number] | undefined): Submits => ({
  get: target?.submitMethod === "get",
  namesGet: target?.explicitGet === true,
  origins: JSON.stringify([...new Set((target?.actions ?? []).map(urlOrigin))].sort()),
});

/**
 * What a state's readings found before typing: each box typed, by its selector, with a step that
 * reads it alone and how its form submitted before it was typed (`boxes`); how the submission of
 * the state's submit, or of its key, went before its first box was typed, where a reading found it
 * (`submit`); and when its typing began (`since`), from which a press after it asks whether the
 * page sent the code itself (`pageSentCode`).
 */
type ReadBefore = {
  readonly boxes: Map<string, { readonly step: AutofillStep; readonly submits: Submits }>;
  submit?: Submits;
  readonly since: number;
};
const readNothing = (since: number): ReadBefore => ({ boxes: new Map(), since });

/**
 * Notes how each box of `step` submits, as `inspection` found it, unless a reading before did, and,
 * before the first box, how its submit's submission goes, unless a reading before did.
 */
const noteSubmits = (readBefore: ReadBefore, step: AutofillStep, inspection: AutofillInspection) => {
  const { submit } = inspection.targets;
  if (readBefore.boxes.size === 0 && readBefore.submit === undefined && submit !== null)
    readBefore.submit = submitsBy(submit);
  for (const [at, field] of step.fields.entries())
    if (!readBefore.boxes.has(field.selector))
      readBefore.boxes.set(field.selector, {
        step: { fields: [field], ...(step.popup === undefined ? {} : { popup: step.popup }) },
        submits: submitsBy(inspection.targets.fields[at]),
      });
};

/**
 * Whether a press on a reading of the page after a box was typed (`inspection`, of `step`) could
 * send what was typed where no reading judged it: a box typed before whose form now submits by
 * GET, names GET, or goes to other origins than the reading before that box was typed found, read
 * from `inspection` where `step` holds the box and read again alone, typing nothing, where it
 * doesn't; or a submit whose own submission now goes by GET where the reading of it before the
 * state's first box was typed found otherwise (`submit`), or, with no such reading, where the
 * first box typed was read otherwise, as a page that turns its form or its button to GET once a
 * box was typed; a submit in a form that went by GET all along, as a form with no method whose
 * page sends it with its own code, beside a box typed outside it, goes on. The host
 * judges each reading as it finds it, so a press on such a reading would send what was typed by
 * GET or elsewhere. A box `step` types for the first time is the host's own to judge in
 * `inspection`. A box the page no longer shows, or no longer lets be typed, has no reading again,
 * and one its reading again refuses as sitting or sending off the site counts as changed. A change
 * of where on the same origins a form posts sends nothing anywhere new, and goes on. A press so
 * refused is kept, in `state`, for the step event of the replay's end (`refusedState`): a reading
 * again's own refusal as it is, else the check `submits_changed` with the part that turned
 * (`submit_method`, `form_method` or `form_action`) and the kind of where it now sends
 * (`destinationKind`), value-free.
 */
const submitsChanged = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  readBefore: ReadBefore,
  step: AutofillStep,
  inspection: AutofillInspection,
) =>
  Effect.gen(function* () {
    const refuse = (refusal: AutofillRefusal) => {
      run.refused = { state: state.key, refusal };
      return true;
    };
    const turnedTo = (part: string, siteOrigin: string, actions: readonly string[] = []) =>
      refuse(
        withCheck({ outcome: "refused", reason: "credential_target_refused" }, "submits_changed", {
          part,
          destinationKind: destinationKind(siteOrigin, actions),
        }),
      );
    const [first] = readBefore.boxes.values();
    const before = readBefore.submit ?? first?.submits;
    if (before === undefined) return false;
    const { submit } = inspection.targets;
    if (submit?.submitMethod === "get" && !before.get)
      return turnedTo("submit_method", inspection.siteOrigin, submit.actions);
    const turned = (before: Submits, now: Submits) =>
      (now.get && !before.get) || (now.namesGet && !before.namesGet)
        ? "form_method"
        : now.origins !== before.origins
          ? "form_action"
          : undefined;
    for (const [selector, typed] of readBefore.boxes) {
      const at = step.fields.findIndex((field) => field.selector === selector);
      const read = at === -1 ? yield* run.input.hooks.inspect(typed.step) : inspection;
      if ("outcome" in read) {
        if (read.reason === "credential_target_refused") return refuse(read);
        continue;
      }
      const target = read.targets.fields[at === -1 ? 0 : at];
      const part = turned(typed.submits, submitsBy(target));
      if (part !== undefined) return turnedTo(part, read.siteOrigin, target?.actions);
    }
    return false;
  });

/**
 * Where a press would send what was typed, by kind alone, for a log: another site than the one
 * the reading judged against (`other_site`), else nowhere a web origin names, such as a script or
 * no destination at all (`unverified`), else that site (`same_site`).
 */
const destinationKind = (siteOrigin: string, urls: readonly string[]) => {
  const parsed = urls.map((url) => (urlOrigin(url).includes("//") ? URL.parse(url) : null));
  if (parsed.some((url) => url !== null && !sameSite(siteOrigin, url))) return "other_site";
  return parsed.length === 0 || parsed.includes(null) ? "unverified" : "same_site";
};

/** Whether the page no longer shows a control of `step`, as the host's inspection finds it. */
const goneFrom = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  step: AutofillStep,
) =>
  Effect.map(run.input.hooks.inspect(step), (found) => "outcome" in found && found.reason === "not_found");

/**
 * Whether the page no longer shows `step`'s submit, as the recipe replay reads a submit gone once
 * the identifiers were typed (`submitGoneAfterTyping`).
 */
const submitGone = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  step: AutofillStep,
) =>
  Effect.map(
    run.input.hooks.inspect(step),
    (found) => "outcome" in found && found.reason === "not_found" && found.target === "submit",
  );

/**
 * Acts in a shown state, one action at a time, and looks at the page after each: each box typed
 * alone (a code's boxes together, with the state's recorded `refills`), then its press. A fuller
 * known state the page shows after a box or while a press waits (`holdStill`) is taken, keeping
 * what was typed; its press reads again only the boxes typed before it that its own step holds.
 * A fill that failed with nothing yet sent, as when the page redrew its form under it, has the
 * state looked for once more in the replay (`gone`), as a recipe screen gone unsent is.
 * A press in a state that typed nothing whose button the page kept disabled through the host's
 * wait clicked nothing, so it waits for its button again and presses it, until the step wait from
 * when its press began, as a recipe's fieldless screen does.
 * A state whose page sent what was typed itself as it was recorded (`pageSends`) is typed as one
 * with no submit, and gets its own submit or submit key only once the page held unsent, and only
 * on a host that tells a code the page sent itself (`enterAfterTyping`).
 * The value of each box typed alone, but a code or security answer, is resolved before the first
 * box is typed and held until that box's fill (`held`), so a value nobody gives ends the replay
 * with nothing typed. A code is asked only at its own box, as the site may send it only then, and a
 * security answer, as the host counts a saved one by the screen it fills.
 * The last box goes in with the state's own submit, in one fill, as a recipe screen's do, so the
 * fill's guards around its click hold for what it typed, such as closing a list the box opened over
 * the submit; never in a state another known state holds, nor one with methods or whose page sends
 * itself, nor where the page doesn't show that submit with the box at once. A press so refused
 * before its click ran, with its controls gone from the page, as one the page took away once the
 * box was typed, goes as after the box alone. A press alone after boxes the state typed goes with
 * them, by the host's click again, which types nothing (`clickAgain`), so its guards on those boxes
 * hold too. No fill that presses after boxes typed before it, no press alone and no Enter in its
 * place goes where its reading, with each box typed before it read again, finds such a box's form
 * now submitting by GET, naming GET or going to other origins than the reading before the box was
 * typed found, or its submit now going by GET where it went otherwise before the state's first box
 * was typed (`submitsChanged`); and Enter in place of the press follows only a press that never
 * went and whose submit the page took away (`submitGone`).
 */
const actIn = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  shown: Shown,
  arrival: ObservedState,
): Effect.Effect<Ended<V> | Acted, E> =>
  Effect.gen(function* () {
    const { replay, input } = run;
    let { state } = shown;
    const { inspection } = shown;
    let reached = arrival;
    const typed = new Set<AutofillSlot>();
    // The code this state typed, held unsent, for the host's look right before the press alone
    // after it; or true once the fill that typed it may have sent it, as a page that sends the code
    // on its last digit does (`clickAgain`).
    let code: string | true | undefined;
    // How and where each box's form submits, as the reading before it was typed found it.
    const readBefore = readNothing(yield* now);
    const acted = (press?: AutofillStep, picked?: NonNullable<AutofillRecipeStep["methods"]>[number]): Acted => ({
      acted: state,
      reached,
      ...(press === undefined || typed.size > 0 || state.step.methods !== undefined || sendsOnPress(run, state)
        ? {}
        : { press }),
      ...(picked !== undefined && isTwoFactorOption(picked) && sendMethods.has(picked.method)
        ? { sends: true as const }
        : {}),
    });
    for (;;) {
      const step = state.step;
      // Before the value-free stop, as a hand-off takes no value.
      if (step.approval === "handoff") return yield* handOff(run, inspection);
      if (
        replay.valueFree &&
        (step.fields.length > 0 ||
          step.approval !== undefined ||
          step.methods !== undefined ||
          sendsOnPress(run, state))
      )
        return stopped(run, valuesNeeded);
      if (step.choice !== undefined && !(input.hosted?.allowedChoices ?? []).includes(step.choice))
        return stopped(run, "sign_in_choice_not_allowed", { choice: step.choice });
      if (step.approval !== undefined)
        return (yield* approve(run, state, inspection, reached.fingerprint)) ?? acted();
      const full = actedStep(run, state, reached.fingerprint);
      let fuller: { readonly state: StateEntry; readonly observed: ObservedState } | undefined;
      const groups = actions(full.fields.filter((field) => !typed.has(field.slot)));
      const sendsItself = step.pageSends === true;
      const alone = groups
        .flat()
        .filter((field) => field.slot !== "code" && field.slot !== "private_answer");
      // One box a slot: a second box of that slot resolves at its own fill.
      const unheld = alone.filter(
        (field, index) =>
          !run.held.has(field.slot) && alone.findIndex((other) => other.slot === field.slot) === index,
      );
      if (alone.length > 1 && unheld.length > 0) {
        const all: AutofillStep = {
          fields: unheld,
          ...(full.popup === undefined ? {} : { popup: full.popup }),
        };
        const here = yield* shownWithin(run, state, all);
        if (typeof here === "string") return stopped(run, here);
        if ("ended" in here) return here;
        const values = yield* replay.values(all, here);
        if (typeof values === "string") return stopped(run, values);
        for (const [index, field] of unheld.entries())
          run.held.set(field.slot, {
            values: values.values.slice(index, index + 1),
            step: { fields: values.step.fields.slice(index, index + 1) },
            // A step takes a recovery code only for its recovery code box.
            recoveryCodes: field.slot === "recovery_code" ? values.recoveryCodes : [],
          });
      }
      for (const [index, fields] of groups.entries()) {
        const keyed = index === groups.length - 1 && full.submitKey !== undefined && !sendsItself;
        const typing: AutofillStep = {
          fields,
          ...(full.popup === undefined ? {} : { popup: full.popup }),
          ...(full.dismiss === undefined ? {} : { dismiss: full.dismiss }),
          ...(full.rejectedMarkers === undefined ? {} : { rejectedMarkers: full.rejectedMarkers }),
          ...(keyed ? { submitKey: full.submitKey } : {}),
        };
        const pressing: AutofillStep | undefined =
          index === groups.length - 1 &&
          !keyed &&
          !sendsItself &&
          full.submit !== undefined &&
          step.methods === undefined &&
          !input.library.states.some((other) => containsFingerprint(state, other))
            ? { ...typing, ...screenSubmit(full), ...(step.choice === undefined ? {} : { choice: step.choice }) }
            : undefined;
        const ready = pressing === undefined ? undefined : yield* shownOn(run, state, pressing);
        const asked = typeof ready === "object" && pressing !== undefined ? pressing : typing;
        const here = typeof ready === "object" ? ready : yield* shownWithin(run, state, typing);
        if (typeof here === "string") return stopped(run, here);
        if ("ended" in here) return here;
        // A fill that presses after boxes typed before it, on a reading taken since.
        if ((asked !== typing || keyed) && (yield* submitsChanged(run, state, readBefore, asked, here)))
          return stopped(run, "credential_target_refused");
        // How the state's submit's submission goes before its first box is typed, where this
        // fill's reading doesn't read it.
        if (readBefore.boxes.size === 0 && here.targets.submit === null && full.submit !== undefined) {
          const submitted = yield* input.hooks.inspect({ fields: [], ...screenSubmit(full) });
          if (!("outcome" in submitted) && submitted.targets.submit !== null)
            readBefore.submit = submitsBy(submitted.targets.submit);
        }
        noteSubmits(readBefore, asked, here);
        const next = asked === typing ? undefined : learnedNext(run, state)[0]?.step;
        const failed = yield* replay.runStep(
          asked,
          here,
          undefined,
          false,
          undefined,
          step.refills ?? [],
          next,
          heldFor(run, fields, asked),
        );
        // A submit refused before its click ran, once every box was typed (`fillFailure`), with
        // the step's controls gone from the page, goes as after the boxes alone; any other submit
        // the fill failed, as a click the guard refused as it fired or one whose form changed how
        // it submits, ends the state, as a press alone would.
        const unpressed =
          asked !== typing &&
          failed === "submit_refused" &&
          !replay.progress.ranMaySend &&
          (yield* goneFrom(run, asked));
        if (failed !== undefined && !unpressed) {
          if (
            run.gone ||
            replay.progress.anythingSent ||
            replay.sent.maySent.size > 0 ||
            (asked !== typing && failed.startsWith("submit_"))
          )
            return stopped(run, failed);
          run.gone = true;
          yield* input.emit({ stage: "retried", reason: "screen_gone" });
          return { acted: state, reached, gone: true };
        }
        for (const field of fields) typed.add(field.slot);
        if (fields.some((field) => field.slot === "code"))
          code = replay.progress.ranMaySend ? true : replay.state.filled.get("code");
        if (keyed || (asked !== typing && !unpressed)) {
          replay.progress.anythingSent = true;
          input.sent.current = true;
          noteExactSent(replay, step, full, here);
          return acted();
        }
        const look = yield* lookAgain(run, state, reached);
        if (look.kind === "moved") return acted();
        if (look.kind === "fuller") {
          fuller = look;
          break;
        }
      }
      if (fuller === undefined && hostSubmits(full) && !sendsItself) {
        if (input.library.states.some((other) => forLogin(run, other) && containsFingerprint(state, other))) {
          const look = yield* holdStill(run, state, reached);
          if (look.kind === "moved") return acted();
          if (look.kind === "fuller") fuller = look;
        }
      }
      if (fuller !== undefined) {
        // The fuller state as if reached now, with what this replay typed still to count as new.
        if (run.visited.length >= maximumStateVisits) return stopped(run, "state_limit");
        yield* input.emit({ stage: "state", state: fuller.state.key, reason: "fuller_state" });
        // Its press judges its own recorded boxes, and a submit it shares with this state, as a
        // recipe screen's does: a box typed before that its step doesn't hold, and a submit of its
        // own, are judged at its own fill.
        for (const selector of readBefore.boxes.keys())
          if (!fuller.state.step.fields.some((field) => field.selector === selector)) readBefore.boxes.delete(selector);
        if (fuller.state.step.submit !== state.step.submit) delete readBefore.submit;
        state = fuller.state;
        reached = {
          ...reached,
          fingerprint: state.fingerprint,
          texts: fuller.observed.texts,
          shownTexts: fuller.observed.shownTexts,
        };
        run.visited.push(state.key);
        continue;
      }
      if (!hostSubmits(full) || sendsItself) {
        const refused = groups.length > 0 ? yield* enterAfterTyping(run, state, full, reached, false, readBefore) : undefined;
        return refused === undefined ? acted() : stopped(run, refused);
      }
      const method = step.methods === undefined ? undefined : yield* methodFor(run, step);
      const typedHere = full.fields.filter((field) => typed.has(field.slot));
      const again = typedHere.length > 0 ? input.hooks.resubmit : undefined;
      const press: AutofillStep = {
        fields: again === undefined ? [] : typedHere,
        ...screenSubmit(full),
        ...(method === undefined ? {} : { submit: method.selector }),
        ...(method?.option === undefined ? {} : { option: method.option }),
        ...(step.choice === undefined ? {} : { choice: step.choice }),
      };
      // A submit that went once the identifiers were typed, as a Continue the site turns into its
      // single sign-on control: Enter in the last field sends their form, once per replay.
      const enterInstead =
        !run.gone &&
        !replay.progress.anythingSent &&
        replay.sent.maySent.size === 0 &&
        full.fields.length > 0 &&
        full.fields.every((field) => field.slot === "email" || field.slot === "username");
      const until = (yield* now) + replay.timing.stepWaitMs;
      let here = enterInstead
        ? yield* shownOn(run, state, press)
        : yield* shownWithin(run, state, press, until);
      if (typeof here === "object" && "ended" in here) return here;
      if (typeof here === "object" && (yield* submitsChanged(run, state, readBefore, press, here)))
        return stopped(run, "credential_target_refused");
      // A press without the code's boxes, as a fuller state's after a box of its own, still goes
      // once the page sent the code.
      const pressedCode = press.fields.some((field) => field.slot === "code") ? code : undefined;
      let failed =
        typeof here === "string"
          ? here
          : again === undefined
            ? yield* replay.runStep(press, here)
            : yield* clickAgain(run, again, press, here, readBefore.since, pressedCode);
      // Nothing typed and its button kept disabled: nothing was clicked, so the press waits again.
      while (failed === "submit_stayed_disabled" && typed.size === 0 && (yield* now) < until) {
        here = yield* shownWithin(run, state, press, until);
        if (typeof here === "object" && "ended" in here) return here;
        failed = typeof here === "string" ? here : yield* replay.runStep(press, here);
      }
      if (
        enterInstead &&
        (failed === "not_found" ||
          (failed === "submit_refused" && !replay.progress.ranMaySend && (yield* submitGone(run, press))))
      ) {
        run.gone = true;
        yield* input.emit({ stage: "retried", reason: "submit_gone_after_typing" });
        const { submit: _gone, submitVia: _via, ...rest } = full;
        const keyed: AutofillStep = { ...rest, submitKey: "Enter" };
        const shown = yield* shownOn(run, state, keyed);
        if (typeof shown === "string") return stopped(run, shown);
        if (yield* submitsChanged(run, state, readBefore, keyed, shown)) return stopped(run, "credential_target_refused");
        const enter = yield* replay.runStep(keyed, shown);
        if (enter !== undefined) return stopped(run, enter);
        replay.progress.anythingSent = true;
        input.sent.current = true;
        noteExactSent(replay, step, full, shown);
        return acted();
      }
      if (typeof here === "string") return stopped(run, here);
      if (failed !== undefined) return stopped(run, failed);
      if (typed.size > 0) {
        replay.progress.anythingSent = true;
        input.sent.current = true;
      }
      noteExactSent(replay, step, full, here);
      if (method !== undefined && replay.progress.chosen === "push") {
        // A yes waits while the page keeps the look the press left (`confirmPush`), but not on a
        // look a state of the login's has, which the replay acts in as before, nor in a pop-up in
        // place, where the read is the page that opened it (`inPopup`).
        const left = inPopup(run, state) ? undefined : yield* input.observe;
        const known = (look: StateFingerprint) =>
          input.library.states.some((other) => forLogin(run, other) && plainly(other, look));
        const look =
          left === undefined || known(left.fingerprint)
            ? Effect.succeed("other" as const)
            : Effect.map(input.observe, (observed) =>
                observed !== undefined && sameFingerprint(observed.fingerprint, left.fingerprint)
                  ? ("shown" as const)
                  : ("other" as const),
              );
        if (!(yield* confirmPush(input, look, replay.timing.pollMs))) return stopped(run, "push_declined");
      }
      return acted(press, method);
    }
  });

/**
 * Whether the page itself sent `code`, which the replay typed and holds unsent, from `since` on,
 * as the host's own reading of the tab's requests tells right before a press after it
 * (`codeSent`); no with no code, on a host without it, or when it fails.
 */
const pageSentCode = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  since: number,
  code: string | undefined,
) => {
  const { codeSent } = run.input.hooks;
  return code === undefined || codeSent === undefined
    ? Effect.succeed(false)
    : Effect.flatten(Effect.try(() => codeSent({ since, code }))).pipe(
        // error-reporting-allow: typed-recovery a host that can't tell whether the page sent the code leaves the press as without the hook
        Effect.orElseSucceed(() => false),
      );
};

/**
 * A state's press with the boxes it typed, by the host's click again (`resubmit`), which types
 * nothing, as the fill that typed them would press: each box must still hold what was typed, and
 * each box of a split code one character, the submit is found in their form and guarded for them,
 * and a click another element catches goes from the keyboard. What was typed counts as sent once
 * the press may have gone, as after a press alone (`settleCarried`), and the press is the step the
 * replay ran last, with whether it may have sent (`ranMaySend`). It runs none of the fill's own records of a step, as the host's click again
 * after a typing that names no submit runs none (`enterAfterTyping`). A code the state typed
 * (`code`) whose fill may have sent it, as when the page sent it on its last digit, or that the
 * page sent itself since the typing began (`since`, `pageSentCode`), gets no press, heard as
 * `key_skipped`, and the replay goes on as after one. Why it did not go, or undefined.
 */
const clickAgain = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  resubmit: NonNullable<Run<E, V, L>["input"]["hooks"]["resubmit"]>,
  press: AutofillStep,
  inspection: AutofillInspection,
  since: number,
  code: string | true | undefined,
) =>
  Effect.gen(function* () {
    const { replay, input } = run;
    if (code === true || (yield* pageSentCode(run, since, code)))
      return yield* input.emit({ stage: "key_skipped", key: "submit", reason: "page_sent" });
    replay.firstCause.submitted();
    const report = yield* resubmit({ step: press, inspection });
    if (maySend(report)) settleCarried(replay);
    yield* input.emit(stepDiagnostic(press, report));
    replay.progress.ran.push(press);
    replay.progress.ranMaySend = maySend(report);
    return fillFailure(report);
  });

/**
 * After typing a state that names no submit nor submit key, whose page was to send what was typed
 * itself, as a code box that sends on its last digit, while what it typed is still held unsent:
 * once the page held (`held`), `enterMs` from the typing, the look it had then (`stateAfter`), with
 * the state's boxes and every box it typed still holding something, and no recorded error marker
 * of a state acted in shows, Enter in the last field, once, by the host's click again, which types
 * nothing (`resubmit`), as a keyed step's would. A fill that may have sent what it typed, as when
 * the page sent the code itself (the host's `codeSent`), gets none, however long the site takes to
 * answer it; nor does one whose code the page sent itself since the typing began, as the host's
 * reading of the tab's requests right before the press tells (`pageSentCode`); nor does a page that
 * moved, or could not be read, at once. Never where the host
 * refuses the key, nor where the field's form shows a submit control, nor on a host with no click
 * again. On a host that tells a code the page sent itself (`checksCodeSent`), a step whose every
 * field takes a code gets its Enter even in a box in no form, whose page's own script may listen
 * for it (`codeKey`), and when no request left the page from that Enter until it settled
 * (`requestSent`) and the page then held once more, Tab in that box, once, for a page that sends
 * the code as the focus leaves the box: Tab types nothing and repeats no key a page may already
 * have sent the code on. Another host presses no key in a code box in no form. A press that may
 * have gone out is heard as `retried`, and one not made as `key_skipped`, with why: the page's own
 * send, the host's refusal, a submit control, a host that can't tell a code the page sent, or a
 * request the Enter sent. The Enter that may have gone out sends what was typed, and after a code
 * typed again (`retry`) counts as one try of the code retry bound, as a submit would; the Tab
 * counts nothing more. A state whose page sent what was typed itself as it was recorded
 * (`pageSends`) gets its own submit or submit key there in place of Enter, under the same holds,
 * whatever its form shows, and no Tab after it, but only on a host that tells a code the page sent
 * itself (`checksCodeSent`): another host presses nothing there. Neither key, nor that submit,
 * goes where the reading for it finds a box typed in a form that now submits by GET, names GET or
 * goes to other origins than the reading before the box was typed found, or a submit now going by
 * GET (`readBefore`, `submitsChanged`): that is
 * `credential_target_refused`, which ends the replay. The replay then waits for the next state as
 * after any typing.
 */
const enterAfterTyping = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  step: AutofillStep,
  reached: ObservedState,
  retry: boolean,
  readBefore: ReadBefore,
) =>
  Effect.gen(function* () {
    const { replay, input } = run;
    const { resubmit } = input.hooks;
    const own = state.step.pageSends === true && hostSubmits(step);
    if (resubmit === undefined || (hostSubmits(step) && !own) || step.fields.length === 0) return;
    const skipped = (key: "Enter" | "Tab" | "submit", reason: string) =>
      input.emit({ stage: "key_skipped", key, reason });
    // The slots the sign-in holds as typed until they go out (`filled`), which a date of birth,
    // ZIP, recovery code or private answer never is.
    const kept = step.fields.filter((field) => !isExtraSecret(field.slot) && field.slot !== "private_answer");
    if (!kept.some((field) => replay.state.filled.has(field.slot)))
      return kept.length === 0 ? undefined : yield* skipped(own ? "submit" : "Enter", "page_sent");
    const typed = (read: ObservedState) => read.boxes.filter((box) => !box.empty).length;
    const first = yield* input.observe;
    if (first === undefined) return;
    const look = stateAfter(reached, first);
    if (!sameBoxes(look, reached.fingerprint) || typed(first) === 0) return;
    const held = Effect.gen(function* () {
      const since = yield* now;
      for (;;) {
        const marked = yield* markersShown(run);
        if (marked === "unavailable" || marked.length > 0) return false;
        if ((yield* now) - since >= (run.quiet.enterMs ?? statesQuiet.enterMs)) return true;
        yield* pause(run);
        const read = yield* input.observe;
        if (read === undefined || !sameFingerprint(stateAfter(reached, read), look) || typed(read) < typed(first))
          return false;
      }
    });
    if (!(yield* held)) return;
    const codeOnly = step.fields.every((field) => field.slot === "code");
    const keyed: AutofillStep = own
      ? { fields: step.fields, ...screenSubmit(step) }
      : {
          fields: step.fields,
          ...(step.popup === undefined ? {} : { popup: step.popup }),
          submitKey: "Enter",
          ...(codeOnly ? { codeKey: "Enter" as const } : {}),
        };
    const here = yield* shownOn(run, state, keyed);
    if (typeof here === "string") return yield* skipped(own ? "submit" : "Enter", here);
    if (!own && (here.screen.submitKey?.submitControls ?? 0) > 0)
      return yield* skipped("Enter", "submit_control");
    // Nothing else shows that a page sent its code itself, or that a box in no form did: a host
    // that can't tell presses nothing.
    const checked = input.hooks.checksCodeSent === true;
    if (!checked && (own || (codeOnly && (here.targets.submit?.submitMethod ?? null) === null)))
      return yield* skipped(own ? "submit" : "Enter", "no_code_sent_check");
    if (yield* submitsChanged(run, state, readBefore, keyed, here)) return "credential_target_refused" as const;
    if (yield* pageSentCode(run, readBefore.since, replay.state.filled.get("code"))) return yield* skipped(own ? "submit" : "Enter", "page_sent");
    const pressed = yield* resubmit({ step: keyed, inspection: here });
    const sent = maySend(pressed);
    if (sent) yield* input.emit({ stage: "retried", reason: own ? "submit_after_typing" : "enter_after_typing" });
    yield* input.emit(stepDiagnostic(keyed, pressed));
    if (!sent) return;
    settleCarried(replay);
    replay.progress.anythingSent = true;
    input.sent.current = true;
    noteExactSent(replay, state.step, step, here);
    if (retry && step.fields.some((field) => field.slot === "code")) replay.codeAttempts.current += 1;
    // A press whose answer was lost may have had the page send the code, as one a request left on.
    if (own || !codeOnly || !checked || pressed.outcome !== "filled") return;
    if (pressed.requestSent === true) return yield* skipped("Tab", "request_sent");
    if (!(yield* held)) return;
    const tabbed: AutofillStep = { ...keyed, codeKey: "Tab" };
    const shown = yield* shownOn(run, state, tabbed);
    if (typeof shown === "string") return yield* skipped("Tab", shown);
    if (yield* submitsChanged(run, state, readBefore, tabbed, shown)) return "credential_target_refused" as const;
    const nudged = yield* resubmit({ step: tabbed, inspection: shown });
    if (maySend(nudged)) yield* input.emit({ stage: "retried", reason: "tab_after_enter" });
    yield* input.emit(stepDiagnostic(tabbed, nudged));
  });

/**
 * What the state just acted in, showing again, asks (`Again`): its press once more, typing nothing;
 * a new code from the caller in its code boxes, with its submit and each password box beside them
 * the site emptied, as the recipe replay's code retry types (`emptyRetryFields`), which ends
 * `ambiguous_combined_rejection` where the password box is empty and no code marker showed, as
 * either half may be the one refused, and `code_rejected`, asking for no code, where the password
 * already went out twice, as on a page that asked for it again beside the code, since a password
 * goes out at most twice this way, as there (`refillRefused`); the last code counted refused
 * whether or not the site showed a refusal, so it never goes in again, and bounded as the recipe
 * replay bounds a refused code's retries (`runStep` with `rejected`), each code typed again one try
 * even when nothing showed it went out, and a state with no submit gets its Enter, or a state whose
 * page sends the code itself (`pageSends`) its code typed alone and then, on a host that tells a
 * code the page sent itself, its own submit (`enterAfterTyping`); or the emailed link the site's
 * answer named, pasted and opened as an approval's (`openPastedLink`), once per sign-in.
 */
const actAgain = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  last: Acted,
  again: Again,
) =>
  Effect.gen(function* () {
    const { replay, input } = run;
    const state = last.acted;
    const full = actedStep(run, state, last.reached.fingerprint);
    // As the recipe replay's code retry: the code boxes, and each password box the site emptied.
    const fields = again.again === "code" ? yield* emptyRetryFields(run.as, full, again.explicit) : [];
    if (typeof fields === "string") return stopped(run, fields);
    const step: AutofillStep =
      again.again === "repress" && last.press !== undefined
        ? last.press
        : again.again === "code"
          ? { ...full, fields }
          : { fields: [], ...(full.popup === undefined ? {} : { popup: full.popup }) };
    // A code retry's event says whether the site showed its refusal, or only the code page stayed.
    yield* input.emit({
      stage: "retried",
      reason: `state_${again.again}`,
      ...(again.again === "code" ? { refusalShown: again.explicit } : {}),
    });
    const { submit: _submit, submitKey: _key, submitVia: _via, ...alone } = step;
    const typing = again.again === "code" && state.step.pageSends === true ? alone : step;
    const here = yield* shownWithin(run, state, typing);
    if (typeof here === "string") return stopped(run, here);
    if ("ended" in here) return here;
    if (again.again === "link") {
      replay.progress.linkAsked = true;
      const opened = yield* openPastedLink(run.as, here);
      return opened === "opened" ? { acted: state, reached: last.reached } : stopped(run, opened);
    }
    if (again.again === "code") replay.recordRejected(["code"]);
    // How its boxes' forms submit before the code is typed again, for the Enter after it.
    const readBefore = readNothing(yield* now);
    noteSubmits(readBefore, typing, here);
    const tries = replay.codeAttempts.current;
    const failed =
      again.again === "code"
        ? yield* replay.runStep(typing, here, "rejected", again.explicit)
        : yield* replay.runStep(step, here);
    if (failed !== undefined) return stopped(run, failed);
    if (again.again === "code") {
      const refused = yield* enterAfterTyping(run, state, step, last.reached, true, readBefore);
      if (refused !== undefined) return stopped(run, refused);
      // A box that sends itself, and that the site empties, shows no send: the code still counts.
      if (replay.codeAttempts.current === tries) replay.codeAttempts.current += 1;
    }
    return { acted: state, reached: last.reached } satisfies Acted;
  });

/**
 * The state a value-free replay stopped in for values (`from`), with the page as read now, when
 * the page still shows it as that replay told it: the same look after the state before
 * (`stateAfter`, `lookedFor`), its top origin included, and its controls shown on its origin
 * (`shownOn`), at one look; else why not. Never a state that looks like one the replay acted in before it, as a
 * learned look-alike does (`state_alike`): a page gone back to that state reads the same, and only
 * `arrive`'s wait tells them apart. Nor one the login's own route leaves out where it holds a state
 * with that look (`state_not_own`), as a stop of a value-free replay given no `choices` may be.
 */
const stillShown = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  from: SignInStatesStop,
) =>
  Effect.gen(function* () {
    const { states } = run.input.library;
    const state = states.find((known) => known.key === from.state);
    if (state === undefined || from.visited.at(-1) !== from.state) return "state_unknown";
    const before = from.visited.slice(0, -1);
    if (states.some((known) => before.includes(known.key) && sameFingerprint(known, state))) return "state_alike";
    if (ranked({ ...run, visited: before }, [state], looksLike(state)).length === 0) return "state_not_own";
    const read = yield* run.input.observe;
    if (read === undefined) return "page_unread";
    const seen = stateAfter(from.before, read);
    if (!lookedFor(state, seen)) return "page_changed";
    run.seen = seen;
    if (run.input.inPlace === true && !leadsToNewMarker(run, state)) return "marker_shown_before";
    const shown = yield* shownOn(run, state, resolved(run, state.step));
    return typeof shown === "string" ? shown : { state, inspection: shown, observed: read };
  });

/**
 * In place (`inPlace`), the known state the page shows as the replay starts, in the order this
 * login takes them (`matchState`), one in a pop-up told by its controls there, and only one that
 * leads to a marker the page has not shown at any look so far (`leadsToNewMarker`): the first look one
 * shows at; else why not, the origin rule's refusal at once (`refusedOrigin`), else
 * `state_not_shown` once the page's look held still `quietMs`, or `capMs` passed.
 */
const shownHere = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) =>
  Effect.gen(function* () {
    const start = yield* now;
    let held: { readonly text: string; readonly since: number } | undefined;
    for (;;) {
      const read = yield* run.input.observe;
      const at = yield* now;
      if (read !== undefined) {
        run.seen = read.fingerprint;
        yield* noteShownBefore(run);
        const shown = yield* matchState(run, read.fingerprint, undefined, undefined, false);
        if (typeof shown === "object" && "refusedOrigin" in shown) return shown.refusedOrigin;
        if (typeof shown === "object" && !("returned" in shown)) return { ...shown, observed: read };
      }
      // A page the host can't read holds still as one look.
      const text = read === undefined ? "" : fingerprintText(read.fingerprint);
      if (held?.text !== text) held = { text, since: at };
      if (at - held.since >= run.quiet.quietMs || at - start >= run.quiet.capMs) return "state_not_shown";
      yield* pause(run);
    }
  });

/**
 * In place (`inPlace`), the markers the page shows before the replay acts (`shownBefore`): each
 * whose check passes, or fails only for a password field or a challenge's form that shows beside
 * it, as a step-up's own form does.
 */
const noteShownBefore = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
) =>
  Effect.gen(function* () {
    for (const marker of run.markers) {
      const onPage = { selector: marker.selector, urlPath: marker.urlPath };
      if (onPage.selector === undefined && onPage.urlPath === undefined) continue;
      const check = yield* run.input.hooks.check(onPage, run.as.recipe.steps, run.replay.state.steps);
      // A marker that shows beside the step-up's own form fails the check for that form alone.
      if (check.signedIn || check.failed === "password_field_visible" || check.failed === "challenge_form_visible")
        run.shownBefore.add(marker.key);
    }
  });

/**
 * Replays a sign-in from a library of states on the run's own browser with the host's fill, from
 * the entry URL, or in place from the page as it is (`inPlace`): it matches the page to a known
 * state, acts there one action at a time, and waits for the next known state, until a signed-in
 * marker verifies the login, a stop rule ends it, or the page shows a state no one knows. Each box goes through the recipe replay's inspection and its
 * screen's origin rule (`admitScreen`), each value through its fill, and a secret goes out at most
 * once in a state. A recipe never runs here; this runs only for a library. Only a replay in place
 * reads a step-up's entries (`stepUp`); any other leaves them out, with every transition to or
 * from them. One that did not sign in after it acted in a state taking a private answer, with no
 * password box it typed showing again, lets the host flag a saved security answer whose question
 * shows again (`hosted.refuseShownAnswer`), as the recipe replay does.
 */
export const replaySignInStates = <
  E extends YieldableError,
  V extends string,
  L extends AutofillLogin,
>(
  given: SignInStatesReplayInput<E, V, L>,
): Effect.Effect<SignInStatesOutcome<V>, E> =>
  Effect.gen(function* () {
    const stepUp = new Set(
      [...given.library.states, ...given.library.signedIn].filter((entry) => entry.stepUp === true).map((entry) => entry.key),
    );
    const input =
      given.inPlace === true || stepUp.size === 0
        ? given
        : {
            ...given,
            library: {
              ...given.library,
              states: given.library.states.filter((entry) => !stepUp.has(entry.key)),
              transitions: given.library.transitions.filter((entry) => !stepUp.has(entry.from) && !stepUp.has(entry.to)),
              signedIn: given.library.signedIn.filter((entry) => !stepUp.has(entry.key)),
            },
          };
    const { library } = input;
    const picked = library.signedIn.filter((marker) => marker.key === input.choices?.signedIn);
    // The login's own marker, then the newest first, as the recipe view takes the newest.
    const markers = [...picked, ...library.signedIn.filter((marker) => !picked.includes(marker)).reverse()];
    // Every state in library order, as `markersShown` reads its steps by their place there. Not in
    // place the library holds no step-up, so this is the login's recipe with the marker it takes.
    const recipe = signInStatesStepUpRecipe(library, input.choices);
    if (recipe === undefined)
      return {
        outcome: "unsent",
        reason: "states_empty",
        visited: [],
        ...(input.from === undefined ? {} : { fromStop: { continued: false, reason: "states_empty" } }),
      } as SignInStatesOutcome<V>;
    // A library that hands off signs in only once a marker shows, never on a page that can't tell,
    // as a recipe that hands off (`markerOnly`).
    const { confirmCantTell: _cantTell, ...markerOnly } = input.hooks;
    const held = handsOffSignIn(recipe) ? { ...input, hooks: markerOnly } : input;
    const as: AutofillReplayInput<E, V, L> = { ...held, recipe };
    const run: Run<E, V, L> = {
      input: held,
      mainTab: false,
      as,
      replay: makeReplay(as),
      quiet: input.quiet ?? statesQuiet,
      markers,
      visited: [],
      gone: false,
      answered: new Set(),
      held: new Map(),
      page: undefined,
      seen: undefined,
      missing: undefined,
      asked: new Map(),
      hinted: false,
      admission: undefined,
      refused: undefined,
      checks: new Map(),
      unread: 0,
      shownBefore: new Set(),
    };
    if (input.inPlace === true) yield* noteShownBefore(run);
    const from = input.from === undefined ? undefined : yield* stillShown(run, input.from);
    const here = typeof from === "object" || input.inPlace !== true ? undefined : yield* shownHere(run);
    // As the recipe replay does, the first failed load after a submit is heard (`firstCause`), for
    // a state whose controls never show to name it (`notFound`).
    const removeFailureListener = input.hooks.onLoadFailure?.(run.replay.firstCause.heard);
    const ended = yield* Effect.gen(function* () {
      if (typeof from === "object") run.visited.push(...(input.from?.visited ?? []).slice(0, -1));
      else if (input.inPlace !== true) yield* input.hooks.open(input.entryUrl);
      return typeof here === "string"
        ? stopped(run, here).ended
        : yield* walk(run, typeof from === "object" ? from : here);
    }).pipe(Effect.ensuring(Effect.sync(() => removeFailureListener?.())));
    if ("reason" in ended && ended.reason === "not_found") yield* notFound(run);
    // Why no known state on the page's top origin was the page, with codes and counts alone.
    if ("reason" in ended && (ended.reason === "not_found" || ended.reason === "unknown_state"))
      yield* input.emit({
        stage: "states_unmatched",
        unread: run.unread,
        checks: library.states
          .filter((state) => state.fingerprint.top === run.seen?.top)
          .map((state) => ({ state: state.key, check: run.checks.get(state.key) ?? "look" })),
      });
    // As the recipe replay's last check: a password box that shows again is the site's answer.
    const password = run.replay.progress.ran.findLast((step) => step.fields.some((field) => field.slot === "password"));
    if (
      ended.outcome !== "signed_in" &&
      run.asked.size > 0 &&
      (password === undefined || !(yield* stillShows(run.as, password)))
    )
      yield* run.replay.refuseShownAnswer;
    if ("reason" in ended) yield* refusedState(run, ended.reason);
    return from === undefined
      ? ended
      : {
          ...ended,
          fromStop: typeof from === "string" ? { continued: false, reason: from } : { continued: true },
        };
  });

/**
 * The emailed link's approval state a sign-in learned after `state` that this login takes there
 * (`ownApproval`), the first in the order it takes them (`ranked`), with its inspection, once the
 * identifier went out and only where the recipe replay admits the page as that link's screen
 * (`approvalShown`), as the recipe replay looks for a code box only there, and the page's look
 * (`look`) shows code boxes alone, as one that shows a password box is no approval's page even at
 * the link page's own address, which the recipe replay admits before it looks: where its page
 * was, a site may show a code box this time.
 */
const linkHere = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  state: StateEntry,
  look: StateFingerprint,
) =>
  Effect.gen(function* () {
    if (![...run.replay.state.submittedSlots].some(isIdentifier) || !look.boxes.every((box) => box.kind === "code"))
      return undefined;
    const next = new Set(run.input.library.transitions.filter((t) => t.from === state.key).map((t) => t.to));
    const led = (other: StateEntry) => ownApproval(run, next, other) && other.step.approval === "email_link";
    const [link] = ranked(run, run.input.library.states.filter(led), led);
    const inspection = link === undefined ? undefined : yield* approvalShown(run, link);
    return link === undefined || inspection === undefined ? undefined : { state: link, inspection };
  });

/**
 * Whether the press the replay made last (`last`) was to have the site send a code: at a method
 * choice, a pick of a method it sends by; elsewhere, a press that may have the site send one
 * (`sendsOnPress`), unless the host's own generator may give the code, as it does with no method
 * picked or for the app method. A press that typed is never judged so, as a site may answer a
 * password or identifier with an error that asks for the second step.
 */
const sentCodeBy = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  last: Acted,
) => {
  if (resolved(run, last.acted.step).fields.length > 0) return false;
  if (last.acted.step.methods !== undefined) return last.sends === true;
  const { chosen } = run.replay.progress;
  const generated = run.input.hosted?.code !== undefined && (chosen === undefined || chosen === "totp");
  return !generated && sendsOnPress(run, last.acted, true);
};

/**
 * The replay from the page it is on: each known state it shows in turn, from `first` when given,
 * as the state the page shows now. A value-free replay that stopped for values in a state it
 * reached gives where (`stop`). Once the password went out, or for a login with no password once
 * anything went out, as the recipe replay's last check probes, a page no state knows that shows a code
 * box, where the box typed last shows no more, gets the code there, as a code screen a recipe never
 * recorded does (`unrecordedCode`), once and only while no code may have gone out, and the replay
 * goes on; a caller that records such a page itself (`codeRowByPlace: false`) gets the unknown
 * state. Such a page that shows again where it was found, but for a box with no submit whose send
 * was not seen, refused that code, with or without an error: it gets one more code, never the
 * refused one nor the host's own generator's, as a recipe replay's code retry there
 * (`codeShownAgain`), and the replay goes on, unless the site's own answer
 * names a locked account (`hosted.siteAnswer`, read on the texts the page didn't show before the code
 * went in), which ends it (`account_locked`) with no code asked again, as in a code state; shown once
 * more, it is the unknown state. One that then signs in names the page (`unrecordedCode`). Where the state acted in
 * last led to an emailed link's approval on a page the recipe replay admits as its screen
 * (`linkHere`), the page takes the code as the recipe replay's link screen does (`onLinkScreen`):
 * never the host generator's, and with no code given, the link's own question is asked as in its
 * state. A state that takes a code, reached by a press that was to have the site send it
 * (`sentCodeBy`), where the host marked the site's error answer to that press's own request
 * (`firstCause`), ends the replay `code_not_sent` with no code asked: the site couldn't send it.
 * A recovery code still held once it ends goes back unspent.
 */
const walk = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  first: (Shown & { readonly observed: ObservedState }) | undefined,
) =>
  Effect.gen(function* () {
    const { input } = run;
    let last: Acted | undefined;
    let next = first;
    const probed = { current: false };
    let answered: SignInStatesOutcome<V>["unrecordedCode"];
    let retried = false;
    // That page as read before its code went in, which the site's answer is read against.
    let codeRead: ObservedState | undefined;
    const named = (ended: SignInStatesOutcome<V>) =>
      answered !== undefined && ended.outcome === "signed_in" ? { ...ended, unrecordedCode: answered } : ended;
    for (;;) {
      const arrived = next ?? (yield* arrive(run, last));
      next = undefined;
      if (isAgain(arrived)) {
        if (last === undefined) return stopped(run, "state_repeated").ended;
        const again = yield* actAgain(run, last, arrived);
        if ("ended" in again) return again.ended;
        last = again;
        continue;
      }
      if ("ended" in arrived) {
        const unknown = arrived.ended.unknownState?.fingerprint;
        // The code page answered here before, shown again where it was found, refused its code.
        const shown = unknown !== undefined && answered !== undefined && !retried ? yield* codeShownAgain(run.as, run.replay) : undefined;
        const here = shown === undefined ? undefined : yield* input.hooks.inspect(shown);
        if (shown !== undefined && here !== undefined && !("outcome" in here)) {
          // A locked account the site's own answer names ends it with no code asked again, as in a code state.
          const answer = input.hosted?.siteAnswer;
          const now = answer === undefined ? undefined : yield* input.observe;
          const said =
            answer === undefined || now === undefined
              ? undefined
              : yield* answer(newTexts(now, codeRead));
          if (said === "locked") return stopped(run, "account_locked").ended;
          retried = true;
          yield* input.emit({ stage: "retried", reason: "unrecorded_code" });
          run.replay.recordRejected(["code"]);
          const failed = yield* run.replay.runStep(shown, here, "rejected");
          if (failed !== undefined) return stopped(run, failed).ended;
          continue;
        }
        // The last box typed still showing is the site's answer to it, as a login page come back.
        const typed = run.replay.progress.ran.findLast((step) => step.fields.length > 0);
        const link = last === undefined || unknown === undefined ? undefined : yield* linkHere(run, last.acted, unknown);
        const probe =
          unknown !== undefined &&
          (run.replay.sent.seenSent("password") ||
            (run.input.credentials?.password === undefined && run.replay.progress.anythingSent) ||
            link !== undefined) &&
          input.codeRowByPlace !== false &&
          typed !== undefined &&
          !(yield* stillShows(run.as, typed));
        const before = probe && input.hosted?.siteAnswer !== undefined ? yield* input.observe : undefined;
        const code = probe ? yield* unrecordedCode(run.as, run.replay, probed, link !== undefined, true) : "none";
        if (code === "ran" && unknown !== undefined) {
          codeRead = before;
          const after = arrived.ended.unknownState?.after;
          // The look was read before the step, so the step is kept only on that look's top page.
          const read = run.replay.progress.unrecordedCodeStep;
          const step =
            unknown.popup !== true && URL.parse(read?.page ?? "")?.origin === unknown.top ? read : undefined;
          answered = {
            fingerprint: unknown,
            ...(after === undefined ? {} : { after }),
            ...(step === undefined ? {} : { step }),
          };
          continue;
        }
        if (code === "link_code_unanswered" && link !== undefined) {
          // Nobody gave the code: the link's own question, as in its state, on the page as it is.
          const read = yield* input.observe;
          if (read === undefined) return named(arrived.ended);
          next = { ...link, observed: read };
          continue;
        }
        if (code !== "none") return stopped(run, code).ended;
        return named(arrived.ended);
      }
      if (run.visited.length >= maximumStateVisits) return stopped(run, "state_limit").ended;
      run.visited.push(arrived.state.key);
      run.missing = undefined;
      if (takesPrivateAnswer(arrived.state))
        run.asked.set(arrived.state.key, [
          ...(run.asked.get(arrived.state.key) ?? []),
          { message: run.seen?.message, question: questionOf(arrived.inspection) },
        ]);
      yield* input.emit({
        stage: "state",
        state: arrived.state.key,
        ...("by" in arrived && arrived.by !== undefined
          ? {
              reason:
                arrived.by === "row"
                  ? "code_row"
                  : arrived.by === "newer"
                    ? "newer_look_alike"
                    : arrived.by === "methods"
                      ? "same_methods"
                      : arrived.by === "origin"
                        ? "approval_origin"
                        : arrived.by === "filled"
                          ? "filled_boxes"
                          : arrived.by === "settled"
                            ? "settled_page"
                            : "same_control",
            }
          : {}),
      });
      // The site answered the press that was to have it send the code with an error: it couldn't.
      const refused = run.replay.firstCause.refused();
      if (refused !== undefined && last !== undefined && takesCodeIn(run, arrived.state) && sentCodeBy(run, last)) {
        yield* input.emit({ stage: "code_not_sent", state: last.acted.key, ...refused });
        return stopped(run, "code_not_sent").ended;
      }
      const done = yield* actIn(run, arrived, arrived.observed);
      if ("ended" in done) return named(withStop(run, done.ended, arrived.state, last));
      last = done;
    }
  }).pipe(Effect.ensuring(giveBackHeld(run)));

/**
 * A value-free replay's stop for values in `state`, the state it reached last, with where it
 * stopped (`stop`), the page read when it reached the state before kept unless that state's
 * controls went (`gone`), as `arrive` told `state` from it; any other end as it is.
 */
const withStop = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  run: Run<E, V, L>,
  ended: SignInStatesOutcome<V>,
  state: StateEntry,
  last: Acted | undefined,
): SignInStatesOutcome<V> => {
  if (
    !run.replay.valueFree ||
    ended.outcome === "signed_in" ||
    ended.reason !== valuesNeeded ||
    run.visited.at(-1) !== state.key
  )
    return ended;
  const visited = [...run.visited];
  const before = last === undefined || last.gone === true ? undefined : last.reached;
  return { ...ended, stop: () => ({ visited, state: state.key, ...(before === undefined ? {} : { before }) }) };
};
