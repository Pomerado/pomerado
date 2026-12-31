import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Usage } from "@openai/agents";
import type { AgentInputItem, ModelProvider, ModelRequest, ModelResponse } from "@openai/agents";
import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";
import { MintFailure } from "../../src/mint/contracts.js";
import type { ExecutionEvidence, MintDependencies } from "../../src/mint/contracts.js";
import { makeOpenAIMinter } from "../../src/mint/openai.js";
import { makeOpenAIOutcomeReviewer } from "../../src/mint/outcome-review-openai.js";
import type {
  MinterHistoryArchive,
  OutcomeAssessment,
  OutcomeReviewHost,
  OutcomeReviewSnapshot,
  OutcomeReviewerModelOptions,
} from "../../src/mint/outcome-review-contracts.js";
import type { MintAgentSnapshot, MintRecoveryFactory } from "../../src/mint/recovery-contracts.js";
import type { MintHarnessSnapshot } from "../../src/mint/contracts.js";
import { makeMintContinuationFixture } from "../support/mint-fixtures.js";
import { portableJobSession } from "../support/portable-mint.js";
import { instructionsOf } from "../support/guardian-requests.js";

// The outcome reviewer through the mint harness: the real minter and the real reviewer, each on
// a scripted model, with a scripted host standing in for Guardian review and execution.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const fixture = makeMintContinuationFixture(cleanups, portableJobSession, makeOpenAIMinter);

const usage = () => new Usage({ requests: 1, inputTokens: 2, outputTokens: 1, totalTokens: 3 });
type Item = ModelResponse["output"][number];
const functionCall = (name: string, input: object, callId = name): Item => ({
  type: "function_call",
  name,
  callId,
  arguments: JSON.stringify(input),
  status: "completed",
});
const message = (text: string): Item => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
});
const respond = (...output: Item[]): ModelResponse => ({ usage: usage(), output });
/** A minter tool call; the harness's own tools carry a declared intent. */
const minter = (name: string, input: object, callId = name) =>
  respond(functionCall(name, { ...input, intent: `Synthetic ${name} purpose` }, callId));

const step = (entrypoint: string, purpose = "act") => ({
  purpose,
  target: "liveBrowser",
  entrypoint,
  fixtureRefs: [],
  caseFilter: [],
  maxWorkers: 1,
  timeoutSeconds: 30,
});
const publication = (executionId: string) => ({
  entrypoint: "src/book.ts",
  executionId,
  metadata: { name: "book_table", description: "Book a table" },
  coverage: "One booking made through the session's act step.",
});

/** The reviewer's turn message, from its latest request. */
const turnOf = (request: ModelRequest) => {
  const items = Array.isArray(request.input) ? request.input : [];
  for (const item of [...items].reverse()) {
    if (!("role" in item) || item.role !== "user" || typeof item.content !== "string") continue;
    const parsed: unknown = JSON.parse(item.content);
    const turn: unknown =
      typeof parsed === "object" && parsed !== null
        ? Reflect.get(parsed, "outcome_review_turn")
        : undefined;
    if (typeof turn === "object" && turn !== null)
      return turn as {
        readonly final: boolean;
        readonly unresolvedWrites: readonly { readonly executionId: string }[];
      };
  }
  throw new Error("The reviewer received no turn message");
};
/** The output of the reviewer's tool call `callId`, parsed. */
const toolOutput = (request: ModelRequest, callId: string): Record<string, unknown> => {
  const items = Array.isArray(request.input) ? request.input : [];
  const result = items.find(
    (item) => item.type === "function_call_result" && item.callId === callId,
  );
  if (result === undefined || result.type !== "function_call_result")
    throw new Error(`No result for ${callId}`);
  const output = result.output;
  const text = typeof output === "string" ? output : "text" in output ? String(output.text) : "";
  return JSON.parse(text) as Record<string, unknown>;
};

/** A scripted reviewer model: `respond` answers each request, by its index. */
const scriptedReviewer = (
  respondTo: (request: ModelRequest, index: number) => ModelResponse | Promise<ModelResponse>,
) => {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    getModel: () => ({
      getResponse: async (request) => {
        requests.push(request);
        return respondTo(request, requests.length - 1);
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  };
  return { provider, requests };
};

/** The outcome review a host supplies, recording what it saves and journals. */
const reviewHost = (
  provider: ModelProvider,
  retryDelays?: OutcomeReviewHost["retryDelays"],
  turnTimeout: OutcomeReviewerModelOptions["turnTimeout"] = "10 seconds",
) => {
  const recorded: OutcomeAssessment[] = [];
  const saved: OutcomeReviewSnapshot[] = [];
  const host: OutcomeReviewHost = {
    model: makeOpenAIOutcomeReviewer({ modelProvider: provider, turnTimeout }),
    save: (snapshot) =>
      Effect.sync(() => {
        saved.push(snapshot);
      }),
    recordAssessment: (assessment) =>
      Effect.sync(() => {
        recorded.push(assessment);
      }),
    ...(retryDelays === undefined ? {} : { retryDelays }),
  };
  return { host, recorded, saved };
};

/** A scripted host step that Guardian allowed as `action`, then ran with `evidence`. */
const allowedStep =
  (
    run: (entrypoint: string) => Effect.Effect<ExecutionEvidence, MintFailure>,
    action: (entrypoint: string) => "read" | "write" = () => "write",
  ): MintDependencies["reviewAndExecute"] =>
  (submitted, beforeDispatch = () => Effect.void) =>
    Effect.gen(function* () {
      const entrypoint = submitted.purpose === "command" ? "command" : submitted.entrypoint;
      const label = action(entrypoint);
      yield* beforeDispatch({ reviewId: `review_${entrypoint}`, action: label });
      const evidence = yield* run(entrypoint);
      return {
        ...evidence,
        review: {
          reviewId: `review_${entrypoint}`,
          outcome: "allow" as const,
          rationale: "Synthetic review",
          action: label,
        },
      };
    });

// Fails before the reviewer, when the lost write's result leaves no outcome review and a second
// run of the same step goes to the website again.
it("keeps a lost write under its host journal ID, unknown and never repeated", async () => {
  const reviewer = scriptedReviewer((request, index) =>
    index === 0
      ? respond(
          functionCall("submit_assessment", {
            executionId: turnOf(request).unresolvedWrites[0]?.executionId,
            outcome: "unknown",
            explanation: "The submission's response was lost and nothing reads the booking back.",
            evidence: ["history:2"],
          }),
        )
      : respond(message("Assessed.")),
  );
  const review = reviewHost(reviewer.provider);
  let dispatched = 0;
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/book.ts"), "first"),
        minter("execute", step("src/book.ts"), "again"),
      ][index] ?? respond(message("The booking's outcome is unknown.")),
    {
      reviewAndExecute: allowedStep(() =>
        Effect.suspend(() => {
          dispatched++;
          return Effect.fail(
            new MintFailure({ code: "Unavailable", journaledExecutionId: "booking_attempt" }),
          );
        }),
      ),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );
  const outcome = await f.run();

  expect(dispatched).toBe(1);
  expect(toolOutput(f.requests[2] as ModelRequest, "again")).toMatchObject({
    status: "unsupported",
  });
  expect(outcome.writes).toEqual([
    {
      write: expect.objectContaining({
        executionId: "booking_attempt",
        status: "result_lost",
        entrypoint: "src/book.ts",
      }),
      status: "may_have_applied",
      assessment: expect.objectContaining({ outcome: "unknown", version: 1 }),
    },
  ]);
  expect(review.recorded).toMatchObject([{ executionId: "booking_attempt", outcome: "unknown" }]);
});

// A purchase whose reply was lost went first to the account's order history. The reviewer asks
// for, and the refused repeat points at, the page the write landed on first, and the account only
// when the page can't tell.
it("points a lost write's read-back at the page it landed on before the account", async () => {
  const reviewer = scriptedReviewer(() => respond(message("Nothing to settle yet.")));
  const review = reviewHost(reviewer.provider);
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/book.ts"), "first"),
        minter("execute", step("src/book.ts"), "again"),
      ][index] ?? respond(message("The booking's outcome is unknown.")),
    {
      reviewAndExecute: allowedStep(() => Effect.fail(new MintFailure({ code: "Unavailable" }))),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );
  await f.run();

  const refusal = JSON.stringify(toolOutput(f.requests[2] as ModelRequest, "again"));
  expect(refusal).toContain(
    "Read back the page, or the account only when the page can't tell, in a step that changes nothing",
  );
  expect(refusal).not.toContain("Read back the account or page");
  const observation = reviewer.requests[0]?.tools.find(
    (tool) => tool.type === "function" && tool.name === "request_observation",
  );
  expect(observation).toMatchObject({
    description: expect.stringContaining(
      "Ask the minter for a readback that would settle one write: the page it landed on, or the account only when the page can't tell.",
    ),
  });
});

