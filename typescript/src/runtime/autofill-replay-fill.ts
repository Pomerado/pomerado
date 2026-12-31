import { Clock, Duration, Effect } from "effect";
import type { YieldableError } from "effect/Cause";
import { timeExecutionStage } from "./sign-in-telemetry.js";
import { logicalRejectedField, recordedRejections, rejectableSlot } from "./autofill-rejection.js";
import type {
  AutofillInspection,
  AutofillSlot,
  AutofillStep,
  AutofillStepReport,
} from "../destinations/autofill-step.js";
import { maySend } from "../destinations/autofill-refusal.js";
import {
  armStep,
  type AutofillSecret,
  isExtraSecret,
  isSecret,
  namedFields,
  recordStep,
  registeredSecretIn,
  screenSubmit,
  submitFilled,
} from "./autofill-state.js";
import { Unanswered } from "./login-field-asks.js";
import { InputRequestFailure } from "./input-request.js";
import { credentialUnavailable } from "./autofill-fresh-values.js";
import type { ReplaySession } from "./autofill-replay-session.js";
import { codeScreenOf } from "./autofill-unrecorded-code.js";
import { inspectReplayProgression } from "./autofill-replay-screens.js";
import {
  type AutofillRecipeStep,
  isSecondFactor,
  type RejectedMarker,
} from "../destinations/autofill-recipe.js";
import { type AutofillLogin, guessRefused, type TakenRecoveryCode } from "./autofill-values.js";
import {
  type CodeRetry,
  emptyReplayFields,
  refillRefused,
  noteMaySent,
  fillFailure,
  fillReachedField,
  retryStillAdmitted,
  settleFilled,
  stepDiagnostic,
  valuesFor,
} from "./autofill-replay-steps.js";
/** Exclude every previously submitted code from the next fresh-code request. */
const noteCodeValues = (
  rejectedCodes: Set<string>,
  step: AutofillStep,
  filled: readonly string[],
) => {
  for (const [index, field] of step.fields.entries())
    if (field.slot === "code" && filled[index] !== undefined) rejectedCodes.add(filled[index]);
};
/** Record actual host-filled values and consumed code submissions for later rejection evidence. */
const recordFilledValues = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  session: ReplaySession<E, V, L>,
  step: AutofillStep,
  filled: readonly string[],
  codeAgain: CodeRetry | undefined,
) => {
  const { retryState, input } = session;
  for (const [index, field] of step.fields.entries()) {
    const value = filled[index];
    // A private answer is never rejection evidence, so it is never kept past its fill.
    if (value !== undefined && rejectableSlot(field.slot))
      retryState.lastFilled[
        logicalRejectedField(field.slot, input.credentials?.primaryIdentifierKind)
      ] = value;
  }
  if (codeAgain !== undefined && step.fields.some((field) => field.slot === "code"))
    retryState.codeAttempts.current += 1;
};
/** The ask ended unanswered (`NoResponse`): its window ran out, or its owner cancelled it. */
const askUnanswered = (cause: unknown) =>
  cause instanceof InputRequestFailure && cause.code === "NoResponse";
/**
 * A code the step could not get after the site refused one ends as that refusal, unless the host
 * could not read a code it keeps for the login at all (`credentialUnavailable`), which is its own,
 * or the ask for a new code ended unanswered (`askUnanswered`), which ends unanswered as a first
 * code's ask does, so the host can pause on it rather than sign in again.
 */
const codeRejectedAgain = (codeAgain: CodeRetry | undefined, unanswered: Unanswered) =>
  codeAgain !== undefined &&
  unanswered.cause !== credentialUnavailable &&
  !askUnanswered(unanswered.cause);
/** Whether a step fills a code. */
const takesCode = (step: Pick<AutofillStep, "fields">) =>
  step.fields.some((field) => field.slot === "code");
/**
 * Admission preserves each replay's unchanged-secret cap and the sign-in's code correction cap.
 * Once a recorded screen's planned code refill went out (`codeRefilled`), a code screen that came
 * back takes no third code unless the site showed it refused the code (`explicitCodeRejection`).
 */
