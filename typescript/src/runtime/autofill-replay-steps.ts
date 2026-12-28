import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import type { YieldableError } from "effect/Cause";
import type { MarkerSettle } from "../destinations/marker-settle.js";
import type { SignInRecipe, SignInRecipeStep } from "../destinations/sign-in-recipe.js";
import type { CheckedWorkspace, ReplayWorkspace } from "./autofill-replay-workspace.js";
import {
  type AutofillRecipeStep,
  isSecondFactor,
  type RejectedMarker,
  type SignInChoice,
  SignInMethodChoice,
} from "../destinations/autofill-recipe.js";
import type {
  AutofillInspection,
  AutofillSlot,
  AutofillStep,
  AutofillStepReport,
} from "../destinations/autofill-step.js";
import { refusalEvidence } from "../destinations/autofill-refusal-evidence.js";
import { urlOrigin } from "../destinations/autofill-refusal.js";
import {
  type AutofillHooks,
  type AutofillSecret,
  type SecretBroker,
  type SecurityAnswerFills,
  isSecret,
  type NamedFields,
  provesLogin,
  takesAnotherCode,
} from "./autofill-state.js";
import type {
  AnsweredLoginFields,
  AutofillLogin,
  HostedValues,
  makeAutofillValues,
  TakenRecoveryCode,
} from "./autofill-values.js";
import {
  type AutofillValueFailure,
  type ShownAnswerField,
  savedLoginFieldSaveOffer,
} from "./login-field-asks.js";
import type { WebsiteCredentials } from "./authentication.js";
import type { InputAsker, Question } from "./input-request.js";
import type { EventSink } from "./context.js";
import type { ClearThenResubmit } from "./autofill-replay-screens.js";
import type { ReplaySession } from "./autofill-replay-session.js";

// A run's replay of an autofill sign-in recipe: its contract and the pieces of one step.

/**
 * A replay that signed in, on the workspace origin its check verified for a tool with a workspace
 * relation; `cantTell` when it ended on a page that can't tell, which no check of the marker has
 * proven.
 */
type SignedInReplay = {
  readonly outcome: "signed_in";
  readonly cantTell?: true;
} & CheckedWorkspace;

/**
 * How a run's replay of the published recipe ended:
 * - `signed_in`: the host checked the indicator and verified the login's identity;
 *   `alreadySignedIn` when the bound profile was signed in and no credential field was sent;
 *   `handedOff` when a person signed in on a hand-off screen, with nothing typed;
 *   `cantTell` when a sign-in that may end on a page that can't tell ended on one (see
 *   `confirmCantTell`).
 * - `unsent`: nothing reached the site.
 * - `unclear`: something may have reached the site and the recipe's sign-in check failed.
 * `password_rejected` means the site took the password and showed its screen again, so the owner
 * may be asked for the login; `challenge_unsolved` means a screen never showed behind a challenge
 * the host could not clear, whose vendor `challenge` names; `sign_in_choice_not_allowed` means a
 * recorded screen that names a `choice` showed and the run's caller did not allow it, so the
 * replay stopped before its submit, and `choice` names it.
 */
export type AutofillReplayOutcome<V extends string = string> =
  | (SignedInReplay & { readonly alreadySignedIn: true })
  | (SignedInReplay & {
      readonly alreadySignedIn: false;
      /** It submitted the login's identifier and its password or code, or passed an approval. */
      readonly loginProved: boolean;
      /** A person signed in on the recipe's hand-off screen, and the marker shows. */
      readonly handedOff?: true;
    })
  | {
      readonly outcome: "unsent";
      readonly reason: string;
      readonly rejectedFields?: readonly RejectedMarker["slot"][];
      readonly challenge?: V;
      readonly choice?: SignInChoice;
    }
  | {
      readonly outcome: "unclear";
      readonly reason: string;
      readonly rejectedFields?: readonly RejectedMarker["slot"][];
      readonly challenge?: V;
      readonly choice?: SignInChoice;
    };