// Fails when a step the host reports as never sent is tracked as a lost write: its resubmission
// is refused as a repeat, and the build ends with a write that may have applied.
it("runs a write step again after the host reports the first submission was never sent", async () => {
  const reviewer = scriptedReviewer(() => respond(message("Nothing to assess.")));
  const review = reviewHost(reviewer.provider);
  const runs: string[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/book.ts"), "first"),
        minter("execute", step("src/book.ts"), "again"),
        minter("finish_build", publication("booked")),
      ][index] ?? respond(message("Booked.")),
    {
      reviewAndExecute: allowedStep((entrypoint) =>
        Effect.suspend(() => {
          runs.push(entrypoint);
          // The job sandbox's copy of the step did not match the reviewed source, so the host
          // stopped before anything reached the site.
          return runs.length === 1
            ? Effect.fail(
                new MintFailure({
                  code: "Unavailable",
                  reason: "executor_unavailable",
                  execution: {
                    phase: "execute",
                    reason: "invalid_request",
                    dispatch: "not_sent",
                    stage: "operation_files",
                    workspace: {
                      operation: "stage",
                      reason: "digest_mismatch",
                      fileCount: 1,
                      mismatched: ["src/book.ts"],
                    },
                  },
                }),
              )
            : Effect.succeed({
                executionId: "booked",
                status: "completed" as const,
                effect: "possible" as const,
                confirmation: "message",
                resultRef: "booking_result",
                observations: { page: "Table booked." },
              });
        }),
      ),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );
  const outcome = await f.run();

  expect(toolOutput(f.requests[1] as ModelRequest, "first")).toMatchObject({
    status: "execution_unavailable",
  });
  expect(runs).toEqual(["src/book.ts", "src/book.ts"]);
  expect(toolOutput(f.requests[2] as ModelRequest, "again")).toMatchObject({
    executionId: "booked",
    status: "completed",
  });
  // Only the step that ran is a write; the one never sent is no write at all.
  expect(outcome.writes?.map((entry) => entry.write.executionId)).toEqual(["booked"]);
  expect(outcome).toMatchObject({ build: "published" });
});

type FailureFields = ConstructorParameters<typeof MintFailure>[0];
/** A host check stopped the step at its first commit, before anything of it went out. */
const stoppedAtCommit = {
  code: "Unavailable",
  failureDetail: { subCause: "autofill_step_failed", operation: "autofill.replay" },
} satisfies FailureFields;
/** The step's runner may have run: its result could not be read. */
const resultUnread = {
  code: "Unavailable",
  execution: {
    phase: "execute",
    reason: "invalid_response",
    dispatch: "unknown",
    stage: "result_decode",
    runnerResult: {
      cause: "truncated",
      resultBytes: 12,
      exitCode: 0,
      stdoutBytes: 0,
      stderrBytes: 0,
      eventsBytes: 0,
      eventsComplete: true,
      missingChannels: [],
    },
  },
} satisfies FailureFields;
/** The step's runner finished, and its capture failed. */
const captureFailed = {
  code: "Unavailable",
  runnerFailure: {
    status: "failed",
    effect: "possible",
    errorCode: "unclassified",
    captureGap: "capture_publication",
  },
} satisfies FailureFields;

/**
 * A repair, with no outcome review, whose write step `src/book.ts` fails at the host the first
 * time with `failure` and is submitted again.
 */
const hostStoppedWrite = async (failure: FailureFields) => {
  const runs: string[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/book.ts"), "first"),
        minter("execute", step("src/book.ts"), "again"),
      ][index] ?? respond(message("Stopped.")),
    {
      reviewAndExecute: allowedStep((entrypoint) =>
        Effect.suspend(() => {
          runs.push(entrypoint);
          return runs.length === 1
            ? Effect.fail(new MintFailure(failure))
            : Effect.succeed({
                executionId: "booked",
                status: "completed" as const,
                effect: "possible" as const,
                resultRef: "booking_result",
                observations: { page: "Table booked." },
              });
        }),
      ),
    },
    { effect: "write", mode: "maintenance" },
  );
  const outcome = await f.run();
  return {
    runs,
    first: toolOutput(f.requests[1] as ModelRequest, "first"),
    again: toolOutput(f.requests[2] as ModelRequest, "again"),
    writes: (outcome.writes ?? []).map(({ write }) => write),
  };
};

// Fails when a host failure that says nothing of the step was sent, but carries no
// `execution.dispatch`, is tracked as a lost write: with no outcome review, the repair can never
// run the step again.
it("runs a repair's write step again after a host failure that says nothing was sent", async () => {
  const flagged = await hostStoppedWrite({ ...stoppedAtCommit, nothingSent: true });
  const unflagged = await hostStoppedWrite(stoppedAtCommit);

  // The minter hears the same failure either way.
  expect(flagged.first).toMatchObject({ status: "tool_failed", code: "Unavailable" });
  expect(flagged.first).toEqual(unflagged.first);
  // With the flag, no lost write is tracked, and the step runs again.
  expect(flagged.runs).toEqual(["src/book.ts", "src/book.ts"]);
  expect(flagged.again).toMatchObject({ executionId: "booked", status: "completed" });
  expect(flagged.writes.map((write) => write.executionId)).toEqual(["booked"]);
  // Without it, the step is a write that may have reached the site, refused for the attempt.
  expect(unflagged.runs).toEqual(["src/book.ts"]);
  expect(unflagged.again).toMatchObject({ status: "unsupported" });
  expect(JSON.stringify(unflagged.again)).toMatch(
    /src\/book\.ts stays refused for the rest of this attempt/u,
  );
  expect(unflagged.writes).toEqual([
    expect.objectContaining({ status: "result_lost", entrypoint: "src/book.ts" }),
  ]);
  // A failure that itself says the step may have run stays a tracked write despite the flag.
  for (const ran of [resultUnread, captureFailed]) {
    const contradicted = await hostStoppedWrite({ ...ran, nothingSent: true });
    const plain = await hostStoppedWrite(ran);
    expect(contradicted.first).toEqual(plain.first);
    expect(contradicted.runs).toEqual(["src/book.ts"]);
    expect(contradicted.again).toMatchObject({ status: "unsupported" });
    expect(JSON.stringify(contradicted.again)).toMatch(
      /src\/book\.ts stays refused for the rest of this attempt/u,
    );
    expect(contradicted.writes).toEqual([
      expect.objectContaining({ status: "result_lost", entrypoint: "src/book.ts" }),
    ]);
  }
});

// Fails when a write's digest follows the host runtime's relative import out of the workspace:
// the workspace refuses that path, so the digest was undefined and a copy of the step under
// another name ran the write again.
it("tracks a write's source by content when it imports the host runtime, and refuses a copy of it", async () => {
  const sdkStep = `import { defineOperation } from "../../runtime/index.js";\nexport default defineOperation;\n`;
  const dispatched: string[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/book.mjs"), "first"),
        minter("execute", step("src/book-copy.mjs"), "copy"),
        minter("execute", step("src/book-changed.mjs"), "changed"),
      ][index] ?? respond(message("Stopped.")),
    {
      reviewAndExecute: allowedStep((entrypoint) =>
        Effect.sync(() => {
          dispatched.push(entrypoint);
          return {
            executionId: `write_${entrypoint}`,
            status: "completed" as const,
            effect: "possible" as const,
            resultRef: "booking_result",
            observations: { page: "Table booked." },
          };
        }),
      ),
      outcomeReview: reviewHost(scriptedReviewer(() => respond(message("Waiting."))).provider).host,
    },
    { effect: "write" },
  );
  const root = (f.workspace as unknown as { root: string }).root;
  for (const [path, text] of Object.entries({
    "src/book.mjs": sdkStep,
    "src/book-copy.mjs": sdkStep,
    "src/book-changed.mjs": `${sdkStep}void "changed";\n`,
  }))
    await writeFile(join(root, path), text);
  const outcome = await f.run();

  // Each write is tracked with its source's digest, and a changed source has another digest.
  const digests = (outcome.writes ?? []).map(({ write }) => [
    write.entrypoint,
    write.sourceDigest,
  ]);
  expect(digests).toEqual([
    ["src/book.mjs", expect.any(String)],
    ["src/book-changed.mjs", expect.any(String)],
  ]);
  expect(digests[0]?.[1]).not.toBe(digests[1]?.[1]);
  // The copy is the same source, so it is refused as a repeat; the changed source runs.
  expect(dispatched).toEqual(["src/book.mjs", "src/book-changed.mjs"]);
  expect(toolOutput(f.requests[2] as ModelRequest, "copy")).toMatchObject({
    status: "unsupported",
  });
});

