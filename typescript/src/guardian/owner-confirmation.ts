import { createHash } from "node:crypto";
import { Effect, Option, Schema } from "effect";
import type { PendingExecution, ReviewTurn } from "./review.js";
import type { ConfirmedStepQuestion } from "./question.js";
import { completeSource } from "./source.js";

/**
 * The owner's yes to a confirm question, bound to the step an execution review held for it. The
 * host states it to the next review of that same step as `trusted_authority.ownerConfirmedStep`.
 */
export interface OwnerConfirmedStep {
  /** The confirm question the owner answered yes. */
  readonly questionId: string;
  /** The execution review that held the step for the owner's confirmation. */
  readonly reviewId: string;
}

/** A held step a confirm question names, as its question review sees it. */
export interface HeldStepQuestion extends ConfirmedStepQuestion {
  /** The holding review's rationale: why it asked for the owner's confirmation. */
  readonly rationale: string;
  readonly writeProof?: true;
}

export const WriteProofHold = Schema.Struct({
  reviewId: Schema.String,
  rationale: Schema.String,
  step: Schema.optionalWith(Schema.String, { exact: true }),
  questions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      prompt: Schema.NullOr(Schema.String),
    }),
  ),
  approvedAfter: Schema.optionalWith(Schema.Array(Schema.String), { exact: true }),
});
export type WriteProofHold = typeof WriteProofHold.Type;

/**
 * What one step is, for telling whether the owner confirmed it: its entrypoint, purpose and
 * target, its screened input, the page the host last observed it on (origin and path), and the
 * screened text of each file it loads (the entrypoint and the host's import closure). Undefined when a file cannot be read whole, so a step whose code cannot
 * be compared never matches a confirmation.
 */