/** Why a code screen takes another code: the site refused the last one, or its screen came back. */
export type CodeRetry = "rejected";

/** Private existing-attempt state survives browser and credential replay rebuilds. */
export interface AutofillRetryState {
  readonly rejectedValues: Partial<Record<AutofillSlot, Set<string>>>;
  readonly lastFilled: Partial<Record<AutofillSlot, string>>;
  readonly correctionRequests: Partial<Record<AutofillSlot, number>>;
  readonly codeRequests: { current: number };
  readonly codeAttempts: { current: number };
}

/**
 * How a replay waits: for each screen to show, and between polls. A replay has no cumulative
 * budget: finite recorded screens, each waited at most `stepWaitMs`, the per-field correction and
 * code retry bounds, protected input expiry and cancellation bound it.
 */
export interface AutofillReplayTiming {
  readonly stepWaitMs: number;
  readonly pollMs: number;
  /** How long after a cleared challenge the replay lets the page answer before it clicks again. */
  readonly clearSettleMs?: number;
  /**
   * How often the marker wait after the screens looks for a code screen the recipe never recorded,
   * between its marker checks (1 s when absent).
   */
  readonly codeLookMs?: number;
  /**
   * How long a hand-off screen's full check waits for a marker drawn late, on a page that settled
   * without one (`markerSettle` when absent).
   */
  readonly markerSettle?: MarkerSettle;
}
/** How long a replay waits for a recorded screen's fields before it gives up: sign-in pages are often slow. */
const recordedScreenWaitMs = 30_000;
export const defaultTiming: AutofillReplayTiming = {
  stepWaitMs: recordedScreenWaitMs,
  pollMs: 250,
};

/**
 * Why a value-free replay stopped: the screen it reached needs the login's values, which the run
 * reads before it replays again from the entry URL.
 */
export const valuesNeeded = "values_needed";

/** The methods' names, as the caller reads them. */
export const methodLabels: Record<SignInMethodChoice, string> = {
  sms: "Text message",
  call: "Phone call",
  email: "Email",
  totp: "Authenticator app",
  push: "Push notification",
  recovery_code: "Recovery code",
};

/** A recorded method choice's two-factor option, which a run picks again; never a way in. */
export type SignInMethodOption = NonNullable<AutofillRecipeStep["methods"]>[number] & {
  readonly method: SignInMethodChoice;
};
const isTwoFactorMethod = Schema.is(SignInMethodChoice);
/** Whether a recorded method choice's option is a two-factor method rather than a way in. */
export const isTwoFactorOption = (
  option: NonNullable<AutofillRecipeStep["methods"]>[number],
): option is SignInMethodOption => isTwoFactorMethod(option.method);

/**
 * What a host adds to a replay from what it keeps besides the login's record, each optional: the
 * values it gives (`HostedValues`), its record of the saved security answers it types, and:
 * - `login`: each step's login with the host's own fields, given the method this replay picked
 *   (`chosen`) and whether a code may come from the host's own generator (`seedAllowed`);
 * - `method`: a method choice the host decides before the owner is asked;
 * - `settleRecoveryCodes`: a filled step's recovery codes, used when it reached the page, else
 *   given back;
 * - `identifierConflict`: whether the host refuses the identifiers a step would type;
 * - `refuseShownAnswer`: after a failed check, a saved answer whose question shows again;
 * - `resubmit`: the challenge look at a screen that has not shown, once the page settled without
 *   it and at its deadline, which may send the last screen again after a clear;
 * - `allowedChoices`: the recorded screens' choices this run's caller allowed, whose submits the
 *   replay presses. None when absent, so the replay stops before any screen that names a choice;
 * - `siteAnswer`: what the site's own answer to the credential screen the replay submitted last
 *   says, as the host reads it, for a replay whose submitted screen came back (`SiteAnswer`): read
 *   right after a submit that sent the password while a recorded screen remains after it, and when
 *   the replay would end on that screen. The first read may come before the site answered, and a
 *   read with no answer is read again later, so a host never keeps an empty answer for the submit.
 *   None when absent, so that replay goes on, or ends there, as the screens decide. A replay of a
 *   site sign-in's states also reads it once at each step wait its code state stayed through with
 *   no code marker after its code went in, before it asks for another code, given the page's
 *   visible texts, normalized, that it did not show as the state showed (`page`), for `locked`:
 *   a modal dialog's first, and text under aria-hidden or inert last.
 * - `landingEnds`: for a replay of a site sign-in's states, whether the page as it is now says
 *   how the sign-in ended, on a page it would end on as an unknown state at the step wait, of text
 *   alone or of boxes no known state holds or grows into, not blank, once that page held still and
 *   the host's early challenge look found none there: true ends the step wait there, its last look
 *   and checks run at once. Asked once for each such page, never by a host with no challenge look
 *   or page state, where a known state sits in a pop-up, or after a look cleared a challenge. A
 *   read that fails answers false. Absent, or false, the page gets the whole step wait.
 */