/**
 * A build that runs the write step `src/book.ts` twice, with or without an outcome review, and
 * with the host's `repeatAllowed` when given.
 */
const repeatedWrite = async (
  outcomeReview?: OutcomeReviewHost,
  repeatAllowed?: MintDependencies["repeatAllowed"],
) => {
  let dispatched = 0;
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/book.ts"), "first"),
        minter("execute", step("src/book.ts"), "again"),
      ][index] ?? respond(message("Stopped.")),
    {
      reviewAndExecute: allowedStep(() =>
        Effect.sync(() => {
          dispatched++;
          return {
            executionId: "booked",
            status: "completed" as const,
            effect: "possible" as const,
            resultRef: "booking_result",
            observations: { page: "Request received." },
          };
        }),
      ),
      ...(outcomeReview === undefined ? {} : { outcomeReview }),
      ...(repeatAllowed === undefined ? {} : { repeatAllowed }),
    },
    { effect: "write" },
  );
  await f.run();
  const refusal = toolOutput(f.requests[2] as ModelRequest, "again");
  return { dispatched, refusal, reason: JSON.stringify(refusal) };
};

// Fails while the harness refuses every repeat of a write: a host that keeps a step from sending
// the write's last step again, such as a practice save on a test account, cannot let it run.
it("runs a repeat of a write when the host allows it, and refuses it without the hook", async () => {
  const asked: string[] = [];
  const allowed = await repeatedWrite(undefined, (request, repeats) =>
    Effect.sync(() => {
      asked.push(`${request.purpose} ${request.entrypoint} repeats ${repeats.join(", ")}`);
      return true;
    }),
  );
  const refused = await repeatedWrite();

  expect(asked).toEqual(["act src/book.ts repeats booked"]);
  expect(allowed.dispatched).toBe(2);
  expect(allowed.refusal).toMatchObject({ executionId: "booked", status: "completed" });
  expect(refused.dispatched).toBe(1);
  expect(refused.refusal).toMatchObject({ status: "unsupported" });
});

// Fails when the refusal tells an agent with no outcome review to wait for one: it can never
// come, so the agent sends the write again through a copy of the step.
it("refuses a repeat for the rest of the attempt when no outcome review runs", async () => {
  const { dispatched, refusal, reason } = await repeatedWrite();

  expect(dispatched).toBe(1);
  expect(refusal).toMatchObject({ status: "unsupported" });
  expect(reason).toMatch(/src\/book\.ts stays refused for the rest of this attempt/u);
  expect(reason).toMatch(/Never run a copy of it/u);
  expect(reason).not.toMatch(
    /until the outcome review|unless its outcome review|review can settle/u,
  );
});

// Fails when the refusal with an outcome review does not say to run the step itself once the
// review finds the write did not happen, so the agent reaches for a copy instead.
it("tells the agent to rerun the write's own step once the outcome review clears it", async () => {
  const review = reviewHost(scriptedReviewer(() => respond(message("Waiting."))).provider);
  const { dispatched, refusal, reason } = await repeatedWrite(review.host);

  expect(dispatched).toBe(1);
  expect(refusal).toMatchObject({ status: "unsupported" });
  expect(reason).toMatch(/until the outcome review finds the earlier write did not happen/u);
  expect(reason).toMatch(/run src\/book\.ts itself again, not a copy/u);
  expect(reason).not.toMatch(/for the rest of this attempt/u);
});

// Fails when the reviewer cannot see minter history from before a compaction: the request the
// minter sends after it no longer carries the confirmation.
it("finds a write's confirmation in minter history from before a compaction", async () => {
  const compacted = Promise.withResolvers<void>();
  const reviewer = scriptedReviewer(async (request, index) => {
    if (index === 0) {
      // The reviewer's first turn starts once the minter's context was compacted.
      await compacted.promise;
      return respond(
        functionCall("search_history", { query: "SYN-1042", limit: 5 }, "search"),
        functionCall("search_history", { query: "[compaction:", limit: 5 }, "compaction"),
      );
    }
    if (index === 1) {
      const found = toolOutput(request, "search") as {
        matches: readonly { offset: number }[];
      };
      return respond(
        functionCall("submit_assessment", {
          executionId: turnOf(request).unresolvedWrites[0]?.executionId,
          outcome: "done",
          explanation: "The booking step's result shows the confirmation number.",
          evidence: found.matches.map((match) => `history:${match.offset}`),
        }),
      );
    }
    return respond(message("Assessed."));
  });
  const review = reviewHost(reviewer.provider);
  const f = await fixture(
    (_request, index) => {
      if (index === 0) return minter("execute", step("src/book.ts"), "book");
      // The provider compacts the context in this turn; later requests start at its item.
      if (index === 1)
        return respond(
          { type: "compaction", id: "cmp_synthetic", encrypted_content: "synthetic-summary" },
          functionCall(
            "execute",
            { ...step("src/notes.ts", "explore"), target: "pureFiles", intent: "Check notes" },
            "notes",
          ),
        );
      if (index === 2) {
        compacted.resolve();
        return minter("finish_build", publication("booking_1"));
      }
      return respond(message("Published."));
    },
    {
      reviewAndExecute: allowedStep(
        (entrypoint) =>
          Effect.succeed(
            entrypoint === "src/book.ts"
              ? {
                  executionId: "booking_1",
                  status: "completed",
                  effect: "possible",
                  resultRef: "booking_result",
                  observations: { page: "Table booked. Confirmation number SYN-1042." },
                }
              : {
                  executionId: "notes_1",
                  status: "completed",
                  effect: "not_sent",
                  observations: { notes: "none" },
                },
          ),
        (entrypoint) => (entrypoint === "src/book.ts" ? "write" : "read"),
      ),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );
  const outcome = await f.run();

  expect(outcome.build).toBe("published");
  // The minter's request after the compaction no longer carries the confirmation.
  expect(JSON.stringify(f.requests[2]?.input)).not.toContain("SYN-1042");
  expect(outcome.writes).toEqual([
    expect.objectContaining({
      status: "applied",
      assessment: expect.objectContaining({ outcome: "done" }),
    }),
  ]);
  // The confirmation it cites comes before the compaction in the minter's history.
  const offsets = (callId: string) =>
    (
      toolOutput(reviewer.requests[1] as ModelRequest, callId) as {
        matches: readonly { offset: number }[];
      }
    ).matches.map((match) => match.offset);
  const [compaction] = offsets("compaction");
  const cited = review.recorded[0]?.evidence.map((reference) => Number(reference.split(":")[1]));
  expect(compaction).toBeDefined();
  expect(cited?.length).toBeGreaterThan(0);
  for (const offset of cited ?? []) expect(offset).toBeLessThan(compaction ?? 0);
});

// Fails when the reviewer is not told that a write's own commit request, answered 2xx or 3xx with
// no error after it, shows the write happened, so it would ask for a readback the write doesn't
// need. A host that lists state-changing requests records each one's response status.
it("settles a write done from its own commit request's status in the step's result", async () => {
  const reviewer = scriptedReviewer((request, index) => {
    if (index === 0)
      return respond(functionCall("search_history", { query: "statuses", limit: 5 }, "search"));
    if (index === 1) {
      const found = toolOutput(request, "search") as {
        matches: readonly { offset: number }[];
      };
      return respond(
        functionCall("submit_assessment", {
          executionId: turnOf(request).unresolvedWrites[0]?.executionId,
          outcome: "done",
          explanation:
            "The save step's own POST on the site's note route returned 201, and the page showed no error after it.",
          evidence: found.matches.map((match) => `history:${match.offset}`),
        }),
      );
    }
    return respond(message("Assessed."));
  });
  const review = reviewHost(reviewer.provider);
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/save.ts"), "save"),
        minter("finish_build", publication("save_1")),
      ][index] ?? respond(message("Published.")),
    {
      reviewAndExecute: allowedStep(() =>
        Effect.succeed({
          executionId: "save_1",
          status: "completed",
          effect: "possible",
          resultRef: "save_result",
          observations: {
            page: "Note saved.",
            stateChangingRequests: [
              {
                method: "POST",
                origin: "https://notes.example",
                path: "/notes",
                resourceType: "fetch",
                count: 1,
                statuses: [201],
                unanswered: 0,
              },
            ],
          },
        }),
      ),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );
  const outcome = await f.run();

  expect(outcome.build).toBe("published");
  expect(outcome.writes).toEqual([
    expect.objectContaining({
      status: "applied",
      assessment: expect.objectContaining({ outcome: "done" }),
    }),
  ]);
  // The step's listed status reached the reviewer through the minter's history.
  expect(review.recorded[0]?.evidence.length).toBeGreaterThan(0);
  const instructions = instructionsOf(reviewer.requests[0]);
  expect(instructions).toContain(
    "or the write's commit request: in the step that clicked the final commit control, a request to the site's own origin on the route the session's commit used, listed in that step's stateChangingRequests with a 2xx or 3xx status, and no error after it in its readable response or on the page.",
  );
  // A request the site queued counts, a 200 whose body reports an error is a failed commit, and a
  // commit step with no request settles nothing by itself.
  expect(instructions).toContain(
    "counts only when the step's result shows that body held none. A 200 whose body reports an error, as GraphQL can, does not count as done, and is not_done only when it meets the not_done bar below. A 202, or a 2xx whose body says the work is queued, counts too.",
  );
  expect(instructions).toContain(
    "or a commit step with no commit request recorded, which a websocket or GET commit can explain.",
  );
});

