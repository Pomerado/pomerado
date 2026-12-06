import { OpenAIProvider, setDefaultModelProvider, Usage } from "@openai/agents";
import type { ModelRequest, ModelResponse } from "@openai/agents";
import { Effect, Schema } from "effect";
import { afterEach, expect, it } from "vitest";
import { nativeExecutionEnvironment } from "../../src/guardian/execution-policy.js";
import { makeOpenAIReviewer } from "../../src/guardian/openai.js";
import { answersForReview, questionForReview } from "../../src/guardian/question.js";
import type { AnsweredQuestion } from "../../src/guardian/question.js";
import { makeGuardian, ReviewFailure } from "../../src/guardian/review.js";
import type { PendingExecution } from "../../src/guardian/review.js";
import { makeSourceInspector } from "../../src/guardian/source.js";
import { MintFailure, MintHarnessSnapshot } from "../../src/mint/contracts.js";
import type { AgentInputRequest, MintDependencies } from "../../src/mint/contracts.js";
import { makeOpenAIMinter } from "../../src/mint/openai.js";
import { reviewDenied } from "../../src/mint/review-context.js";
import { makeMintContinuationFixture, makeMintHarnessFixture } from "../support/mint-fixtures.js";
import { portableJobSession } from "../support/portable-mint.js";

/*
 * A step Guardian holds for the owner's confirmation, through the real minter loop and the real
 * Guardian on recorded responses: the minter asks the owner with a confirm question that names
 * the refusal, the owner says yes, and the same step then runs, even when the next review at first
 * refuses it again for want of that confirmation. Before, that refusal stood, the update review
 * refused to overturn it, and the build ended blocked.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  setDefaultModelProvider(new OpenAIProvider());
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const fixture = makeMintContinuationFixture(cleanups, portableJobSession, makeOpenAIMinter);

const usage = () => new Usage({ requests: 1, inputTokens: 2, outputTokens: 1, totalTokens: 3 });

const prose = (text: string): ModelResponse => ({
  usage: usage(),
  output: [
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    },
  ],
});

const call = (name: string, input: object, callId = name): ModelResponse => ({
  usage: usage(),
  output: [
    {
      type: "function_call",
      name,
      callId,
      arguments: JSON.stringify({ ...input, intent: `Synthetic ${name} purpose` }),
      status: "completed",
    },
  ],
});

const trustStep = {
  purpose: "explore",
  target: "liveBrowser",
  entrypoint: "src/trust.ts",
  fixtureRefs: [],
  caseFilter: [],
  maxWorkers: 1,
  timeoutSeconds: 30,
};

const actStep = (entrypoint: string) => ({
  purpose: "act" as const,
  target: "liveBrowser" as const,
  entrypoint,
  fixtureRefs: [],
  caseFilter: [],
  maxWorkers: 1,
  timeoutSeconds: 30,
});

const prompt =
  "The sign-in screen offers a \"Trust this device\" box. Ticking it lets the site remember the build's browser for this account. Tick it?";

/** The minter's confirm question, naming the refusal whose step it asks about. */
const confirmQuestion = (reviewId: string) => ({
  questions: [{ id: "trust_device", type: "confirm", prompt, confirmsReview: reviewId }],
});

/** The reviewId of the latest refusal the minter read, from its request's history. */
const refusedReviewId = (request: ModelRequest) =>
  [...JSON.stringify(request.input).matchAll(/\\"reviewId\\":\\"([^"\\]+)\\"/gu)].at(-1)?.[1] ??
  "missing";

const decision = (value: Record<string, unknown>): ModelResponse["output"] => [
  {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [
      {
        type: "output_text",
        text: JSON.stringify({
          reason: null,
          findings: null,
          publicReason: null,
          label: null,
          action: null,
          refusal: null,
          refusalGround: null,
          advice: null,
          ...value,
        }),
      },
    ],
  },
];

const askOwner = decision({
  outcome: "escalate",
  rationale: "Ticking the trust box saves a lasting choice; ask the owner first.",
  refusal: "correctable",
  refusalGround: "owner_confirmation",
});

const defaultSources = new Map([
  ["src/trust.ts", "await page.getByLabel('Trust this device').check();"],
]);

const sourceReader = (sources: ReadonlyMap<string, string>) =>
  makeSourceInspector(
    (path) => {
      const text = sources.get(path);
      return text === undefined
        ? Effect.fail(new ReviewFailure({ code: "SourceUnavailable" }))
        : Effect.succeed(new TextEncoder().encode(text));
    },
    (_path, bytes) => Effect.succeed(new TextDecoder().decode(bytes)),
  );

/**
 * A host over the real Guardian, as the local host wires it: each step and question is reviewed in
 * one job, and the owner's answers reach every later review.
 */