/**
 * What a site's own answer to a submitted credential screen that came back says, as a host reads
 * it: `link`, that it emailed a sign-in link the owner opens, and the replay then asks the owner to
 * paste it, opens it in its own browser and goes on; `refused`, that it refused the login, as a
 * wrong password or a locked account, and the replay then ends right after the password's submit as
 * the returned screen does (`credential_screen_returned`), for the host's own verdict on it;
 * `locked`, given for a code that went in and didn't sign in, that the site says the account is
 * locked, and a replay of the states then ends at once (`account_locked`), with no code asked again.
 */
export type SiteAnswer = "link" | "refused" | "locked";

export interface HostedSignIn<
  E extends YieldableError,
  V extends string = string,
  L extends AutofillLogin = AutofillLogin,
> extends HostedValues<E, L> {
  readonly securityAnswers?: SecurityAnswerFills | undefined;
  readonly login?:
    | ((
        base: AutofillLogin,
        step: { readonly chosen: SignInMethodChoice | undefined; readonly seedAllowed: boolean },
      ) => L)
    | undefined;
  readonly method?:
    | ((methods: readonly SignInMethodOption[]) => Effect.Effect<SignInMethodOption | undefined, E>)
    | undefined;
  readonly settleRecoveryCodes?:
    | ((taken: readonly TakenRecoveryCode[], reached: boolean) => Effect.Effect<void>)
    | undefined;
  readonly identifierConflict?:
    | ((step: AutofillStep, values: readonly string[]) => Effect.Effect<boolean, E>)
    | undefined;
  readonly refuseShownAnswer?:
    | ((ran: readonly AutofillStep[]) => Effect.Effect<void, E>)
    | undefined;
  readonly resubmit?: ((session: ReplaySession<E, V, L>) => ClearThenResubmit<E, V>) | undefined;
  readonly allowedChoices?: readonly SignInChoice[] | undefined;
  readonly siteAnswer?: ((page?: readonly string[]) => Effect.Effect<SiteAnswer | undefined>) | undefined;
  readonly landingEnds?: Effect.Effect<boolean> | undefined;
}

export interface AutofillReplayInput<
  E extends YieldableError = YieldableError,
  V extends string = string,
  L extends AutofillLogin = AutofillLogin,