// Fails when a reviewer outage holds the build or invents an outcome for the write.
it("leaves a write unresolved through a reviewer outage, and the build publishes", async () => {
  const reviewer = scriptedReviewer(() => {
    throw new Error("Synthetic provider outage");
  });
  const review = reviewHost(reviewer.provider, ["20 millis"]);
  const f = await fixture(
    (_request, index) =>
      [
        minter("execute", step("src/book.ts"), "book"),
        minter("finish_build", publication("booking_1")),
      ][index] ?? respond(message("Published.")),
    {
      reviewAndExecute: allowedStep(() =>
        Effect.succeed({
          executionId: "booking_1",
          status: "completed",
          effect: "possible",
          confirmation: "message",
          resultRef: "booking_result",
          observations: { page: "Table booked." },
        }),
      ),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );
  const outcome = await f.run();

  expect(outcome.build).toBe("published");
  expect(outcome.writes).toEqual([
    { write: expect.objectContaining({ executionId: "booking_1" }), status: "may_have_applied" },
  ]);
  expect(review.recorded).toEqual([]);
  expect(reviewer.requests.length).toBeGreaterThan(0);
  // The final turn at finish_build ran and failed too; the write stays unresolved in the
  // reviewer's saved state for a host to report.
  expect(review.saved.at(-1)).toMatchObject({ finishRequested: true, assessments: [] });
});

// Fails when the reviewer runs a turn per event, or two turns at once, instead of one turn at a
// time with the events that arrived during a turn coalesced into the next.
it("coalesces the events that arrive during a turn into the next turn", async () => {
  const firstStarted = Promise.withResolvers<void>();
  const firstTurn = Promise.withResolvers<void>();
  const secondTurn = Promise.withResolvers<void>();
  let running = 0;
  let overlapped = false;
  const turns: (readonly unknown[])[] = [];
  const reviewer = scriptedReviewer(async (request) => {
    const turn = turnOf(request) as unknown as { readonly events: readonly unknown[] };
    running++;
    if (running > 1) overlapped = true;
    turns.push(turn.events);
    if (turns.length === 1) {
      firstStarted.resolve();
      await firstTurn.promise;
    } else secondTurn.resolve();
    running--;
    return respond(message("Waiting for a readback."));
  });
  const review = reviewHost(reviewer.provider);
  const f = await fixture(
    async (_request, index) => {
      if (index === 0) return minter("execute", step("src/add-to-cart.ts"), "cart");
      if (index === 1) {
        await firstStarted.promise;
        return minter("execute", step("src/save-draft.ts"), "draft");
      }
      if (index === 2) return minter("execute", step("src/read-cart.ts"), "read");
      if (index === 3) {
        firstTurn.resolve();
        await secondTurn.promise;
      }
      return respond(message("Stopped."));
    },
    {
      reviewAndExecute: allowedStep(
        (entrypoint) =>
          Effect.succeed({
            executionId: entrypoint.replace(/\W/gu, "_"),
            status: "completed",
            effect: "possible",
            resultRef: `${entrypoint}_result`,
            observations: { page: "Done." },
          }),
        (entrypoint) => (entrypoint === "src/read-cart.ts" ? "read" : "write"),
      ),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );
  await f.run();

  expect(overlapped).toBe(false);
  expect(turns.map((events) => events.length)).toEqual([1, 2]);
  expect(turns[1]).toEqual([
    expect.objectContaining({ kind: "write" }),
    expect.objectContaining({ kind: "execution", action: "read" }),
  ]);
});

// Fails when the minter's history from before a compaction lives only in the attempt's memory: a
// takeover restores the run state, which starts at the compaction, and the confirmation is gone.
it("finds a confirmation from before a compaction after a takeover", async () => {
  /** The host's durable archive, which outlives the attempt. */
  const archived: AgentInputItem[] = [];
  const historyArchive: MinterHistoryArchive = {
    append: (offset, items) =>
      Effect.sync(() => {
        archived.splice(offset, items.length, ...structuredClone(items));
      }),
    length: Effect.sync(() => archived.length),
    read: (offset, limit) =>
      Effect.sync(() => structuredClone(archived.slice(offset, offset + limit))),
  };
  /** The host's checkpoints: each saved before a model call, as a recovery store does. */
  const checkpoints: { agent: MintAgentSnapshot; harness: MintHarnessSnapshot }[] = [];
  const recoveryFactory: MintRecoveryFactory = (store) =>
    Effect.succeed({
      model: (state, counters, invoke) =>
        store
          .save({ version: 1, sdkVersion: "0.18.0", sdkState: state(), ...counters, tools: [] })
          .pipe(Effect.zipRight(invoke)),
      tool: (_call, invoke) => invoke,
    });
  const minterRequests: ModelRequest[] = [];
  const minterProvider: ModelProvider = {
    getModel: () => ({
      getResponse: async (request) => {
        minterRequests.push(request);
        const index = minterRequests.length - 1;
        if (index === 0) return minter("execute", step("src/book.ts"), "book");
        // The provider compacts the context; the next segment starts at its item.
        if (index === 1)
          return respond(
            { type: "compaction", id: "cmp_synthetic", encrypted_content: "synthetic-summary" },
            functionCall(
              "execute",
              { ...step("src/notes.ts", "explore"), target: "pureFiles", intent: "Check notes" },
              "notes",
            ),
          );
        // The worker is lost after the new segment's checkpoint.
        if (index === 2) throw new Error("Synthetic worker loss");
        if (index === 3) return minter("finish_build", publication("booking_1"));
        return respond(message("Published."));
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  };
  const minterModel = () =>
    makeOpenAIMinter(minterProvider, "medium", { segmentTurns: 2 }, { recoveryFactory });
  const reviewer = scriptedReviewer((request) => {
    const turn = turnOf(request);
    if (!turn.final) return respond(message("No assessment yet."));
    const items = Array.isArray(request.input) ? request.input : [];
    if (!items.some((item) => item.type === "function_call_result"))
      return respond(functionCall("search_history", { query: "SYN-1042", limit: 5 }, "search"));
    if (!items.some((item) => item.type === "function_call_result" && item.callId === "assess")) {
      const found = toolOutput(request, "search") as { matches: readonly { offset: number }[] };
      return respond(
        functionCall(
          "submit_assessment",
          {
            executionId: turn.unresolvedWrites[0]?.executionId,
            outcome: found.matches.length > 0 ? "done" : "unknown",
            explanation:
              found.matches.length > 0
                ? "The booking step's result shows the confirmation number."
                : "No confirmation is in the history.",
            evidence: found.matches.map((match) => `history:${match.offset}`),
          },
          "assess",
        ),
      );
    }
    return respond(message("Assessed."));
  });
  const review = reviewHost(reviewer.provider);
  const steps = allowedStep(
    (entrypoint) =>
      Effect.succeed(
        entrypoint === "src/book.ts"
          ? {
              executionId: "booking_1",
              status: "completed",
              effect: "possible",
              resultRef: "booking_result",
              observations: { page: "Table booked. Confirmation number SYN-1042." },
            }
          : {
              executionId: "notes_1",
              status: "completed",
              effect: "not_sent",
              observations: { notes: "none" },
            },
      ),
    (entrypoint) => (entrypoint === "src/book.ts" ? "write" : "read"),
  );
  const agentRecovery = {
    save: (agent: MintAgentSnapshot, harness: MintHarnessSnapshot) =>
      Effect.sync(() => {
        checkpoints.push({ agent, harness });
      }),
  };
  const first = await fixture(
    () => respond(message("Unused.")),
    {
      model: minterModel(),
      reviewAndExecute: steps,
      agentRecovery,
      outcomeReview: { ...review.host, historyArchive },
    },
    { effect: "write" },
  );
  await first.run().catch(() => undefined);
  expect(minterRequests).toHaveLength(3);

  // A new worker takes over from the last checkpoint, with the reviewer's saved state.
  const checkpoint = checkpoints.at(-1);
  const reviewState = review.saved.at(-1);
  if (checkpoint === undefined || reviewState === undefined) throw new Error("No checkpoint");
  const second = await fixture(
    () => respond(message("Unused.")),
    {
      model: minterModel(),
      reviewAndExecute: steps,
      agentRecovery: { ...agentRecovery, initial: checkpoint },
      outcomeReview: {
        ...review.host,
        historyArchive,
        initial: reviewState,
      },
    },
    { effect: "write" },
  );
  const outcome = await second.run();

  expect(outcome.build).toBe("published");
  // The restored run state starts at the compaction: the confirmation is not in it.
  expect(JSON.stringify(minterRequests[3]?.input)).not.toContain("SYN-1042");
  expect(outcome.writes).toEqual([
    expect.objectContaining({
      status: "applied",
      assessment: expect.objectContaining({ outcome: "done" }),
    }),
  ]);
});

// Fails when a range the archive could not store shifts every later offset after a takeover, or
// reads as if nothing were missing.
it("marks history the archive could not store as a gap after a takeover, keeping offsets while it still fails", async () => {
  /** The host's durable archive, which outlives the attempt and fails to store throughout. */
  const archived: AgentInputItem[] = [];
  const historyArchive: MinterHistoryArchive = {
    append: () => Effect.fail(new MintFailure({ code: "Unavailable" })),
    length: Effect.sync(() => archived.length),
    read: (offset, limit) =>
      Effect.sync(() => structuredClone(archived.slice(offset, offset + limit))),
  };
  /** The host's checkpoints: each saved before a model call, as a recovery store does. */
  const checkpoints: { agent: MintAgentSnapshot; harness: MintHarnessSnapshot }[] = [];
  const recoveryFactory: MintRecoveryFactory = (store) =>
    Effect.succeed({
      model: (state, counters, invoke) =>
        store
          .save({ version: 1, sdkVersion: "0.18.0", sdkState: state(), ...counters, tools: [] })
          .pipe(Effect.zipRight(invoke)),
      tool: (_call, invoke) => invoke,
    });
  const minterRequests: ModelRequest[] = [];
  const minterProvider: ModelProvider = {
    getModel: () => ({
      getResponse: async (request) => {
        minterRequests.push(request);
        const index = minterRequests.length - 1;
        if (index === 0) return minter("execute", step("src/book.ts"), "book");
        // The provider compacts the context; the next segment starts at its item.
        if (index === 1)
          return respond(
            { type: "compaction", id: "cmp_synthetic", encrypted_content: "synthetic-summary" },
            functionCall(
              "execute",
              { ...step("src/notes.ts", "explore"), target: "pureFiles", intent: "Check notes" },
              "notes",
            ),
          );
        // The worker is lost after the new segment's checkpoint.
        if (index === 2) throw new Error("Synthetic worker loss");
        // After the takeover the provider compacts again, and a final text starts a new segment.
        if (index === 3)
          return respond(
            { type: "compaction", id: "cmp_synthetic_2", encrypted_content: "synthetic-summary" },
            functionCall(
              "execute",
              { ...step("src/notes.ts", "explore"), target: "pureFiles", intent: "Check notes" },
              "notes_again",
            ),
          );
        if (index === 4) return respond(message("Notes checked."));
        if (index === 5) return minter("finish_build", publication("booking_1"));
        return respond(message("Published."));
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  };
  const minterModel = () =>
    makeOpenAIMinter(minterProvider, "medium", { segmentTurns: 2 }, { recoveryFactory });
  const reviewer = scriptedReviewer((request) => {
    const turn = turnOf(request);
    if (!turn.final) return respond(message("No assessment yet."));
    const items = Array.isArray(request.input) ? request.input : [];
    if (!items.some((item) => item.type === "function_call_result"))
      return respond(
        functionCall("search_history", { query: "[compaction:", limit: 5 }, "compaction"),
        functionCall("search_history", { query: "SYN-1042", limit: 5 }, "search"),
        functionCall("read_history", { offset: 0, limit: 2 }, "start"),
      );
    if (!items.some((item) => item.type === "function_call_result" && item.callId === "assess"))
      return respond(
        functionCall(
          "submit_assessment",
          {
            executionId: turn.unresolvedWrites[0]?.executionId,
            outcome: "unknown",
            explanation: "The booking's result is in a part of the history the host lost.",
            evidence: ["history:0"],
          },
          "assess",
        ),
      );
    return respond(message("Assessed."));
  });
  const review = reviewHost(reviewer.provider);
  const steps = allowedStep(
    (entrypoint) =>
      Effect.succeed(
        entrypoint === "src/book.ts"
          ? {
              executionId: "booking_1",
              status: "completed",
              effect: "possible",
              resultRef: "booking_result",
              observations: { page: "Table booked. Confirmation number SYN-1042." },
            }
          : {
              executionId: "notes_1",
              status: "completed",
              effect: "not_sent",
              observations: { notes: "none" },
            },
      ),
    (entrypoint) => (entrypoint === "src/book.ts" ? "write" : "read"),
  );
  const agentRecovery = {
    save: (agent: MintAgentSnapshot, harness: MintHarnessSnapshot) =>
      Effect.sync(() => {
        checkpoints.push({ agent, harness });
      }),
  };
  const first = await fixture(
    () => respond(message("Unused.")),
    {
      model: minterModel(),
      reviewAndExecute: steps,
      agentRecovery,
      outcomeReview: { ...review.host, historyArchive },
    },
    { effect: "write" },
  );
  await first.run().catch(() => undefined);
  expect(minterRequests).toHaveLength(3);

  // A new worker takes over from the last checkpoint, with the reviewer's saved state; the
  // range the first attempt could not store is lost with it, and storing still fails.
  const checkpoint = checkpoints.at(-1);
  const reviewState = review.saved.at(-1);
  if (checkpoint === undefined || reviewState === undefined) throw new Error("No checkpoint");
  const second = await fixture(
    () => respond(message("Unused.")),
    {
      model: minterModel(),
      reviewAndExecute: steps,
      agentRecovery: { ...agentRecovery, initial: checkpoint },
      outcomeReview: {
        ...review.host,
        historyArchive,
        initial: reviewState,
      },
    },
    { effect: "write" },
  );
  const outcome = await second.run();

  expect(outcome.build).toBe("published");
  // The restored run state starts at the compaction, at the checkpoint's history offset.
  const start = checkpoint.agent.historyOffset ?? 0;
  expect(start).toBeGreaterThan(0);
  const final = reviewer.requests.at(-2) as ModelRequest;
  const offsets = (callId: string) =>
    (toolOutput(final, callId) as { matches: readonly { offset: number }[] }).matches.map(
      (match) => match.offset,
    );
  const compactions = offsets("compaction");
  expect(compactions).toHaveLength(2);
  expect(compactions[0]).toBe(start);
  // The second compaction's range is only buffered, and still reads at its own offsets.
  expect(compactions[1]).toBeGreaterThan(start);
  expect(offsets("search")).toEqual([]);
  const read = toolOutput(final, "start") as {
    total: number;
    items: readonly { offset: number; text: string }[];
  };
  expect(read.items.map((item) => item.offset)).toEqual([0, 1]);
  for (const item of read.items) expect(item.text).toContain("history gap");
  expect(outcome.diagnostics.some((entry) => entry.includes("history_archive_gap"))).toBe(true);
});

/**
 * A recovery store as a host keeps one: a checkpoint before each model call and around each tool
 * call. Restored from `initial`, it replays the saved response and rejoins a tool call that
 * started but never returned through the host's `recoverTool`.
 */
const recoveryStore = () => {
  const checkpoints: { agent: MintAgentSnapshot; harness: MintHarnessSnapshot }[] = [];
  const factory =
    (initial?: MintAgentSnapshot): MintRecoveryFactory =>
    (store) =>
      Effect.sync(() => {
        let replay = initial?.response;
        let current: MintAgentSnapshot | undefined = initial;
        const persist = (next: MintAgentSnapshot) =>
          Effect.suspend(() => {
            current = next;
            return store.save(next);
          });
        const tools = () => current?.tools ?? [];
        return {
          model: (state, counters, invoke) =>
            Effect.gen(function* () {
              if (replay !== undefined) {
                const response = replay as ModelResponse;
                replay = undefined;
                return response;
              }
              const saved: MintAgentSnapshot = {
                version: 1,
                sdkVersion: "0.18.0",
                sdkState: state(),
                ...counters,
                tools: [],
              };
              yield* persist(saved);
              const response = yield* invoke;
              yield* persist({ ...saved, response });
              return response;
            }),
          tool: (call, invoke) =>
            Effect.gen(function* () {
              const prior = tools().find((entry) => entry.callId === call.callId);
              const returned = (result: unknown) =>
                persist({
                  ...(current as MintAgentSnapshot),
                  tools: [
                    ...tools().filter((entry) => entry.callId !== call.callId),
                    { ...call, state: "returned", result },
                  ],
                }).pipe(Effect.as(result));
              if (prior?.state === "returned") return prior.result;
              if (prior?.state === "started") {
                const recovered = yield* store.recoverTool?.(call) ?? Effect.succeed(undefined);
                if (recovered === undefined)
                  return yield* Effect.fail(new MintFailure({ code: "Unavailable" }));
                return yield* returned(recovered.result);
              }
              yield* persist({
                ...(current as MintAgentSnapshot),
                tools: [...tools(), { ...call, state: "started" }],
              });
              return yield* returned(yield* invoke);
            }),
        };
      });
  return {
    checkpoints,
    factory,
    agentRecovery: {
      save: (agent: MintAgentSnapshot, harness: MintHarnessSnapshot) =>
        Effect.sync(() => {
          checkpoints.push({ agent, harness });
        }),
    },
  };
};

/** A minter on `provider` whose recovery is `store`'s, restored from `initial` when given. */
const recoverableMinter = (
  provider: ModelProvider,
  store: ReturnType<typeof recoveryStore>,
  initial?: MintAgentSnapshot,
) => makeOpenAIMinter(provider, "medium", {}, { recoveryFactory: store.factory(initial) });

/** A scripted minter model that answers with `respond`, by its request index. */
const scriptedMinter = (respondTo: (index: number) => ModelResponse | Promise<ModelResponse>) => {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    getModel: () => ({
      getResponse: async (request) => {
        requests.push(request);
        return respondTo(requests.length - 1);
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  };
  return { provider, requests };
};

/** A booking whose result the host's journal holds, labelled a write by Guardian. */
const bookingEvidence: ExecutionEvidence = {
  executionId: "booking_1",
  status: "completed",
  effect: "possible",
  resultRef: "booking_result",
  observations: { page: "Table booked." },
  review: {
    reviewId: "review_src/book.ts",
    outcome: "allow",
    rationale: "Synthetic review",
    action: "write",
  },
};

// Fails when a write recovered after a takeover is tracked without its entrypoint: its result was
// never checkpointed, and the restored minter's repeat of the same step runs it again.
it("refuses a repeat of a write whose result a takeover recovered", async () => {
  const store = recoveryStore();
  let dispatched = 0;
  const minterModel = scriptedMinter((index) =>
    index === 0
      ? minter("execute", step("src/book.ts"), "first")
      : index === 1
        ? minter("execute", step("src/book.ts"), "again")
        : respond(message("Stopped.")),
  );
  const stopped = new AbortController();
  const first = await fixture(
    () => respond(message("Unused.")),
    {
      model: recoverableMinter(minterModel.provider, store),
      // The booking goes out, and the worker is lost before its result is checkpointed.
      reviewAndExecute: allowedStep(() =>
        Effect.suspend(() => {
          dispatched++;
          return Effect.never;
        }),
      ),
      agentRecovery: store.agentRecovery,
      outcomeReview: reviewHost(scriptedReviewer(() => respond(message("Waiting."))).provider).host,
    },
    { effect: "write" },
  );
  const lost = first.run(stopped.signal).catch(() => undefined);
  await expect.poll(() => dispatched).toBe(1);

  const checkpoint = store.checkpoints.at(-1);
  if (checkpoint === undefined) throw new Error("No checkpoint");
  const second = await fixture(
    () => respond(message("Unused.")),
    {
      model: recoverableMinter(minterModel.provider, store, checkpoint.agent),
      reviewAndExecute: allowedStep(() =>
        Effect.sync(() => {
          dispatched++;
          return bookingEvidence;
        }),
      ),
      agentRecovery: {
        ...store.agentRecovery,
        initial: checkpoint,
        // The host's journal holds the booking's result.
        recoverTool: () =>
          Effect.succeed({ execution: { purpose: "act", evidence: bookingEvidence } }),
      },
      outcomeReview: reviewHost(scriptedReviewer(() => respond(message("Waiting."))).provider).host,
    },
    { effect: "write" },
  );
  const outcome = await second.run();
  stopped.abort();
  await lost;

  expect(dispatched).toBe(1);
  expect(toolOutput(minterModel.requests.at(-1) as ModelRequest, "again")).toMatchObject({
    status: "unsupported",
  });
  expect(outcome.writes).toEqual([
    expect.objectContaining({
      write: expect.objectContaining({ executionId: "booking_1", entrypoint: "src/book.ts" }),
    }),
  ]);
});

// Fails when a takeover that recovers a step on one of the caller's other example inputs forgets
// that example's session: the restored minter's next step on the caller's own input then runs while
// that example's write is uncertain.
it("holds the caller's input after a takeover recovers another example's uncertain write", async () => {
  const store = recoveryStore();
  let dispatched = 0;
  const minterModel = scriptedMinter((index) =>
    index === 0
      ? minter("execute", step("src/open.ts"), "own")
      : index === 1
        ? minter("execute", { ...step("src/book.ts"), example: 1 }, "first")
        : index === 2
          ? minter("execute", step("src/commit.ts"), "again")
          : respond(message("Stopped.")),
  );
  const otherExamples = { claim: () => Effect.void, settled: Effect.succeed(true) };
  const request = { effect: "write" as const, otherExampleInputs: [{ party: 4 }] };
  const stopped = new AbortController();
  const first = await fixture(
    () => respond(message("Unused.")),
    {
      model: recoverableMinter(minterModel.provider, store),
      // The caller's own session sends nothing; example 1's booking goes out, and the worker is
      // lost before its result is checkpointed.
      reviewAndExecute: allowedStep((entrypoint) =>
        Effect.suspend(() => {
          dispatched++;
          return entrypoint === "src/open.ts"
            ? Effect.succeed({
                executionId: "open_1",
                status: "completed" as const,
                effect: "not_sent" as const,
                observations: "Opened the form",
              })
            : Effect.never;
        }),
      ),
      agentRecovery: store.agentRecovery,
      otherExamples,
    },
    request,
  );
  const lost = first.run(stopped.signal).catch(() => undefined);
  await expect.poll(() => dispatched).toBe(2);

  const checkpoint = store.checkpoints.at(-1);
  if (checkpoint === undefined) throw new Error("No checkpoint");
  const second = await fixture(
    () => respond(message("Unused.")),
    {
      model: recoverableMinter(minterModel.provider, store, checkpoint.agent),
      reviewAndExecute: allowedStep(() =>
        Effect.sync(() => {
          dispatched++;
          return bookingEvidence;
        }),
      ),
      agentRecovery: {
        ...store.agentRecovery,
        initial: checkpoint,
        // The host's journal holds the booking's result, not yet confirmed.
        recoverTool: () =>
          Effect.succeed({ execution: { purpose: "act", evidence: bookingEvidence } }),
      },
      otherExamples,
    },
    request,
  );
  await second.run();
  stopped.abort();
  await lost;

  expect(dispatched).toBe(2);
  expect(toolOutput(minterModel.requests.at(-1) as ModelRequest, "again")).toMatchObject({
    status: "unsupported",
  });
});

// Fails when only the reviewer's own best-effort save tracks a write: that save failed, so after a
// takeover the write is untracked and its repeat runs.
it("tracks a write across a takeover when the reviewer's save failed", async () => {
  const store = recoveryStore();
  let dispatched = 0;
  let takenOver = false;
  const minterModel = scriptedMinter(async (index) => {
    if (index === 0) return minter("execute", step("src/book.ts"), "first");
    // The worker is lost while it waits for its next model response.
    if (!takenOver) return new Promise<never>(() => undefined);
    if (index <= 2) return minter("execute", step("src/book.ts"), "again");
    return respond(message("Stopped."));
  });
  const failingReview = () => {
    const review = reviewHost(scriptedReviewer(() => respond(message("Waiting."))).provider);
    return {
      ...review.host,
      save: () => Effect.fail(new MintFailure({ code: "Unavailable" })),
    } satisfies OutcomeReviewHost;
  };
  const book = allowedStep(() =>
    Effect.sync(() => {
      dispatched++;
      return bookingEvidence;
    }),
  );
  const stopped = new AbortController();
  const first = await fixture(
    () => respond(message("Unused.")),
    {
      model: recoverableMinter(minterModel.provider, store),
      reviewAndExecute: book,
      agentRecovery: store.agentRecovery,
      outcomeReview: failingReview(),
    },
    { effect: "write" },
  );
  const lost = first.run(stopped.signal).catch(() => undefined);
  await expect.poll(() => minterModel.requests.length).toBe(2);

  takenOver = true;
  const checkpoint = store.checkpoints.at(-1);
  if (checkpoint === undefined) throw new Error("No checkpoint");
  const second = await fixture(
    () => respond(message("Unused.")),
    {
      model: recoverableMinter(minterModel.provider, store, checkpoint.agent),
      reviewAndExecute: book,
      agentRecovery: { ...store.agentRecovery, initial: checkpoint },
      outcomeReview: failingReview(),
    },
    { effect: "write" },
  );
  const outcome = await second.run();
  stopped.abort();
  await lost;

  expect(dispatched).toBe(1);
  expect(outcome.writes).toEqual([
    expect.objectContaining({
      write: expect.objectContaining({ executionId: "booking_1" }),
      status: "may_have_applied",
    }),
  ]);
});

const bookingPath = {
  steps: [
    { commit: "save-details", does: "Saves the guest's details" },
    { commit: "confirm-booking", does: "Confirms the table" },
  ],
  ends: "The confirmed booking",
};

/**
 * A booking the site confirmed while its script still waited for the last step: the write's step
 * fails, a read step reads the booking back, and `confirm-booking` was never entered. The reviewer
 * answers `requestedResult` as given on every assessment.
 */
const earlyResult = async (
  minterTurns: readonly ModelResponse[],
  options: {
    readonly requestedResult?: boolean;
    readonly host?: boolean;
    readonly readBack?: boolean;
    /** What each turn's assessments cite. */
    readonly evidence?: readonly string[];
    /** Assessed again in the same turn, answering this. */
    readonly again?: boolean | null;
    /** Runs before each reviewer turn answers, with its message. */
    readonly beforeTurn?: (heard: string, index: number) => Promise<void>;
    readonly bookStatus?: "completed" | "failed";
    readonly retryDelays?: OutcomeReviewHost["retryDelays"];
    readonly turnTimeout?: OutcomeReviewerModelOptions["turnTimeout"];
    /** Runs while Guardian reviews a step, before its dispatch fence. */
    readonly reviewing?: (
      entrypoint: string,
      review: ReturnType<typeof reviewHost>,
    ) => Promise<void>;
    readonly onPublish?: () => void;
  } = {},
) => {
  const { requestedResult = true, host = true, readBack = true } = options;
  const { evidence = ["execution:read_1"], bookStatus = "failed", reviewing } = options;
  const ran: string[] = [];
  const reviewer = scriptedReviewer(async (request, index) => {
    const items = Array.isArray(request.input) ? request.input : [];
    const turnAt = items.findLastIndex((item) => "role" in item && item.role === "user");
    const answered = items.slice(turnAt).filter((item) => item.type === "function_call_result");
    if (answered.length === 0) await options.beforeTurn?.(JSON.stringify(items[turnAt]), index);
    if (answered.length > (options.again === undefined ? 0 : 1))
      return respond(message("Assessed."));
    return respond(
      functionCall(
        "submit_assessment",
        {
          executionId: "book_1",
          outcome: "done",
          explanation: "The site shows the booking.",
          evidence,
          requestedResult: answered.length === 0 ? requestedResult : options.again,
        },
        `assess_${index}`,
      ),
    );
  });
  const review = reviewHost(reviewer.provider, options.retryDelays, options.turnTimeout);
  const published: string[] = [];
  const dispatch = allowedStep(
    (entrypoint) =>
      Effect.sync(() => {
        ran.push(entrypoint);
        const left = { writePathRemaining: ["confirm-booking"], observations: {} };
        if (entrypoint === "src/book.ts")
          return { executionId: "book_1", status: bookStatus, effect: "possible", ...left };
        if (entrypoint === "src/confirm.ts")
          return {
            executionId: "confirm_1",
            status: "completed",
            effect: "verified",
            confirmation: "message",
            resultRef: "confirm_result",
            observations: {},
          };
        if (entrypoint.startsWith("src/look"))
          return { executionId: entrypoint, status: "completed", effect: "not_sent", ...left };
        return {
          executionId: "read_1",
          status: "completed",
          effect: "verified",
          ...(readBack ? { confirmation: "readback" as const } : {}),
          resultRef: "read_result",
          ...left,
        };
      }),
    (entrypoint) => (/read|look/u.test(entrypoint) ? "read" : "write"),
  );
  const f = await fixture(
    (_request, index) => minterTurns[index] ?? respond(message("Stopping.")),
    {
      reviewAndExecute: (submitted, beforeDispatch) =>
        Effect.promise(async () => {
          if (submitted.purpose !== "command") await reviewing?.(submitted.entrypoint, review);
        }).pipe(Effect.zipRight(dispatch(submitted, beforeDispatch))),
      publish: (submitted) =>
        Effect.suspend(() => {
          published.push(submitted.executionId);
          options.onPublish?.();
          return Effect.fail(
            new MintFailure({ code: "PublicationUnavailable", reason: "write_path_unfinished" }),
          );
        }),
      outcomeReview: { ...review.host, ...(host ? { publishesRequestedResult: true } : {}) },
    },
    { effect: "write" },
  );
  const outcome = await f.run();
  return { outcome, ran, review, reviewer, published, requests: f.requests };
};
const bookThenRead = [
  minter("execute", { ...step("src/book.ts"), writePath: bookingPath }, "book"),
  minter("execute", step("src/read.ts"), "read"),
];
const confirmAgain = minter("execute", step("src/confirm.ts"), "confirm");
const giveUp = (id: string) =>
  minter(
    "report_blocked",
    {
      reason: "site_lacks_capability",
      explanation: "The site never showed its last screen.",
    },
    id,
  );
const heard = (requests: readonly ModelRequest[]) => JSON.stringify(requests.at(-1)?.input);

it("refuses a later act step once a read-back proved the requested result", async () => {
  const { ran, review, requests } = await earlyResult([...bookThenRead, confirmAgain]);

  expect(review.recorded.at(-1)).toMatchObject({ outcome: "done", requestedResult: true });
  expect(ran).toEqual(["src/book.ts", "src/read.ts"]);
  expect(heard(requests)).toContain("never send it again");
});

it("sends the first report after a verified result back once, by one rule", async () => {
  const { outcome, ran, requests } = await earlyResult([
    ...bookThenRead,
    giveUp("first"),
    giveUp("second"),
  ]);

  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_lacks_capability" },
  });
  expect(ran).toEqual(["src/book.ts", "src/read.ts"]);
  expect(heard(requests)).toContain("result_verified");
  expect(heard(requests)).not.toContain("owner_not_asked");
});

it("sends a report back once whether or not a host refusal stands", async () => {
  const { requests } = await earlyResult([
    ...bookThenRead,
    minter("finish_build", publication("read_1")),
    giveUp("first"),
    giveUp("second"),
  ]);

  expect(requests).toHaveLength(5);
  expect(heard(requests)).toContain("result_verified");
});

it("lets publication see the reviewer's finding before the host decides", async () => {
  const { published, review } = await earlyResult([
    ...bookThenRead,
    minter("finish_build", publication("read_1")),
  ]);

  expect(published).toEqual(["read_1"]);
  expect(review.recorded.at(-1)).toMatchObject({ requestedResult: true });
});

it.each([
  { name: "the reviewer finds only an earlier save", options: { requestedResult: false } },
  { name: "no step read the result back", options: { readBack: false } },
  { name: "the review cites no read-back", options: { evidence: ["execution:book_1"] } },
  { name: "the host doesn't publish on the finding", options: { host: false } },
])("keeps the session open when $name", async ({ options }) => {
  const { ran, review, requests } = await earlyResult([...bookThenRead, confirmAgain], options);

  expect(review.recorded.length).toBeGreaterThan(0);
  expect(review.recorded.every(({ requestedResult }) => requestedResult === undefined)).toBe(true);
  expect(ran).toEqual(["src/book.ts", "src/read.ts", "src/confirm.ts"]);
  expect(heard(requests)).not.toContain("requested_result_verified");
});

// A request for two bookings: the first is read back while the second is still to be made.
it("tells the reviewer which steps are left, and makes the second change when one is", async () => {
  const heardTurns: string[] = [];
  const { ran, published } = await earlyResult(
    [...bookThenRead, confirmAgain, minter("finish_build", publication("confirm_1"))],
    {
      requestedResult: false,
      bookStatus: "completed",
      beforeTurn: async (turn) => void heardTurns.push(turn),
    },
  );

  expect(heardTurns.join("")).toContain('writePathRemaining\\":[\\"confirm-booking');
  expect(ran).toEqual(["src/book.ts", "src/read.ts", "src/confirm.ts"]);
  expect(published).toEqual(["confirm_1"]);
});

it("holds an act step until the reviewer ruled on the read-back, after a completed write too", async () => {
  const { ran } = await earlyResult([...bookThenRead, confirmAgain], {
    bookStatus: "completed",
    beforeTurn: () => new Promise((resolve) => setTimeout(resolve, 100)),
  });

  expect(ran).toEqual(["src/book.ts", "src/read.ts"]);
});

// The reviewer is down when the step is submitted, and finds the result while Guardian reviews it.
it("stops an act step at its dispatch fence once the result is verified during its review", async () => {
  let down = true;
  const { ran, requests, outcome } = await earlyResult([...bookThenRead, confirmAgain], {
    bookStatus: "completed",
    retryDelays: ["20 millis"],
    beforeTurn: async (turn) => {
      if (down && turn.includes("read_1")) throw new Error("Reviewer down");
    },
    reviewing: async (entrypoint, review) => {
      if (entrypoint !== "src/confirm.ts") return;
      down = false;
      await expect
        .poll(() => review.recorded.at(-1), { timeout: 5_000 })
        .toMatchObject({ requestedResult: true });
    },
  });

  expect(ran).toEqual(["src/book.ts", "src/read.ts"]);
  expect(heard(requests)).toContain("Nothing was executed.");
  expect(outcome.writes?.map(({ write }) => write.executionId)).toEqual(["book_1"]);
});

it.each(["read_1", "confirm_1"])(
  "publishes %s without waiting for a later write's review",
  async (named) => {
    let publishedAt = 0;
    let reviewedAt = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await earlyResult([...bookThenRead, confirmAgain, minter("finish_build", publication(named))], {
      requestedResult: false,
      bookStatus: "completed",
      beforeTurn: async (turn) => {
        if (!turn.includes("confirm_1")) return;
        await Promise.race([released, new Promise((resolve) => setTimeout(resolve, 2_000))]);
        reviewedAt = performance.now();
      },
      onPublish: () => {
        publishedAt = performance.now();
        release();
      },
    });

    expect(publishedAt).toBeGreaterThan(0);
    expect(reviewedAt === 0 || publishedAt < reviewedAt).toBe(true);
  },
);

it("keeps a verified result on a later done that answers null", async () => {
  const { review } = await earlyResult(bookThenRead, { again: null });

  const kept = review.recorded.filter(({ requestedResult }) => requestedResult === true);
  // Both answers of the turn that saw the read-back are recorded, and the second keeps the first's.
  expect(kept.map(({ version }) => version)).toEqual([3, 4]);
});

// A guard, not a changed behavior: an explicit false always dropped the finding.
it("withdraws a verified result on a later done that answers false", async () => {
  const { review } = await earlyResult(bookThenRead, { again: false });

  expect(review.recorded.map(({ requestedResult }) => requestedResult === true)).toEqual([
    false,
    false,
    true,
    false,
  ]);
});

// The reviewer hangs on the read-back: the first step waits out its turn, and no later step waits
// on the retries, which hang too.
it("holds only the first act step on a reviewer that hangs", async () => {
  const at = new Map<string, number>();
  const looks = ["src/look-1.ts", "src/look-2.ts", "src/look-3.ts"];
  await earlyResult(
    [...bookThenRead, ...looks.map((entrypoint) => minter("execute", step(entrypoint), entrypoint))],
    {
      retryDelays: ["1 millis"],
      turnTimeout: "1 second",
      beforeTurn: async (turn) => {
        if (turn.includes("read_1")) await new Promise(() => {});
      },
      reviewing: async (entrypoint) => void at.set(entrypoint, performance.now()),
    },
  );

  const [first = 0, , third = Number.POSITIVE_INFINITY] = looks.map((name) => at.get(name));
  expect(first - (at.get("src/read.ts") ?? 0)).toBeGreaterThan(900);
  expect(third - first).toBeLessThan(900);
});

it("sends a report back once after the write's own step confirmed it", async () => {
  const review = reviewHost(scriptedReviewer(() => respond(message("Assessed."))).provider);
  const turns = [
    minter("execute", step("src/submit-form.ts"), "submit"),
    giveUp("first"),
    giveUp("second"),
  ];
  const f = await fixture(
    (_request, index) => turns[index] ?? respond(message("Stopping.")),
    {
      reviewAndExecute: allowedStep(() =>
        Effect.succeed({
          executionId: "submit_1",
          status: "completed",
          effect: "verified",
          confirmation: "message",
          resultRef: "form_result",
          observations: { page: "Form received." },
        }),
      ),
      outcomeReview: review.host,
    },
    { effect: "write" },
  );

  expect(await f.run()).toMatchObject({ blocked: { reason: "site_lacks_capability" } });
  expect(f.requests).toHaveLength(turns.length);
  expect(heard(f.requests)).toContain("result_verified");
});