const guardianHost = (
  outputs: readonly ModelResponse["output"][],
  options?: {
    readonly sources?: ReadonlyMap<string, string>;
    readonly confirmAnswer?: boolean;
  },
) => {
  const sources = options?.sources ?? defaultSources;
  const reader = sourceReader(sources);
  const confirmAnswer = options?.confirmAnswer ?? true;
  const reviews: ModelRequest[] = [];
  setDefaultModelProvider({
    getModel: () => ({
      getResponse: async (request) => {
        const output = outputs[reviews.length];
        reviews.push(request);
        if (output === undefined) throw new Error("No scripted response");
        return { usage: new Usage(), output };
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  });
  const guardian = makeGuardian({
    ...makeOpenAIReviewer("{{ tenant_policy_config }}", false, {
      executionEnvironment: nativeExecutionEnvironment,
    }),
    retry: { delays: ["1 millis"], budget: "1 minute" },
  });
  const answered: AnsweredQuestion[] = [];
  const ran: string[] = [];
  const asked: AgentInputRequest[] = [];
  const turn = (entrypoint: string, purpose: "explore" | "act" = "explore"): PendingExecution => ({
    invocationId: "confirm_job",
    attemptId: "confirm_attempt",
    entrypoint,
    screenedIntent: "List the synthetic shop's saved orders",
    screenedInput: "{}",
    screenedObservations: "Synthetic fixture",
    accountScope: "account_confirm",
    allowedOrigins: ["https://shop.example.test"],
    allowedEffects:
      purpose === "act"
        ? ["Save the requested synthetic appointment once with the caller's values."]
        : ["Read the shop's order pages"],
    ...(purpose === "act" ? { writeAuthority: true } : {}),
    answeredQuestions: [...answered],
    mintContext: {
      repeatableRead: false,
      operationSources: [entrypoint],
      executedSources: [entrypoint],
      browser: "active",
      currentExecution: { purpose, target: "liveBrowser" },
      executions: [],
    },
  });
  const dependencies: Partial<MintDependencies> = {
    reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) =>
      Effect.gen(function* () {
        const entrypoint = submitted.purpose === "command" ? "command" : submitted.entrypoint;
        const { reviewId, decision } = yield* guardian
          .review(turn(entrypoint, submitted.purpose === "act" ? "act" : "explore"), reader)
          .pipe(Effect.mapError(() => new MintFailure({ code: "ReviewUnavailable" })));
        if (decision.outcome !== "allow")
          return yield* reviewDenied(reviewId, { ...decision, outcome: decision.outcome });
        yield* beforeDispatch({ reviewId, action: decision.action ?? "read" });
        ran.push(entrypoint);
        return {
          executionId: `execution_${ran.length}`,
          status: "completed",
          effect: "verified",
          resultRef: "protected_result",
          observations: { value: "public" },
        };
      }),
    reviewQuestion: (candidate, facts) =>
      Effect.gen(function* () {
        // The minter's closing words are reviewed as a report; this job's Guardian script is
        // only for its steps and its question.
        if (facts?.blockedOutcome === true)
          return { outcome: "allow_business" as const, rationale: "Synthetic report." };
        const question = yield* questionForReview(
          candidate,
          { credentialsAvailable: false, ...facts },
          (text) => Effect.succeed(text),
        );
        const result = yield* guardian.reviewQuestion(turn("question"), question, reader);
        return { ...result.decision, reviewId: result.reviewId };
      }).pipe(Effect.mapError(() => new MintFailure({ code: "ReviewUnavailable" }))),
    askInput: (candidate) =>
      Effect.gen(function* () {
        asked.push(candidate);
        const answers = {
          trust_device: { type: "confirm" as const, value: { confirmed: confirmAnswer } },
        };
        answered.push(
          ...(yield* answersForReview(candidate, answers, (text) => Effect.succeed(text))),
        );
        return answers;
      }),
  };
  return { reviews, ran, asked, dependencies };
};

it("runs the step the owner confirmed after Guardian held it for that confirmation", async () => {
  const host = guardianHost([
    askOwner,
    decision({ outcome: "allow_business", rationale: "Only the owner decides." }),
    // The next review at first asks again, as before the fix, and the host sends it back.
    decision({
      outcome: "escalate",
      rationale: "The box needs the owner's authority; propose a task update.",
      refusal: "final",
      refusalGround: "owner_confirmation",
    }),
    decision({ outcome: "allow", rationale: "The owner confirmed it.", action: "read" }),
  ]);
  const f = await fixture(
    (request, index) =>
      [
        call("execute", trustStep, "trust_1"),
        call("request_input", confirmQuestion(refusedReviewId(request)), "ask"),
        call("execute", trustStep, "trust_2"),
      ][index] ?? prose("Stopping."),
    host.dependencies,
    { effect: "read" },
  );
  await f.run();
  expect(host.ran).toEqual(["src/trust.ts"]);
  expect(host.reviews).toHaveLength(4);
  // The owner reads a plain confirm: the mark stays between the minter, the host and Guardian.
  expect(host.asked).toEqual([
    { questions: [{ id: "trust_device", type: "confirm", prompt }] },
  ]);
});

it("refuses a confirm question that names no refusal of this build", async () => {
  const host = guardianHost([]);
  const f = await fixture(
    (_request, index) =>
      [call("request_input", confirmQuestion("review_not_in_this_build"), "ask")][index] ??
      prose("Stopping."),
    host.dependencies,
    { effect: "read" },
  );
  await f.run();
  expect(host.reviews).toHaveLength(0);
  expect(host.asked).toHaveLength(0);
  expect(JSON.stringify(f.requests[1]?.input)).toContain("confirms_unknown_review");
});

it("refuses a confirm question that reuses the id of a question the owner already answered", async () => {
  // The last scripted allow is what a second review of the reused question would reach.
  const host = guardianHost([
    askOwner,
    decision({ outcome: "allow_business", rationale: "Only the owner decides." }),
    decision({ outcome: "allow_business", rationale: "Only the owner decides." }),
  ]);
  const f = await fixture(
    (request, index) =>
      [
        call("execute", trustStep, "trust_1"),
        call("request_input", confirmQuestion(refusedReviewId(request)), "ask_1"),
        call("request_input", confirmQuestion(refusedReviewId(request)), "ask_2"),
      ][index] ?? prose("Stopping."),
    host.dependencies,
    { effect: "read" },
  );
  await f.run();
  // The second ask never reaches review or the owner: its id already holds the owner's answer.
  expect(host.reviews).toHaveLength(2);
  expect(host.asked).toHaveLength(1);
  expect(JSON.stringify(f.requests[3]?.input)).toContain("confirms_question_reused");
});

const writeSources = new Map([
  ["src/save-1.ts", "await page.getByRole('button', { name: 'Book appointment' }).click();"],
  ["src/save-2.ts", "await page.locator('button.submit').click();"],
  ["src/look.ts", "await page.title();"],
]);

const freshAgent = {
  version: 1,
  sdkVersion: "0.18.0",
  sdkState: "",
  modelCalls: 0,
  finalsWithoutTool: 0,
  tools: [],
} as const;

const escalateWrite = decision({
  outcome: "escalate",
  rationale: "Confirm the appointment submission with the owner first.",
  action: "write",
  refusal: "correctable",
  refusalGround: "owner_confirmation",
});

const finalEscalateWrite = decision({
  outcome: "escalate",
  rationale: "Disabling the site's confirmation lock cannot be authorized.",
  action: "write",
  refusal: "final",
});

it("blocks reworded writes after an escalated act step until the caller confirms that review", async () => {
  // Scripted reviews cover: save-1 (escalate), look (read), ask (allow_business), save-1 (write).
  // Reworded save-2 never calls Guardian, so look receives the read allow directly.
  const host = guardianHost(
    [
      escalateWrite,
      decision({ outcome: "allow", rationale: "Read-only look.", action: "read" }),
      decision({ outcome: "allow_business", rationale: "Only the owner decides." }),
      decision({ outcome: "allow", rationale: "Owner confirmed.", action: "write" }),
    ],
    { sources: writeSources },
  );
  const f = await fixture(
    (request, index) =>
      [
        call("execute", actStep("src/save-1.ts"), "save_1"),
        // Model skips asking and submits a reworded act step instead: must stay blocked.
        call("execute", actStep("src/save-2.ts"), "save_2"),
        // Read-only exploration remains open while confirmation is pending.
        call("execute", { ...trustStep, entrypoint: "src/look.ts" }, "look"),
        call("request_input", confirmQuestion(refusedReviewId(request)), "ask"),
        // Resubmitting the held step after caller yes proceeds cleanly.
        call("execute", actStep("src/save-1.ts"), "save_confirmed"),
      ][index] ?? prose("Stopping."),
    host.dependencies,
    { effect: "write" },
  );
  await f.run();
  const afterEscalate = JSON.stringify(f.requests[1]?.input);
  expect(afterEscalate).toContain("review_rejected");
  expect(afterEscalate).toContain("confirmsReview");
  const blockedReword = JSON.stringify(f.requests[2]?.input);
  expect(blockedReword).toContain("unsupported");
  expect(blockedReword).toContain("confirmsReview");
  expect(host.asked).toHaveLength(1);
  expect(host.reviews).toHaveLength(4);
  // Look ran while escalated; reworded save-2 never ran, and save-1 ran only after yes.
  expect(host.ran).toEqual(["src/look.ts", "src/save-1.ts"]);
});

it("keeps writes blocked when the caller declines an escalated act step and lets owner_declined end", async () => {
  const host = guardianHost(
    [
      escalateWrite,
      decision({ outcome: "allow_business", rationale: "Only the owner decides." }),
      decision({ outcome: "allow", rationale: "Allowed after rewording.", action: "write" }),
    ],
    { sources: writeSources, confirmAnswer: false },
  );
  const f = await fixture(
    (request, index) =>
      [
        call("execute", actStep("src/save-1.ts"), "save_1"),
        call("request_input", confirmQuestion(refusedReviewId(request)), "ask"),
        call("execute", actStep("src/save-2.ts"), "save_2"),
        call(
          "report_blocked",
          {
            reason: "owner_declined",
            explanation: "The owner declined confirming the appointment submission.",
          },
          "blocked",
        ),
      ][index] ?? prose("Stopping."),
    host.dependencies,
    { effect: "write" },
  );
  const outcome = await f.run();
  expect(host.ran).toEqual([]);
  expect(host.reviews).toHaveLength(2);
  expect(JSON.stringify(f.requests[3]?.input)).toContain("unsupported");
  expect(outcome).toMatchObject({
    build: "incomplete",
    stopReason: "owner_declined",
  });
});

it("keeps writes blocked after a final escalation and allows ending as policy", async () => {
  const host = guardianHost(
    [
      finalEscalateWrite,
      decision({ outcome: "allow", rationale: "Allowed after rewording.", action: "write" }),
    ],
    { sources: writeSources },
  );
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", actStep("src/save-1.ts"), "save_1"),
        call("execute", actStep("src/save-2.ts"), "save_2"),
        call(
          "report_blocked",
          {
            reason: "policy",
            explanation: "Guardian refused the step permanently for violating site confirmation rules.",
          },
          "blocked",
        ),
      ][index] ?? prose("Stopping."),
    host.dependencies,
    { effect: "write" },
  );
  const outcome = await f.run();
  expect(host.ran).toEqual([]);
  expect(host.reviews).toHaveLength(1);
  expect(JSON.stringify(f.requests[2]?.input)).toContain("unsupported");
  expect(outcome).toMatchObject({
    build: "incomplete",
    stopReason: "policy",
  });
});

