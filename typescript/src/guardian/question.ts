import { Effect, Schema } from "effect";
import type { DecisionLedger, PublicationDecision } from "../mint/contracts.js";
import {
  type InputOption,
  type InputRequest,
  isOptional,
  isProtectedQuestion,
  publicOptionLabel,
  type Question,
  type SecretKind,
  type ValidAnswers,
} from "../runtime/input-request.js";

/**
 * The rule that decided a question review, as Guardian names it: finite codes only, never the
 * question's words, so a host may record it beside the outcome.
 * - `allow_business`: `ambiguous_request`, `owner_information`, `changes_output`,
 *   `unavailable_value`, `navigation_help`, `sign_in`, `owner_confirmation`, `finding_choice`,
 *   `read_or_write` or `blocked_report`.
 * - `reword` with a question still needed in other words: `unclear` or `misdescribed`.
 * - `reword` with no question needed (`questionNotNeededLabels`): `readable`, `repeat`,
 *   `optional_field`, `already_authorized`, `host_internal` or `unsafe`.
 * - `authentication`: `login`.
 * - `other` when none fits, or for a code this list does not hold.
 */
export const questionReviewLabels = [
  "ambiguous_request",
  "owner_information",
  "changes_output",
  "unavailable_value",
  "navigation_help",
  "sign_in",
  "owner_confirmation",
  "finding_choice",
  "read_or_write",
  "blocked_report",
  "unclear",
  "misdescribed",
  "readable",
  "repeat",
  "optional_field",
  "already_authorized",
  "host_internal",
  "unsafe",
  "login",
  "other",
] as const;
export type QuestionReviewLabel = (typeof questionReviewLabels)[number];

/**
 * The reword labels that say no question is needed: the minter goes on without asking. On a request
 * of more than one question, the rationale says which to keep.
 */
export const questionNotNeededLabels: readonly QuestionReviewLabel[] = [
  "readable",
  "repeat",
  "optional_field",
  "already_authorized",
  "host_internal",
  "unsafe",
];

/**
 * The allow labels of a question that asks no one's consent to act: it only decides how the tool
 * works or what it reads. Any other label, or none, may ask for consent.
 */
export const noConsentQuestionLabels: readonly QuestionReviewLabel[] = [
  "ambiguous_request",
  "changes_output",
  "navigation_help",
  "finding_choice",
];

const isQuestionReviewLabel = (value: string): value is QuestionReviewLabel =>
  (questionReviewLabels as readonly string[]).includes(value);

/** A label as Guardian wrote it; a code the list does not hold decodes as `other`. */
const QuestionReviewLabelFromString = Schema.transform(
  Schema.String,
  Schema.Literal(...questionReviewLabels),
  {
    strict: true,
    decode: (value) => (isQuestionReviewLabel(value) ? value : "other"),
    encode: (value) => value,
  },
);

/**
 * The answer a script's question reworded as a repeat gets from the owner's earlier answer: a
 * choice's option by the label the review saw, or a confirm's yes or no.
 */
export const RepeatAnswer = Schema.Struct({
  question: Schema.String,
  option: Schema.NullOr(Schema.String),
  confirmed: Schema.NullOr(Schema.Boolean),
});
export type RepeatAnswer = typeof RepeatAnswer.Type;

export const QuestionDecision = Schema.Struct({
  outcome: Schema.Literal("allow_business", "authentication", "reword"),
  rationale: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(1000)),
  /** The rule that decided it; absent from an older reviewer. */
  label: Schema.optional(QuestionReviewLabelFromString),
  /**
   * On a script's question reworded as a repeat, the answer the owner's earlier answer gives each
   * of its questions, and the ids of those answered questions (`repeatedScriptAnswers`).
   */
  answers: Schema.optional(Schema.Array(RepeatAnswer).pipe(Schema.maxItems(8))),
  answeredBy: Schema.optional(Schema.Array(Schema.String).pipe(Schema.maxItems(16))),
});
export type QuestionDecision = typeof QuestionDecision.Type;

/**
 * The publication finding a question is about (`AgentRequest.finding`), as the host recorded it
 * from Guardian's latest denial: its id, category, file as the minter's workspace names it, and
 * explanation, screened like the minter's copy.
 */
export interface QuestionFinding {
  readonly id: string;
  readonly category: string;
  readonly file: string;
  readonly explanation: string;
}

/**
 * One change the host refused until the caller confirms it, as the minter proposed it in
 * `mint_update`: a site, login or effect change by its new origin or value, a maintenance example
 * input by the names of the fields it sets, never their values, and a change to a published tool's
 * contract by its setting alone.
 */