const retryRefusal = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  session: ReplaySession<E, V, L>,
  asked: AutofillStep,
  codeAgain: CodeRetry | undefined,
  explicitCodeRejection: boolean,
  corrected: ReadonlySet<AutofillSlot>,
  planned: readonly AutofillSecret[],
  inspection: AutofillInspection,
) => {
  const { retryState, sent, progress, state } = session;
  if (codeAgain !== undefined && takesCode(asked) && retryState.codeAttempts.current >= 2)
    return "code_rejected" as const;
  if (
    codeAgain !== undefined &&
    takesCode(asked) &&
    progress.codeRefilled &&
    !explicitCodeRejection
  )
    return "credential_already_filled" as const;
  if (
    refillRefused(
      asked,
      sent.maySent,
      progress.refilled,
      codeAgain,
      corrected,
      planned,
      {
        shown: namedFields(asked, inspection.screen.fields),
        earlier: state.steps.findLast(takesCode),
      },
    )
  )
    return codeAgain === "rejected" && explicitCodeRejection
      ? "code_rejected"
      : "credential_already_filled";
  return undefined;
};

/**
 * The password screen this replay last submitted, on the same page, asked for again as a later
 * recorded screen once its password went out with no planned second fill, came back: with no
 * recorded error marker showing, that is no verdict on the login (`credential_screen_returned`), as
 * at the last check. A screen that took a code is the code retry's, as there. The markers are read,
 * not recorded, so a marker that shows leaves the refusal as it was.
 */
const screenReturned = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  session: ReplaySession<E, V, L>,
  asked: AutofillStep,
  inspection: AutofillInspection,
) =>
  Effect.gen(function* () {
    const previous = session.progress.ran.at(-1);
    if (
      previous === undefined ||
      inspection.page !== session.state.steps.at(-1)?.page ||
      !session.sent.maySent.has("password") ||
      !asked.fields.some((field) => field.slot === "password") ||
      takesCode(previous) ||
      !asked.fields.every((field) => previous.fields.some((ran) => ran.selector === field.selector))
    )
      return false;
    const shown = yield* recordedRejections(
      session.hooks,
      session.resolvedSteps(),
      session.input.correlation,
    );
    return shown !== "unavailable" && shown.length === 0;
  });

/**
 * A code screen whose fill found it closed in place once every field was typed (`closedInPlace`),
 * as one that sends itself on its last digit and takes its submit away does, sent its code only
 * when the sign-in's own check says so, or the recipe's next recorded screen (`next`) shows in its
 * place, judged from the code screen's page (`page`) as a screen's wait judges a later screen
 * (`inspectReplayProgression`): the replay reads the page for the recipe's marker (`checkHere`)
 * and that screen until either shows, for up to a screen's wait (`stepWaitMs`), as its marker wait
 * after the screens does. Once one shows, the step counts as sent by the page (`submit: "page"`),
 * as one whose page loaded a new document does, and the replay goes on as after such a step.
 * Otherwise, as when the site shows a refused code on the same screen, the fill's refusal stands,
 * as it did before the host looked.
 */
const closedInPlace = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  session: ReplaySession<E, V, L>,
  asked: AutofillStep,
  page: string,
  stepReport: AutofillStepReport,
  next: AutofillRecipeStep | undefined,
) =>
  Effect.gen(function* () {
    if (
      stepReport.outcome !== "filled" ||
      stepReport.closedInPlace !== true ||
      stepReport.submit !== "refused" ||
      stepReport.clicked === true ||
      stepReport.fields.some((field) => field.status !== "filled")
    )
      return stepReport;
    const until = (yield* Clock.currentTimeMillis) + session.timing.stepWaitMs;
    const look = Effect.gen(function* () {
      if ((yield* session.checkHere).signedIn) return "signed_in" as const;
      const progressed = yield* inspectReplayProgression(
        session.hooks,
        { page },
        asked,
        [],
        next === undefined ? [] : [next],
        (request) => session.values.resolve(request, session.input.credentials),
        { matches: session.matchesRecorded },
        [],
        asked,
      );
      return progressed === undefined ? undefined : ("next_screen" as const);
    });
    let shown = yield* look;
    while (shown === undefined && (yield* Clock.currentTimeMillis) < until) {
      yield* Effect.sleep(Duration.millis(session.timing.pollMs));
      shown = yield* look;
    }
    yield* session.input.emit({
      stage: "closed_in_place",
      signedIn: shown === "signed_in",
      nextScreen: shown === "next_screen",
    });
    if (shown === undefined) return stepReport;
    const { closedInPlace: _closed, failureDetail: _refused, ...sent } = stepReport;
    return { ...sent, submit: "page" } satisfies AutofillStepReport;
  });