> {
  readonly latency?: EventSink | undefined;
  readonly recipe: SignInRecipe;
  /** Set for a tool with a workspace relation; absent, every screen keeps its recorded origin. */
  readonly workspace?: ReplayWorkspace<E> | undefined;
  readonly hooks: AutofillHooks<E, V>;
  /** Where the replay starts: the published login URL, else the site. */
  readonly entryUrl: string;
  /**
   * The login's values, or undefined while the run holds none: the replay is then the run's
   * value-free sign-in check. It checks a saved session and runs fieldless navigation as ever, and
   * stops unsent (`valuesNeeded`) at the first screen that would need a value, a method choice or
   * an approval, so the run reads its login only when it must.
   */
  readonly credentials: WebsiteCredentials | undefined;
  /**
   * The replay may hand the browser to a person on a recorded hand-off screen (`approval:
   * "handoff"`), with one `browser_handoff` question through `ask`: for the replay a host runs
   * after its check stopped there (`valuesNeeded`). Without it, a replay stops at that screen too.
   */
  readonly handOff?: boolean;
  /**
   * A session read just found the page signed out, and this value-free check is the sign-in that
   * follows it: its login entry never ends as one that can't tell (`entryCantTell`).
   */
  readonly readSignedOut?: boolean;
  readonly retryState?: AutofillRetryState;
  readonly ask: InputAsker;
  /** The fields the owner gave, kept with the attempt. */
  readonly answers?: { readonly given: { current: AnsweredLoginFields } };
  readonly broker: Pick<SecretBroker, "register" | "registeredSecretMatches">;
  /** The site's name for the host's questions. */
  readonly site: string;
  /** The host's own correlation for its reports, passed through unread. */
  readonly correlation: unknown;
  readonly emit: (details: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
  /**
   * The run's failures: a question that failed (unanswered ends the run, an outage falls back),
   * and a dependency that failed.
   */
  readonly failures: {
    /** `field` names the value that went unanswered, when the host knows it. */
    readonly unanswered: (cause: unknown, field?: string) => E;
    readonly unavailable: AutofillValueFailure<E>;
  };
  readonly timing?: AutofillReplayTiming;
  /**
   * The marker wait after the screens ends at a code screen the recipe never recorded
   * (`unrecordedCodeShown`), looking for one between its marker checks: for a caller that hands
   * over at such a screen. Every other replay looks so only once a recorded code screen never
   * showed, and otherwise waits.
   */
  readonly endAtUnrecordedCode?: boolean;
  /** Set once a submit may have sent the login, for a caller whose replay failed part way. */
  readonly sent: { current: boolean };
  /** What the host adds from what it keeps besides the login's record; see `HostedSignIn`. */
  readonly hosted?: HostedSignIn<E, V, L> | undefined;
  /**
   * Hears each recorded screen the replay acts on, once its checks passed and just before its
   * fill, press or approval question, so a host can read the page as that screen's state, as a
   * build's recorded sign-in does; a method screen's method question comes before it. A screen is
   * heard once each time the replay comes to it, and its fill may still refuse after. Not heard:
   * an approval that finds the page signed in, a hand-off screen, a screen whose choice the caller
   * did not allow, any screen of a value-free replay, and an emailed link's screen whose code box
   * took a code or ended the replay. When nobody gives that code, the link's screen is heard after
   * the code question, before the link's. It runs on the replay's error channel: its failure ends
   * the replay with that error, and its time counts in the screen's wait, so a host that only
   * records keeps it short and handles its own failures.
   */
  readonly onScreen?: ((recorded: SignInRecipeStep) => Effect.Effect<void, E>) | undefined;
}

/**
 * Asks the caller one host-written question and returns its answer. Each run of it is a request of
 * its own, under a new id, so a question asked again is never taken for the one before.
 */
export const askOne = <E extends YieldableError>(
  input: Pick<AutofillReplayInput<E>, "ask" | "failures">,
  question: Question,
) =>
  Effect.suspend(() => input.ask({ id: randomUUID(), source: "system", questions: [question] })).pipe(
    Effect.mapError(input.failures.unanswered),
    Effect.map((answers) => answers[question.id]),
  );

export const retryStillAdmitted = (
  previous: AutofillStep,
  admitted: AutofillInspection | undefined,
  retry: AutofillStep,
  inspected: AutofillInspection,
) => {
  const origin = URL.parse(admitted?.page ?? "")?.origin;
  if (admitted === undefined || origin === undefined || origin === "null" ||
      URL.parse(inspected.page)?.origin !== origin)
    return false;
  if (admitted.popupTargetId !== inspected.popupTargetId) return false;
  type Target = AutofillInspection["targets"]["fields"][number];
  const same = (before: Target | undefined, after: Target | undefined) =>
    before !== undefined && after !== undefined &&
    before.documentOrigin === after.documentOrigin &&
    (before.ownerUrl === null ? null : urlOrigin(before.ownerUrl)) ===
      (after.ownerUrl === null ? null : urlOrigin(after.ownerUrl)) &&
    JSON.stringify(before.ancestors ?? []) === JSON.stringify(after.ancestors ?? []);
  return retry.fields.every((field, at) =>
    same(
      admitted.targets.fields[previous.fields.findIndex(({ selector }) => selector === field.selector)],
      inspected.targets.fields[at],
    ),
  ) &&
    (inspected.targets.submit === null
      ? admitted.targets.submit === null
      : same(admitted.targets.submit ?? undefined, inspected.targets.submit));
};

export const fillReachedField = (report: AutofillStepReport, index: number) => {
  if (report.outcome !== "filled") return report.outcome === "uncertain";
  const field = report.fields[index];
  if (field !== undefined && "reached" in field) return field.reached === true;
  return field?.status !== "not_attempted" &&
    (field?.status === "filled" || field?.status === "changed" || report.typed === true);
};

/** Settles each reservation using that field's result, or conservatively if the fill lost its answer. */
export const settleFilled = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  step: AutofillStep,
  values: readonly string[],
  taken: readonly TakenRecoveryCode[],
  filling: boolean,
  report: AutofillStepReport | undefined,
) =>
  Effect.gen(function* () {
    const settle = input.hosted?.settleRecoveryCodes;
    if (settle === undefined) return;
    const used: TakenRecoveryCode[] = [];
    const unused: TakenRecoveryCode[] = [];
    for (const code of taken) {
      const reached = filling && (report === undefined || step.fields.some((field, index) =>
        field.slot === "recovery_code" && values[index] === code.code && fillReachedField(report, index),
      ));
      (reached ? used : unused).push(code);
    }
    if (used.length > 0) yield* settle(used, true);
    if (unused.length > 0) yield* settle(unused, false);
  });