export const stepIdentity = (
  pending: PendingExecution,
  readSource: ReviewTurn["readSource"],
  writeProof = false,
): Effect.Effect<string | undefined> => {
  const page = pending.mintContext?.currentPage;
  const paths = [
    ...new Set([pending.entrypoint, ...(pending.mintContext?.executedSources ?? [])]),
  ].sort();
  return Effect.forEach(paths, (path) => completeSource(readSource, path), {
    concurrency: 4,
  }).pipe(
    Effect.map((texts) =>
      texts.some((text) => text === undefined)
        ? undefined
        : createHash("sha256")
            .update(
              JSON.stringify({
                entrypoint: pending.entrypoint,
                purpose: pending.mintContext?.currentExecution?.purpose ?? null,
                target: pending.mintContext?.currentExecution?.target ?? null,
                input: pending.screenedInput,
                page: page === undefined ? null : [page.origin, page.path],
                files: paths.map((path, index) => [path, texts[index]]),
                ...(writeProof
                  ? {
                      account: pending.accountScope,
                      allowedOrigins: pending.allowedOrigins,
                      example: pending.mintContext?.currentExecution?.example,
                      intent: pending.requestedIntent ?? pending.screenedIntent,
                      taskRevision: pending.taskUpdates?.at(-1)?.revision,
                      writePath: pending.writePath,
                    }
                  : {}),
              }),
              "utf8",
            )
            .digest("hex"),
    ),
    // error-reporting-allow: typed-recovery unreadable code matches no confirmation
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
};

/**
 * One job's owner confirmations, as Guardian keeps them between reviews. An execution review
 * that holds a step for the owner's confirmation records the step (`hold`); a question review that
 * allows a confirm question naming that review records the question (`asked`); and an execution
 * review of a step finds the confirmation the owner gave for exactly that step (`confirmedFor`).
 * Only the owner's yes, through the host's own answers to an allowed question, binds: never text a
 * page, a step result or the agent wrote.
 */
export const makeOwnerConfirmations = (initialProofHold?: WriteProofHold) => {
  /** Each held step's identity and the holding review's rationale, by that review's id. */
  const held = new Map<string, { readonly step: string; readonly rationale: string }>();
  let writeProof = initialProofHold;
  /**
   * Each allowed confirm question's prompt and the review whose step it confirms, by its id. An id
   * asked again for another review or prompt, or first asked after an answer under that id, is
   * spent: no answer under it binds, so an earlier yes never confirms a step it did not answer.
   */
  const questions = new Map<
    string,
    { readonly prompt: string; readonly reviewId: string } | "spent"
  >();
  return {
    hold: (reviewId: string, step: string, rationale: string) => {
      held.set(reviewId, { step, rationale });
    },
    holdWriteProof: (reviewId: string, step: string | undefined, rationale: string) => {
      writeProof = { reviewId, rationale, ...(step === undefined ? {} : { step }), questions: [] };
    },
    writeProofHold: () => writeProof,
    approveWriteProof: (pending: PendingExecution) => {
      if (writeProof !== undefined)
        writeProof = {
          ...writeProof,
          approvedAfter: (pending.mintContext?.writes ?? []).map(({ executionId }) => executionId),
        };
    },
    settleWriteProof: (pending: PendingExecution) => {
      const earlier = writeProof?.approvedAfter;
      const context = pending.mintContext;
      if (earlier === undefined || context === undefined) return;
      if (
        context.writes?.some(
          ({ executionId, purpose, outcome, sent }) =>
            purpose === "act" &&
            !earlier.includes(executionId) &&
            (outcome === "done" ||
              (sent?.length ?? 0) > 0 ||
              (outcome !== "not_done" &&
                context.executions.some(
                  (execution) =>
                    execution.executionId === executionId && execution.effect === "verified",
                ))),
        )
      )
        writeProof = undefined;
    },
    confirmedWriteProof: (
      pending: PendingExecution,
      step: string | undefined,
    ): OwnerConfirmedStep | undefined => {
      if (writeProof === undefined || step === undefined || step !== writeProof.step)
        return undefined;
      for (const { id, question, answer } of pending.answeredQuestions ?? []) {
        if (
          id !== undefined &&
          writeProof.questions.some((asked) => asked.id === id && asked.prompt === question) &&
          typeof answer === "object" &&
          !Array.isArray(answer) &&
          "confirmed" in answer &&
          answer.confirmed === true
        )
          return { questionId: id, reviewId: writeProof.reviewId };
      }
      return undefined;
    },
    /** The marked confirm questions of a proposed request that name a step a review held. */
    heldStepQuestions: (
      candidate: NonNullable<PendingExecution["questionCandidate"]>,
    ): readonly HeldStepQuestion[] =>
      (candidate.confirms ?? []).flatMap(({ questionId, reviewId }) => {
        const question = candidate.questions.find((asked) => asked.id === questionId);
        if (question?.type !== "confirm") return [];
        if (writeProof?.reviewId === reviewId)
          return [{ questionId, reviewId, rationale: writeProof.rationale, writeProof: true }];
        const step = held.get(reviewId);
        return step === undefined ? [] : [{ questionId, reviewId, rationale: step.rationale }];
      }),
    /**
     * Records the confirm questions a question review allowed, each bound to one review for good.
     * `answered` is the host's answers when the question was reviewed.
     */
    asked: (
      candidate: NonNullable<PendingExecution["questionCandidate"]>,
      bound: readonly HeldStepQuestion[],
      answered: PendingExecution["answeredQuestions"] = [],
    ) => {
      for (const { questionId, reviewId } of bound) {
        const question = candidate.questions.find((asked) => asked.id === questionId);
        if (question === undefined) continue;
        if (writeProof?.reviewId === reviewId) {
          const earlier = writeProof.questions.find(({ id }) => id === questionId);
          const spent =
            questions.has(questionId) ||
            (earlier === undefined
              ? answered.some(({ id }) => id === questionId)
              : earlier.prompt !== question.prompt);
          writeProof = {
            ...writeProof,
            questions: [
              ...writeProof.questions.filter(({ id }) => id !== questionId),
              { id: questionId, prompt: spent ? null : question.prompt },
            ],
          };
          continue;
        }
        const earlier = questions.get(questionId);
        if (earlier === undefined)
          questions.set(
            questionId,
            answered.some(({ id }) => id === questionId)
              ? "spent"
              : { prompt: question.prompt, reviewId },
          );
        else if (
          earlier === "spent" ||
          earlier.reviewId !== reviewId ||
          earlier.prompt !== question.prompt
        )
          questions.set(questionId, "spent");
      }
    },
    /** Whether any allowed confirm question could bind, so a review without one reads nothing. */
    pending: (pending: PendingExecution) =>
      (pending.answeredQuestions ?? []).some(({ id }) => {
        const asked = id === undefined ? undefined : questions.get(id);
        return asked !== undefined && asked !== "spent";
      }),
    /**
     * The owner's yes that confirms the step whose identity is `step`: an answer, by the host, to
     * an allowed confirm question with the same id and prompt, that confirms, for the step its
     * review held, when that step is this one.
     */
    confirmedFor: (pending: PendingExecution, step: string): OwnerConfirmedStep | undefined => {
      for (const { id, question, answer } of pending.answeredQuestions ?? []) {
        const asked = id === undefined ? undefined : questions.get(id);
        if (
          id === undefined ||
          asked === undefined ||
          asked === "spent" ||
          asked.prompt !== question ||
          typeof answer !== "object" ||
          Array.isArray(answer) ||
          !("confirmed" in answer) ||
          answer.confirmed !== true ||
          held.get(asked.reviewId)?.step !== step
        )
          continue;
        return { questionId: id, reviewId: asked.reviewId };
      }
      return undefined;
    },
  };
};