/**
 * A step's values in field order, the step with the kind each field is sent as, and the recovery
 * codes they took.
 */
export interface StepValues {
  readonly values: readonly string[];
  readonly step: AutofillStep;
  readonly recoveryCodes: readonly TakenRecoveryCode[];
}

/**
 * A screen's values (`StepValues`), or why it ends with nothing typed. Resolving sends nothing and
 * spends no recovery code: a code it took is spent or given back once its fill settles
 * (`settleFilled`).
 */
export const replayValues = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  session: ReplaySession<E, V, L>,
  asked: AutofillStep,
  inspection: AutofillInspection,
  codeAgain: CodeRetry | undefined = session.retryState.rejectedValues.code?.size
    ? "rejected"
    : undefined,
  corrected: ReadonlySet<AutofillSlot> = new Set(),
) =>
  Effect.gen(function* () {
    const { input, retryState, progress, values, rejectedCodes, codeRequests } = session;
    // A code box on a recorded emailed link's screen (`linkCodeScreen`).
    const onLinkScreen =
      progress.linkCodeScreen !== undefined && codeScreenOf(inspection) === progress.linkCodeScreen;
    const resolved = yield* valuesFor(
      input,
      values,
      progress.chosen,
      asked,
      codeAgain,
      {
        rejectedCodes,
        codeRequests,
        rejectedValues: retryState.rejectedValues,
        correctionRequests: retryState.correctionRequests,
      },
      inspection.screen.fields,
      // A code screen the recipe never recorded that refused a code may want one the site sent
      // rather than the host's generator's, so its retries never spend a try on that.
      !onLinkScreen && (codeAgain === undefined || progress.unrecordedCodeScreen === undefined),
    );
    if (resolved instanceof Unanswered)
      if (corrected.size > 0) return "extra_rejected" as const;
      // Nothing was typed, so the link's own question still stands.
      else if (onLinkScreen && codeAgain === undefined) return "link_code_unanswered" as const;
      else
        return codeRejectedAgain(codeAgain, resolved)
          ? ("code_rejected" as const)
          : yield* input.failures.unanswered(resolved.cause, resolved.field);
    return resolved satisfies StepValues;
  });

/**
 * One observed screen: admitted by the host, filled and submitted. Why it did not complete, or
 * undefined. `planned` is the recorded screen's `refills`, and `next` the recorded screen after it.
 * A code screen that closed in place counts as sent only once the marker or `next` shows
 * (`closedInPlace`). Its values are `replayValues`', or `given`, run once the screen is admitted,
 * for a caller that resolved them before it typed anything.
 */