/**
 * The method a choice screen picks: the host's (`hosted.method`), else the caller's answer to a
 * host-written choice of the methods the mint recorded, each mapped to its recorded click. With a
 * host's save offer for a method (`saveOffer.method`), that choice comes with it, and the host
 * hears the answer.
 */
export const pickMethod = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  methods: readonly SignInMethodOption[],
) =>
  Effect.gen(function* () {
    const hosted = yield* input.hosted?.method?.(methods) ?? Effect.succeed(undefined);
    if (hosted) return hosted;
    const options = methods.map((option, index) => ({
      id: `option_${index}`,
      label: methodLabels[option.method],
    }));
    const offered = input.hosted?.saveOffer?.method;
    const questions: Question[] = [
      {
        id: "method",
        type: "choice",
        prompt: `How should ${input.site} confirm it's you?`,
        options,
        signIn: { purpose: "choose_sign_in_method" },
      },
      ...(offered === undefined ? [] : [offered]),
    ];
    const answers = yield* input
      .ask({
        id: randomUUID(),
        source: "system",
        ...savedLoginFieldSaveOffer(questions),
        questions,
      })
      .pipe(Effect.mapError(input.failures.unanswered));
    const answer = answers["method"];
    const index = options.findIndex(
      (option) => answer?.type === "choice" && option.id === answer.value,
    );
    const picked = methods[index];
    if (picked !== undefined) {
      input.hosted?.saveOffer?.answered({ method: picked.method }, answers);
      return picked;
    }
    return yield* input.failures.unavailable("autofill.method", {
      context: { check: "answer_shape" },
    });
  });

/**
 * Why a fill did not complete its screen, or undefined when it did: the host clicked its submit,
 * it has none, or its page sent what the host filled itself (`page`, as a code widget does on its
 * last box).
 */