export type HostConfirmationChange =
  | { readonly setting: "site"; readonly origin: string }
  | {
      readonly setting: "login";
      readonly change: "sign_in" | "different_login" | "signed_out";
    }
  | { readonly setting: "effect"; readonly effect: "write" }
  | { readonly setting: "input"; readonly fields: readonly string[] }
  | { readonly setting: "contract" };

/**
 * The host's record that it refused a `mint_update` changing the site, the login or the effect, or
 * in maintenance an example input or the published contract (`confirmation_required`), until the
 * caller confirms it. The host takes no address, value or wording in the request as that
 * confirmation.
 */
export interface HostConfirmation {
  readonly changes: readonly HostConfirmationChange[];
}

/** One offered option as the caller sees it: the full label, and the masked one the API shows. */
interface ReviewedOption {
  readonly label: string;
  readonly accountSpecific?: true;
  readonly maskedLabel?: string;
  /** The asker recommends this option, which the caller sees. */
  readonly recommended?: true;
}

/**
 * What Guardian sees of one proposed question: every string the caller will see, screened like
 * the rest (prompt, option labels including account-specific ones and their masked labels, and a
 * confirm dialog's follow-up), and a multiple choice's selection bounds. Never an answer, a
 * credential value, a provider field id, or a host-held login's username or site.
 */
interface ReviewedQuestion {
  readonly id: string;
  readonly type: Question["type"];
  readonly prompt: string;
  readonly optional?: true;
  readonly options?: readonly ReviewedOption[];
  /** A multiple choice's fewest picks; 0 lets the user pick none. */
  readonly minSelections?: number;
  /** A multiple choice's most picks. */
  readonly maxSelections?: number;
  readonly followUp?: { readonly prompt: string; readonly defaultText?: string };
  readonly secretKind?: SecretKind;
  /** What a text question's answer is, when its asker says (`TextQuestion`). */
  readonly textKind?: "tax_id";
  readonly fields?: "username_password" | "password";
  /** A text question's recommended answer, which the caller sees. */
  readonly recommended?: string;
  /** A browser hand-off's operation inputs the host may show beside the browser, by name. */
  readonly show_inputs?: readonly string[];
}

export const SkippedQuestion = Schema.Struct({ id: Schema.String, question: Schema.String });
export type SkippedQuestion = typeof SkippedQuestion.Type;

/** One proposed input request, reviewed as a whole. Its questions are shown together. */
export interface PendingQuestion {
  readonly questions: readonly ReviewedQuestion[];
  readonly notice?: string;
  /** Host fact only. No credential values or authentication result are exposed. */
  readonly credentialsAvailable: boolean;
  readonly skippedQuestions?: readonly SkippedQuestion[];
  /**
   * Host fact: not a question but the agent's report that the task is impossible as asked, which
   * the caller reads as the build's outcome (`report_blocked`); its one prompt is the report.
   */
  readonly blockedOutcome?: true;
  /**
   * Host evidence: the build's latest publication refusals, as the host recorded them, so a
   * report or question about one is judged against the refusal itself.
   */
  readonly publicationDecisions?: readonly PublicationDecision[];
  /**
   * Host evidence for a blocked report: the build's Guardian denials and failing live test cases,
   * as the harness recorded them, so the report is judged against them and not against what the
   * review's conversation still holds.
   */
  readonly decisionLedger?: DecisionLedger;
  /**
   * Host fact: the operation's script asks this through `ask` while it runs, not the minting
   * agent through `request_input`.
   */
  readonly scriptAsk?: true;
  /**
   * Host fact: the build's effect, once decided, so the review knows a write build does the task
   * once, for real, before it publishes. Its allowedEffects authorizes nothing.
   */
  readonly buildEffect?: "read" | "write";
  /**
   * Host fact: the agent's confirm questions that ask the owner to confirm a step an execution
   * review held for that confirmation (`refusalGround` `owner_confirmation`), each with the id of
   * that review. Guardian binds the owner's yes to exactly that step.
   */
  readonly confirms?: readonly ConfirmedStepQuestion[];
  /**
   * Host evidence: the finding of the build's latest publication denial the question is about,
   * so the review can allow a question asking the owner to choose between the fixes it permits.
   */
  readonly finding?: QuestionFinding;
  /**
   * Host fact: the change the host refused until the caller confirms it (`HostConfirmation`), so
   * the review can tell a question the host needs from one trusted intent settles.
   */
  readonly hostConfirmation?: HostConfirmation;
  /** Host fact: the host sent this build's blocked report back to ask its owner. */
  readonly hostRequested?: true;
}

/** A confirm question that asks the owner to confirm the step execution review `reviewId` held. */
export interface ConfirmedStepQuestion {
  readonly questionId: string;
  readonly reviewId: string;
}