export const runReplayStep = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  session: ReplaySession<E, V, L>,
  asked: AutofillStep,
  inspection: AutofillInspection,
  codeAgain?: CodeRetry,
  explicitCodeRejection = false,
  corrected: ReadonlySet<AutofillSlot> = new Set(),
  planned: readonly AutofillSecret[] = [],
  next?: AutofillRecipeStep,
  given?: Effect.Effect<StepValues>,
) =>
  Effect.gen(function* () {
    const { input, hooks, retryState, sent, progress, rejectedCodes, state } = session;
    codeAgain ??= retryState.rejectedValues.code?.size ? "rejected" : undefined;
    // The replay went on: a screen before that no click sent sent itself, before the bound counts.
    settleCarried(session);
    const refused = retryRefusal(
      session,
      asked,
      codeAgain,
      explicitCodeRejection,
      corrected,
      planned,
      inspection,
    );
    if (
      refused === "credential_already_filled" &&
      codeAgain === undefined &&
      (yield* screenReturned(session, asked, inspection))
    )
      return "credential_screen_returned" as const;
    if (refused !== undefined) return refused;
    // A recorded password refill with no second factor goes out only while the site shows no
    // error: a screen that asks for the password alone again may be one that refused it.
    if (
      planned.includes("password") &&
      sent.maySent.has("password") &&
      !asked.fields.some((field) => isSecondFactor(field.slot))
    ) {
      const shown = yield* session.observeRejections;
      if (shown === "unavailable") return "credential_already_filled" as const;
      const marked = shown.find((slot) => slot !== "code");
      if (marked !== undefined)
        return marked === "password"
          ? ("password_rejected" as const)
          : ("username_rejected" as const);
    }
    // Admitted past a code that may have gone out with no refusal: the screen's planned code
    // refill, which is spent now, however the screen sends (a code box that sends itself reports
    // no send).
    if (codeAgain === undefined && takesCode(asked) && sent.maySent.has("code")) {
      progress.refilled.add("code");
      progress.codeRefilled = true;
    }
    const result = yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const resolved = given === undefined
        ? yield* restore(replayValues(session, asked, inspection, codeAgain, corrected))
        : yield* restore(given);
      if (typeof resolved === "string") return resolved;
      const { values: filled, step, recoveryCodes } = resolved;
      let filling = false;
      let report: AutofillStepReport | undefined;
      return yield* restore(Effect.gen(function* () {
        noteCodeValues(rejectedCodes, step, filled);
        if (yield* input.hosted?.identifierConflict?.(step, filled) ?? Effect.succeed(false))
          return "identifier_conflict" as const;
        yield* armStep(
          state,
          step,
          inspection,
          filled,
          registeredSecretIn(input.broker, { component: "worker", correlation: input.correlation }),
        );
        session.firstCause.submitted();
        const sentBefore = new Set(sent.maySent);
        filling = true;
        const locked = { ...inspection, lockOrigins: true as const };
        report = yield* hooks.fill({
          step, values: filled, inspection: locked, typedBoxes: progress.typedBoxes,
        });
        return { resolved, sentBefore, report };
      })).pipe(
        Effect.ensuring(Effect.suspend(() => timeExecutionStage(
          input.latency,
          "autofill_settle",
          settleFilled(input, step, filled, recoveryCodes, filling, report),
        ))),
      );
    }));
    if (typeof result === "string") return result;
    const { resolved, sentBefore, report } = result;
    const { values: filled, step } = resolved;
    const stepReport = yield* closedInPlace(
      session,
      step,
      inspection.page,
      report,
      next,
    );
    recordStep(state, step, stepReport);
    for (const [index, field] of step.fields.entries())
      if (isExtraSecret(field.slot) && fillReachedField(stepReport, index)) sent.maySent.add(field.slot);
    // A click, or a lost answer, sent every filled value, a fieldless submit's carried ones too.
    if (maySend(stepReport)) {
      submitFilled(state);
      if (step.fields.length > 0) {
        recordFilledValues(session, step, filled, codeAgain);
        progress.anythingSent = true;
        input.sent.current = true;
        noteMaySent(step, sentBefore, sent.maySent, progress.refilled);
      }
    } else {
      // An extra is never held as filled (`armStep`): one typed with no send, as a replay of states
      // types before it presses, keeps its value now as the evidence a refusal of that press names.
      for (const [index, field] of step.fields.entries())
        if (isExtraSecret(field.slot) && filled[index] !== undefined)
          retryState.lastFilled[field.slot] = filled[index];
    }
    yield* input.emit({
      ...stepDiagnostic(step, stepReport),
      ...(inspection.sameDestinationMatches === undefined
        ? {}
        : { sameDestinationMatches: inspection.sameDestinationMatches }),
    });
    progress.ran.push(step);
    progress.admissions.set(step, inspection);
    progress.ranMaySend = maySend(stepReport);
    if (step.submitKey !== undefined && maySend(stepReport)) progress.entered = true;
    // A step run after a screen's wait ended in place, such as a code retried, leaves that page.
    progress.landedInPlace = false;
    return fillFailure(stepReport);
  });