export const fillFailure = (stepReport: AutofillStepReport) => {
  if (stepReport.outcome !== "filled") return stepReport.reason;
  if (stepReport.fields.some((field) => field.status !== "filled")) return "fill_failed";
  return stepReport.submit === "clicked" ||
    stepReport.submit === "none" ||
    stepReport.submit === "page"
    ? undefined
    : `submit_${stepReport.submit}`;
};

export const stepDiagnostic = (step: AutofillStep, stepReport: AutofillStepReport) => ({
  stage: "step",
  outcome: stepReport.outcome,
  slots: step.fields.map((field) => field.slot).join(","),
  ...(stepReport.outcome === "filled"
    ? {
        statuses: stepReport.fields.map((field) => field.status).join(","),
        submit: stepReport.submit,
        ...(stepReport.clicked === undefined ? {} : { clicked: stepReport.clicked }),
      }
    : { reason: stepReport.reason }),
  ...refusalEvidence(stepReport),
});

/**
 * Each step's login: the login's record, the owner's ask and the replay's rejection history, with
 * the host's own fields (`hosted.login`).
 */
const stepLogin = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  base: AutofillLogin,
  step: { readonly chosen: SignInMethodChoice | undefined; readonly seedAllowed: boolean },
): L => input.hosted?.login?.(base, step) ?? (base as L);

/**
 * A step's values; a host's code comes from its own generator only for the app method or with no
 * choice, and only while `seedAllowed`.
 */
export const valuesFor = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  values: ReturnType<typeof makeAutofillValues<E, L>>,
  chosen: SignInMethodChoice | undefined,
  step: AutofillStep,
  codeAgain: CodeRetry | undefined,
  fresh: Pick<
    AutofillLogin,
    "rejectedCodes" | "codeRequests" | "rejectedValues" | "correctionRequests"
  >,
  /** The step's fields as the host inspected them: a security answer's question among them. */
  screen: readonly ShownAnswerField[],
  seedAllowed: boolean,
) =>
  input.credentials === undefined
    ? step.fields.length === 0
      ? Effect.succeed({ values: [], step, recoveryCodes: [] })
      : Effect.fail(
          input.failures.unavailable("autofill.values", { context: { check: "values_not_held" } }),
        )
    : values.valuesFor(
        step,
        stepLogin(
          input,
          {
            credentials: input.credentials,
            ask: input.ask,
            ...(input.hosted?.securityAnswers === undefined
              ? {}
              : { securityAnswers: input.hosted.securityAnswers }),
            ...fresh,
            ...(codeAgain === undefined ? {} : { codeAgain }),
          },
          { chosen, seedAllowed },
        ),
        screen,
      );

/** Whether the last step that took `slot` shows its field again: the site answered with it. */
export const shownAgain = <E>(
  hooks: Pick<AutofillHooks<E>, "inspect">,
  ran: readonly AutofillStep[],
  maySent: ReadonlySet<AutofillSecret>,
  slot: AutofillSecret,
) =>
  Effect.gen(function* () {
    const step = ran.findLast((candidate) => candidate.fields.some((field) => field.slot === slot));
    const field = step?.fields.find((candidate) => candidate.slot === slot);
    if (step === undefined || field === undefined || !maySent.has(slot)) return undefined;
    const inspected = yield* hooks.inspect({
      fields: [field],
      ...(step.popup === undefined ? {} : { popup: step.popup }),
    });
    return "outcome" in inspected ? undefined : step;
  });

/**
 * Whether a recorded screen's planned refill of `slot` holds now: the screen lists it (`planned`,
 * its recipe step's `refills`) and it went out once at most so far. A password's also needs the
 * screen to ask for no second factor, as a site that asks for it on each of two screens does, or
 * for one this replay has not sent, as a site that wants the password entered again with a
 * one-time code does; a code's needs the screen's code boxes, as the host found them
 * (`codeScreens.shown`), to be none of the code screen's that ran before (`codeScreens.earlier`,
 * `takesAnotherCode`). A screen asking for either again any other way is a rejection; the replay
 * ends the password screen just submitted coming back with no error marker as no verdict instead
 * (`screenReturned`).
 */