const reviewedOption = <E>(
  option: InputOption,
  screen: (text: string) => Effect.Effect<string, E>,
  recommended: boolean,
): Effect.Effect<ReviewedOption, E> =>
  Effect.gen(function* () {
    const label = yield* screen(option.label);
    const mark = recommended ? { recommended: true as const } : {};
    if (option.accountSpecific !== true) return { label, ...mark };
    const masked = option.maskedLabel === undefined ? undefined : yield* screen(option.maskedLabel);
    return {
      label,
      accountSpecific: true,
      ...(masked === undefined ? {} : { maskedLabel: masked }),
      ...mark,
    };
  });

/**
 * Projects a request for review, screening every caller-visible string through `screen`, so
 * Guardian reviews exactly what the caller will see. Only a host-raised login's username and site
 * stay out; the agent never writes them.
 */
export const questionForReview = <E>(
  request: Pick<InputRequest, "notice" | "questions">,
  facts: {
    readonly credentialsAvailable: boolean;
    readonly skippedQuestions?: readonly SkippedQuestion[];
    readonly blockedOutcome?: true;
    readonly publicationDecisions?: readonly PublicationDecision[];
    readonly decisionLedger?: DecisionLedger;
    readonly scriptAsk?: true;
    readonly buildEffect?: "read" | "write";
    readonly confirms?: readonly ConfirmedStepQuestion[];
    readonly finding?: QuestionFinding;
    readonly hostConfirmation?: HostConfirmation;
    readonly hostRequested?: true;
  },
  screen: (text: string) => Effect.Effect<string, E>,
): Effect.Effect<PendingQuestion, E> =>
  Effect.gen(function* () {
    const questions = yield* Effect.forEach(request.questions, (question) =>
      Effect.gen(function* () {
        const prompt = yield* screen(question.prompt);
        const base = {
          id: question.id,
          type: question.type,
          prompt,
          ...(facts.skippedQuestions !== undefined && isOptional(question)
            ? { optional: true as const }
            : {}),
        };
        switch (question.type) {
          case "choice":
            return {
              ...base,
              options: yield* Effect.forEach(question.options, (option) =>
                reviewedOption(option, screen, question.recommended === option.id),
              ),
            };
          case "multi_choice":
            // The bounds are validated numbers, not caller text: nothing to screen.
            return {
              ...base,
              options: yield* Effect.forEach(question.options, (option) =>
                reviewedOption(option, screen, question.recommended?.includes(option.id) === true),
              ),
              minSelections: question.minSelections,
              maxSelections: question.maxSelections,
            };
          case "confirm": {
            const followUp = question.followUp;
            if (followUp === undefined) return base;
            const followUpPrompt = yield* screen(followUp.prompt);
            const defaultText =
              followUp.defaultText === undefined ? undefined : yield* screen(followUp.defaultText);
            return {
              ...base,
              followUp: {
                prompt: followUpPrompt,
                ...(defaultText === undefined ? {} : { defaultText }),
              },
            };
          }
          case "secret":
            return { ...base, secretKind: question.secretKind };
          case "credential":
            return { ...base, fields: question.fields };
          case "text":
            return {
              ...base,
              ...(question.textKind === undefined ? {} : { textKind: question.textKind }),
              ...(question.recommended === undefined
                ? {}
                : { recommended: yield* screen(question.recommended) }),
            };
          // Input names are the contract's identifiers, never caller text: nothing to screen.
          case "browser_handoff":
            return { ...base, show_inputs: question.show_inputs };
          case "file":
            return base;
        }
      }),
    );
    const notice = request.notice === undefined ? undefined : yield* screen(request.notice);
    return {
      questions,
      ...(notice === undefined ? {} : { notice }),
      credentialsAvailable: facts.credentialsAvailable,
      ...(facts.skippedQuestions === undefined ? {} : { skippedQuestions: facts.skippedQuestions }),
      ...(facts.blockedOutcome === true ? { blockedOutcome: true as const } : {}),
      // Written by the harness, which screened each instruction: nothing to screen.
      ...(facts.publicationDecisions === undefined || facts.publicationDecisions.length === 0
        ? {}
        : { publicationDecisions: facts.publicationDecisions }),
      // Written by the harness from text it already screened for the minter.
      ...(facts.decisionLedger === undefined ? {} : { decisionLedger: facts.decisionLedger }),
      ...(facts.scriptAsk === true ? { scriptAsk: true as const } : {}),
      ...(facts.buildEffect === undefined ? {} : { buildEffect: facts.buildEffect }),
      // Question ids and review ids are the host's keys, never caller text: nothing to screen.
      ...(facts.confirms === undefined || facts.confirms.length === 0
        ? {}
        : {
            confirms: facts.confirms.map(({ questionId, reviewId }) => ({ questionId, reviewId })),
          }),
      // Written by the harness from the finding it screened for the minter.
      ...(facts.finding === undefined
        ? {}
        : {
            finding: {
              id: facts.finding.id,
              category: facts.finding.category,
              file: facts.finding.file,
              explanation: facts.finding.explanation,
            },
          }),
      // Settings, origins and fixed values the harness decoded from the update: nothing to screen.
      ...(facts.hostConfirmation === undefined
        ? {}
        : { hostConfirmation: facts.hostConfirmation }),
      ...(facts.hostRequested === true ? { hostRequested: true as const } : {}),
    };
  });