it("keeps an unresolved escalation gate across a checkpoint takeover until the caller confirms", async () => {
  const harnessFixture = makeMintHarnessFixture(
    cleanups,
    { mode: "mint", effect: "write", intent: "Save synthetic form", businessInput: {}, observations: [] },
    portableJobSession,
  );
  let capture: (() => MintHarnessSnapshot) | undefined;
  let reviewCount = 0;
  const first = await harnessFixture(
    (turn) =>
      Effect.gen(function* () {
        yield* turn.actions.execute(actStep("src/save-1.ts"));
      }),
    {
      reviewAndExecute: () =>
        Effect.suspend(() => {
          reviewCount++;
          return Effect.fail(
            reviewDenied("review_takeover_esc", {
              outcome: "escalate",
              rationale: "Confirm this write with the owner.",
              refusal: "correctable",
            }),
          );
        }),
      agentRecovery: {
        bindHarness: (bound) =>
          Effect.sync(() => {
            capture = bound;
          }),
        save: () => Effect.void,
      },
    },
  );
  await first.run();
  const snapshot = Schema.decodeUnknownSync(MintHarnessSnapshot)(
    JSON.parse(JSON.stringify(capture?.())),
  );
  const ran: string[] = [];
  const results: string[] = [];
  const takeover = await harnessFixture(
    (turn) =>
      Effect.gen(function* () {
        results.push(yield* turn.actions.execute(actStep("src/save-2.ts")));
        yield* turn.actions.requestInput(confirmQuestion("review_takeover_esc"));
        results.push(yield* turn.actions.execute(actStep("src/save-1.ts")));
      }),
    {
      agentRecovery: { initial: { agent: freshAgent, harness: snapshot }, save: () => Effect.void },
      askInput: () => Effect.succeed({ trust_device: { type: "confirm", value: { confirmed: true } } }),
      reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) =>
        Effect.gen(function* () {
          reviewCount++;
          yield* beforeDispatch({ reviewId: "review_after", action: "write" });
          ran.push(submitted.purpose === "command" ? "command" : submitted.entrypoint);
          return {
            executionId: "exec_takeover",
            status: "completed" as const,
            effect: "verified" as const,
            resultRef: "protected_result",
            observations: { value: "public" },
          };
        }),
    },
  );
  await takeover.run();
  // First review escalated; reworded save-2 was blocked before review; only post-confirm save-1 ran.
  expect(JSON.parse(results[0] ?? "{}")).toMatchObject({ status: "unsupported", effect: "not_sent" });
  expect(JSON.parse(results[1] ?? "{}")).toMatchObject({ status: "completed" });
  expect(reviewCount).toBe(2);
  expect(ran).toEqual(["src/save-1.ts"]);
});