const plannedRefill = (
  step: AutofillStep,
  slot: AutofillSecret,
  planned: readonly AutofillSecret[],
  maySent: ReadonlySet<AutofillSecret>,
  refilled: ReadonlySet<AutofillSecret>,
  codeScreens: CodeScreens | undefined,
) =>
  planned.some((each) => each === slot) &&
  !refilled.has(slot) &&
  (slot === "code"
    ? codeScreens !== undefined && takesAnotherCode(codeScreens.shown, codeScreens.earlier)
    : step.fields.every((field) => !isSecondFactor(field.slot)) ||
      step.fields.some(
        (field) => isSecondFactor(field.slot) && isSecret(field.slot) && !maySent.has(field.slot),
      ));

/**
 * The screen a planned code refill would fill, as the host found it (`shown`, `namedFields`), and
 * the code screen that ran before it, as the sign-in recorded it (`earlier`).
 */
export interface CodeScreens {
  readonly shown: NamedFields;
  readonly earlier: NamedFields | undefined;
}

/**
 * Whether a step would fill a secret that may have gone out already beyond what a retry of a
 * refused code, or the recorded screen's planned refill, allows: a password or code once more
 * each, so either goes out at most twice; a date of birth, ZIP or recovery code never again.
 * A planned code refill needs `codeScreens`, and is refused without them.
 */
export const refillRefused = (
  step: AutofillStep,
  maySent: ReadonlySet<AutofillSecret>,
  refilled: ReadonlySet<AutofillSecret>,
  codeAgain: CodeRetry | undefined,
  corrected: ReadonlySet<AutofillSlot>,
  planned: readonly AutofillSecret[] = [],
  codeScreens?: CodeScreens,
) =>
  step.fields.some(
    (field) =>
      isSecret(field.slot) &&
      maySent.has(field.slot) &&
      !corrected.has(field.slot) &&
      !(
        codeAgain !== undefined &&
        (field.slot === "code" || (provesLogin(field.slot) && !refilled.has(field.slot)))
      ) &&
      !plannedRefill(step, field.slot, planned, maySent, refilled, codeScreens),
  );

/** Records each secret a step may have sent, and those it sent a second time. */
export const noteMaySent = (
  step: AutofillStep,
  sentBefore: ReadonlySet<AutofillSecret>,
  maySent: Set<AutofillSecret>,
  refilled: Set<AutofillSecret>,
) => {
  for (const field of step.fields) {
    if (!isSecret(field.slot)) continue;
    if (sentBefore.has(field.slot)) refilled.add(field.slot);
    maySent.add(field.slot);
  }
};

/** Value-free inspection shared by compound code and extra-field retry admission. */
export const emptyReplayFields = <E>(
  hooks: Pick<AutofillHooks<E>, "inspect">,
  fields: AutofillStep["fields"],
  popup?: AutofillStep["popup"],
) =>
  Effect.forEach(fields, (field) =>
    hooks
      .inspect({ fields: [field], ...(popup === undefined ? {} : { popup }) })
      .pipe(
        Effect.map((found) =>
          !("outcome" in found) && found.targets.fields[0]?.empty === true ? field : undefined,
        ),
      ),
  ).pipe(Effect.map((found) => found.filter((field) => field !== undefined)));

export const emptyRetryFields = <E>(
  input: { readonly hooks: Pick<AutofillHooks<E>, "inspect"> },
  shown: AutofillStep,
  codeRejected: boolean,
) =>
  Effect.gen(function* () {
    const fields: AutofillStep["fields"][number][] = [];
    for (const field of shown.fields) {
      if (field.slot === "code") fields.push(field);
      else if (provesLogin(field.slot)) {
        const empty = yield* emptyReplayFields(input.hooks, [field], shown.popup);
        if (empty.length > 0) {
          // Older recipes cannot tell which half of the combined screen the site rejected.
          if (field.slot === "password" && !codeRejected) return "ambiguous_combined_rejection";
          fields.push(field);
        }
      }
    }
    return fields;
  });