/**
 * One question the owner answered through the host's question flow, as every later Guardian
 * review sees it: the question's id, the screened prompt and the screened answer. A choice is its
 * option's label (an account-specific option's masked label, as the API shows it) or the owner's
 * own text, a multiple choice its labels with `other`, an option of the owner's own, and either
 * may carry `note`, the owner's clarification of their pick. A confirm is whether the owner confirmed, with any text.
 * Every answer is the owner's words: an option the minting model wrote, once the owner picks it or
 * types it back, is their confirmation of what it says (`ownerNamedOrigins`).
 */
export const AnsweredQuestion = Schema.Struct({
  /** The question's id, which binds an answer to what it decides, such as `input_use_<input>`. */
  id: Schema.optionalWith(Schema.String, { exact: true }),
  question: Schema.String,
  answer: Schema.Union(
    Schema.String,
    Schema.Array(Schema.String),
    Schema.Struct({
      confirmed: Schema.Boolean,
      text: Schema.optionalWith(Schema.String, { exact: true }),
    }),
  ),
  other: Schema.optionalWith(Schema.String, { exact: true }),
  note: Schema.optionalWith(Schema.String, { exact: true }),
});
export type AnsweredQuestion = typeof AnsweredQuestion.Type;

/**
 * The answers to one request as Guardian sees them, each under its question's id, screening every
 * string through `screen`; an id is the request's own key, never caller text. Protected answers
 * (`isProtectedQuestion`: secrets, logins and browser hand-offs) never appear, not even their
 * prompts. Every other answer does, a confirm beside a notice included.
 */
export const answersForReview = <E>(
  request: Pick<InputRequest, "notice" | "questions">,
  answers: ValidAnswers,
  screen: (text: string) => Effect.Effect<string, E>,
): Effect.Effect<readonly AnsweredQuestion[], E> =>
  Effect.forEach(
    request.questions.filter((question) => !isProtectedQuestion(question)),
    (question) =>
      Effect.gen(function* () {
        const given = answers[question.id];
        if (given === undefined) return [];
        const label = (id: string) => {
          const option =
            question.type === "choice" || question.type === "multi_choice"
              ? question.options.find((offered) => offered.id === id)
              : undefined;
          return screen(option === undefined ? id : publicOptionLabel(option));
        };
        // The owner's own option beside a multiple choice's picks, and their note beside a pick.
        const beside =
          given.type === "multi_choice" && "options" in given.value
            ? given.value
            : given.type === "choice" && typeof given.value !== "string" && "note" in given.value
              ? { note: given.value.note }
              : {};
        const other = "other" in beside ? beside.other : undefined;
        const note = "note" in beside ? beside.note : undefined;
        // A file answer is the host's handle, never the caller's reference (`answeredFile`).
        const answer: AnsweredQuestion["answer"] | undefined =
          given.type === "text" || given.type === "file"
            ? yield* screen(given.value)
            : given.type === "choice"
              ? yield* typeof given.value === "string"
                  ? label(given.value)
                  : "other" in given.value
                    ? screen(given.value.other)
                    : label(given.value.option)
              : given.type === "multi_choice"
                ? yield* Effect.forEach(
                    "options" in given.value ? given.value.options : given.value,
                    label,
                  )
                : given.type === "confirm"
                  ? {
                      confirmed: given.value.confirmed,
                      ...(given.value.text === undefined
                        ? {}
                        : { text: yield* screen(given.value.text) }),
                    }
                  : undefined;
        return answer === undefined
          ? []
          : [
              {
                id: question.id,
                question: yield* screen(question.prompt),
                answer,
                ...(other === undefined ? {} : { other: yield* screen(other) }),
                ...(note === undefined ? {} : { note: yield* screen(note) }),
              },
            ];
      }),
  ).pipe(Effect.map((entries) => entries.flat()));