/**
 * The replay went on from a screen whose values no click sent, such as a code box that submits on
 * its last digit or boxes typed one at a time before their press: they went out, so they count as
 * submitted, its secrets as maybe sent, one that may have gone out before as sent a second time
 * (`noteMaySent`), so a password typed alone before its press goes out at most twice too, and each
 * as the value a refusal names (`recordRejected`), as a step that types and sends keeps its own.
 */
export const settleCarried = (
  session: Pick<ReplaySession, "state" | "sent" | "retryState" | "progress"> & {
    readonly input: Pick<ReplaySession["input"], "credentials">;
  },
) => {
  const { state, retryState, input } = session;
  for (const [slot, value] of state.filled)
    if (rejectableSlot(slot))
      retryState.lastFilled[logicalRejectedField(slot, input.credentials?.primaryIdentifierKind)] =
        value;
  for (const slot of submitFilled(state)) {
    if (!isSecret(slot)) continue;
    if (session.sent.maySent.has(slot)) session.progress.refilled.add(slot);
    session.sent.maySent.add(slot);
  }
};

/** Corrects only visibly rejected secondary fields on their existing screen. */
export const correctReplayExtras = <
  E extends YieldableError,
  V extends string,
  L extends AutofillLogin,
>(
  session: ReplaySession<E, V, L>,
  runStep: (
    asked: AutofillStep,
    inspection: AutofillInspection,
    codeAgain?: CodeRetry,
    explicitCodeRejection?: boolean,
    corrected?: ReadonlySet<AutofillSlot>,
  ) => ReturnType<typeof runReplayStep<E, V, L>>,
  observed: readonly RejectedMarker["slot"][],
) =>
  Effect.gen(function* () {
    const { input, progress, retryState, hooks } = session;
    // A primary/password correction rebuilds the replay; preserve the other observations first.
    if (
      observed.some(
        (slot) =>
          slot === "password" ||
          logicalRejectedField(slot, input.credentials?.primaryIdentifierKind) === "username",
      )
    )
      return undefined;
    const extras = new Set<AutofillSlot>(observed.filter((slot) => slot !== "code"));
    if (extras.size === 0) return undefined;
    const previous = [...progress.ran]
      .reverse()
      .find((step) => step.fields.some((field) => extras.has(field.slot)));
    if (previous === undefined) return "extra_rejected" as const;
    const fields = previous.fields.filter((field) => extras.has(field.slot));
    if (
      fields.length !== extras.size ||
      fields.some((field) => !retryState.rejectedValues[field.slot]?.size)
    )
      return "extra_rejected" as const;
    // A compound recovery screen may clear its one-use code when another field is rejected.
    // Its existing ledger chooses a fresh code; never refill the already-used code. A field whose
    // only refusal is a guessed username asks as before, as no correction (`guessRefused`).
    const given = input.answers?.given.current ?? {};
    const corrected = new Set(
      [...extras].filter(
        (slot) => !guessRefused(slot, retryState.rejectedValues[slot], input.credentials, given),
      ),
    );
    const emptyRecovery = yield* emptyReplayFields(
      hooks,
      previous.fields.filter(
        (field) => field.slot === "recovery_code" && !corrected.has(field.slot),
      ),
      previous.popup,
    );
    for (const field of emptyRecovery) {
      fields.push(field);
      corrected.add(field.slot);
    }
    const retryStep: AutofillStep = {
      fields,
      ...screenSubmit(previous),
    };
    const inspected = yield* hooks.inspect(retryStep);
    if ("outcome" in inspected) return "extra_rejected" as const;
    if (!retryStillAdmitted(previous, progress.admissions.get(previous), retryStep, inspected))
      return "screen_origin_changed" as const;
    return (yield* runStep(retryStep, inspected, undefined, false, corrected)) ?? "extra_retried";
  });
