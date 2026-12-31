import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Usage } from "@openai/agents";
import type { ModelProvider, ModelRequest, ModelResponse } from "@openai/agents";
import { Clock, Effect, Either, Schema } from "effect";
import { afterEach, expect, it } from "vitest";
import {
  MintFailure,
  type LiveTestBatch,
  type LiveTestBatchResult,
  type LiveTestHost,
  type MintDependencies,
  MintHarnessSnapshot,
  type PublicationDecision,
} from "../../src/mint/contracts.js";
import type { ReviewedLiveTestBatch } from "../../src/guardian/review.js";
import { publicationReviewReserveMs, type LiveTestOutcome } from "../../src/mint/live-tests.js";
import { makeOpenAIMinter } from "../../src/mint/openai.js";
import type { MintAgentSnapshot, MintRecoveryFactory } from "../../src/mint/recovery-contracts.js";
import { Deadline } from "../../src/runtime/deadline.js";
import type { FieldFill } from "../../src/runtime/output-lint.js";
import { validateAnswer } from "../../src/runtime/input-request.js";
import { resultHardCapBytes } from "../../src/mint/result-digest.js";
import { makeMintContinuationFixture, readAllow } from "../support/mint-fixtures.js";
import { portableJobSession, portableMintProjection } from "../support/portable-mint.js";

// A read signed out designs its own live test cases, runs them as batches and reads every result;
// publication review gets the host's own record of them. These drive the minter's live_tests tool
// through scripted model turns.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const fixture = makeMintContinuationFixture(cleanups, portableJobSession, makeOpenAIMinter);
const read = { effect: "read", siteOrigin: "https://shop.example.test" } as const;

const usage = () => new Usage({ requests: 1, inputTokens: 2, outputTokens: 1, totalTokens: 3 });
const call = (name: string, input: object, callId = name): ModelResponse => ({
  usage: usage(),
  output: [
    {
      type: "function_call",
      name,
      callId,
      arguments: JSON.stringify({ intent: `Synthetic ${name} purpose`, ...input }),
      status: "completed",
    },
  ],
});
const prose = (): ModelResponse => ({
  usage: usage(),
  output: [
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done." }],
    },
  ],
});
/** The JSON a tool call returned, as the next model request carries it. */
const resultOf = (request: ModelRequest | undefined, callId: string): Record<string, unknown> => {
  const input = request?.input;
  if (!Array.isArray(input)) throw new Error("Missing history");
  const item = input.find(
    (entry) => entry.type === "function_call_result" && entry.callId === callId,
  ) as { readonly output?: unknown } | undefined;
  const output = item?.output;
  const text =
    typeof output === "string"
      ? output
      : typeof output === "object" && output !== null && "text" in output
        ? String(output.text)
        : JSON.stringify(output);
  return JSON.parse(text) as Record<string, unknown>;
};

const example = {
  purpose: "example",
  target: "liveBrowser",
  entrypoint: "src/tool.ts",
  fixtureRefs: [],
  caseFilter: [],
  maxWorkers: 1,
  timeoutSeconds: 60,
};
const finish = {
  entrypoint: "src/tool.ts",
  executionId: "execution_one",
  metadata: { name: "search_catalog", description: "Search a synthetic catalog" },
  coverage: "The example searched one query.",
};
const plan = { action: "plan", entrypoint: "src/tool.ts", cases: null, maxWorkers: null };
const runAll = { action: "run", entrypoint: "src/tool.ts", cases: null, maxWorkers: 3 };

interface ToolSchemas {
  readonly input: unknown;
  readonly output: unknown;
}

/** A search tool's declared schemas, as the host reads them offline. */
const schemas = {
  input: {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string" },
      sort: { enum: ["relevance", "price_low", "price_high"] },
      in_stock: { type: "boolean" },
      cursor: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
  },
  output: {
    type: "object",
    required: ["results", "has_next_page", "next_cursor"],
    properties: {
      results: { type: "array", items: { type: "object" } },
      has_next_page: { type: "boolean" },
      next_cursor: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
  },
};

const cases = {
  cases: [
    { id: "repeat-1", purpose: "The example on a fresh browser.", input: { query: "lamp" }, expect: "result" },
    {
      id: "sort-price",
      purpose: "Sorting by price reorders the results.",
      input: { query: "lamp", sort: "price_low" },
      expect: "result",
    },
    { id: "nothing", purpose: "A query with no results.", input: { query: "zzqx" }, expect: "empty" },
    {
      id: "page-2",
      purpose: "Page two through the cursor page one returned.",
      input: { query: "lamp" },
      expect: "result",
      next_page: true,
    },
  ],
  notTested: [{ what: "A sort the site does not offer", reason: "Every sort is offered." }],
};

/**
 * `file` with `count` more cases that pass on the host's default results, so that a test about
 * failing cases still has at least 70% of its cases passing and its publication goes to review.
 */
const withPassing = <F extends { readonly cases: readonly object[] }>(file: F, count: number) => ({
  ...file,
  cases: [
    ...file.cases,
    ...Array.from({ length: count }, (_unused, index) => ({
      id: `also-${index + 1}`,
      purpose: "Another query returns its results.",
      input: { query: `also ${index + 1}` },
      expect: "result",
    })),
  ],
});

/** A host that runs each case through `outcomes`, recording each batch it was asked to run. */
/** Each case's outcome, the same for every batch or by the batch's index. */
type Outcomes =
  | Readonly<Record<string, LiveTestOutcome>>
  | ((batch: number) => Readonly<Record<string, LiveTestOutcome>>);

/**
 * A host that supports signed-in batches unless `signedInBatches` is false, and reads the tool's
 * schemas from `schemasNow` each time it reads them, `schemas` unless given.
 */
const liveTestHost = (
  outcomes: Outcomes,
  result?: LiveTestBatchResult,
  {
    signedInBatches = true,
    schemasNow = () => schemas,
    carriesPassedCases = false,
  }: {
    readonly signedInBatches?: boolean;
    readonly schemasNow?: () => ToolSchemas;
    readonly carriesPassedCases?: boolean;
  } = {},
) => {
  const batches: LiveTestBatch[] = [];
  const host: LiveTestHost = {
    maxWorkers: 3,
    ...(signedInBatches ? { signedInBatches: true as const } : {}),
    ...(carriesPassedCases ? { carriesPassedCases: true as const } : {}),
    schemas: () => Effect.sync(schemasNow),
    run: (batch) =>
      Effect.sync(() => {
        batches.push(batch);
        const now = typeof outcomes === "function" ? outcomes(batches.length - 1) : outcomes;
        return (
          result ?? {
            status: "ran" as const,
            reviewId: "review_batch",
            lanes: Math.min(batch.workers, batch.cases.length),
            cases: batch.cases.map((testCase, index) => ({
              id: testCase.id,
              outcome: now[testCase.id] ?? {
                status: "completed" as const,
                output: { results: [{ name: "Lamp" }], has_next_page: true, next_cursor: "c2" },
              },
              durationMs: 20_000,
              lane: index % batch.workers,
              // Each lane past the build's own browser opens new, so its first case runs cold.
              start: index > 0 && index < batch.workers ? ("cold" as const) : ("warm" as const),
            })),
          }
        );
      }),
  };
  return { host, batches };
};

const writeWorkspace = async (root: string, files: Readonly<Record<string, string>>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
};
const toolSource = "export default { name: 'search_catalog' };\n";

/** Publication requests and the host evidence each received. */
const publications = () => {
  const seen: { coverage: string; liveTests?: object; testedFields?: readonly FieldFill[] }[] = [];
  const publish: MintDependencies["publish"] = (request, _evidence, hostEvidence) =>
    Effect.sync(() => {
      seen.push({
        coverage: request.coverage,
        ...(hostEvidence?.liveTests === undefined ? {} : { liveTests: hostEvidence.liveTests }),
        ...(hostEvidence?.testedFields === undefined ? {} : { testedFields: hostEvidence.testedFields }),
      });
      return { publicationRef: "published_revision", diagnostics: [] };
    });
  return { seen, publish };
};

const completedExample: MintDependencies["reviewAndExecute"] = (_input, beforeDispatch) =>
  (beforeDispatch?.(readAllow) ?? Effect.void).pipe(
    Effect.as({
      executionId: "execution_one",
      status: "completed" as const,
      effect: "verified" as const,
      resultRef: "protected_result",
      observations: { results: 3 },
    }),
  );

it("runs the cases a read designed as one batch and hands publication the host's record", async () => {
  const { host, batches } = liveTestHost({
    "sort-price": {
      status: "failed",
      errorClass: "TimeoutError",
      message: "locator.click: Timeout 5000ms exceeded",
      frame: "src/tool.ts:12",
    },
    nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
  });
  const published = publications();
  const events: { name: string; details: unknown }[] = [];
  const emit = (name: string, details: unknown) =>
    Effect.sync(() => {
      events.push({ name, details });
    });
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 1) await writeWorkspace(root, { "test/cases.json": JSON.stringify(cases) });
      return (
        [
          call("live_tests", plan, "plan"),
          call("execute", example, "example"),
          call("live_tests", runAll, "run"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
      diagnostics: { emit, retainModelTranscript: emit },
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource });
  const outcome = await f.run();

  // The batch's diagnostic counts its passes as `passed`, a name no host masks as a password.
  const batch = events.find((event) => event.name === "mint.live_tests")?.details;
  expect(batch).toMatchObject({ cases: 4, passed: 3, fail: 1 });
  expect(batch).not.toHaveProperty("pass");

  // Before any case exists, the plan lists none; the host builds no checklist from the schemas.
  const planned = resultOf(f.requests[1], "plan");
  expect(planned["cases"]).toEqual([]);

  // The first passing example's receipt reminds the agent of its cases.
  const receipt = resultOf(f.requests[2], "example");
  expect(receipt["testPlan"]).toMatchObject({ plannedCases: 4 });

  // One batch, every case, with the next page's cursor fields (the string cursor, never the
  // boolean beside it), at most three at once.
  expect(batches).toHaveLength(1);
  expect(batches[0]?.workers).toBe(3);
  expect(batches[0]?.cases.map((testCase) => testCase.id)).toEqual([
    "repeat-1",
    "sort-price",
    "nothing",
    "page-2",
  ]);
  expect(batches[0]?.cases.find((testCase) => testCase.id === "page-2")?.nextPage).toEqual({
    inputField: "cursor",
    outputField: "next_cursor",
  });
  // A case that expects results or none fails on a refusal, so it runs no closest choice.
  expect(batches[0]?.cases.some((testCase) => testCase.picks !== undefined)).toBe(false);

  // The agent sees every result, a failure with the line that threw.
  const ran = resultOf(f.requests[3], "run");
  expect(ran["status"]).toBe("ran");
  expect(ran["cases"]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "repeat-1", purpose: "The example on a fresh browser.", status: "pass" }),
      expect.objectContaining({ id: "nothing", status: "pass", got: "empty" }),
      expect.objectContaining({
        id: "sort-price",
        status: "fail",
        errorClass: "TimeoutError",
        frame: "src/tool.ts:12",
      }),
    ]),
  );

  // One failing case of four never refuses publication by itself: 75% clears the 70% bar, and
  // the review reads the host's record.
  expect(outcome.build).toBe("published");
  expect(published.seen).toHaveLength(1);
  // The record lists each case with its purpose, input and verdict, and what was not tested.
  const record = published.seen[0]?.liveTests as {
    cases: { id: string; input: unknown; results: Record<string, unknown> }[];
    notTested: unknown;
  };
  expect(record.cases).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "sort-price",
        purpose: "Sorting by price reorders the results.",
        input: { query: "lamp", sort: "price_low" },
        results: { playwright: expect.objectContaining({ status: "fail" }) },
      }),
    ]),
  );
  expect(record.notTested).toEqual(cases.notTested);
  // Each result says how its browser started, and each version counts the cases that passed cold.
  expect(
    record.cases.map((entry) => (entry.results["playwright"] as { start?: string }).start).sort(),
  ).toEqual(["cold", "cold", "warm", "warm"]);
  expect((published.seen[0]?.liveTests as { versions: unknown[] }).versions).toEqual([
    expect.objectContaining({ version: "playwright", coldPasses: 1 }),
  ]);
  expect(published.seen[0]?.coverage).toContain(
    "4 cases. Playwright version (src/tool.ts): 3 pass, 1 fail, 0 inconclusive; 1 passed cold.",
  );
});

/*
 * A live test's result is tied to the code that ran, never to what a schema tells readers: an
 * edit of a description, a comment or the formatting keeps it current, on either version, so a
 * publication review that asks for a field's description costs no batch. A code change stales
 * every result, so the host runs every case again before the review. Ways this fails:
 * - a code change keeps an earlier result current, and no batch runs it again;
 * - a reworded description, a comment or a reflowed line stales every result and costs a batch.
 */
const describedTool = (description: string, extra = "") =>
  `import { Schema } from "effect";\nexport default { name: 'search_catalog', input: Schema.Struct({ query: Schema.String.annotations({ description: ${JSON.stringify(description)} }) }) };\n${extra}`;
it.each([
  ["a code change", `${describedTool("What to search for.")}export const edited = 1;\n`, "stale"],
  ["a reworded description", describedTool("The words to search the catalog for."), "pass"],
  ["a comment and a reflowed line", describedTool("What to search for.", "// edited\n").replace("{ name", "{\n  name"), "pass"],
])("judges results against the code that ran after %s", async (_edit, edited, status) => {
  const { host, batches } = liveTestHost({});
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      // The agent edits the source after the batch and publishes without running it again.
      if (index === 3) await writeWorkspace(root, { "src/tool.ts": edited });
      return (
        [
          call("execute", example, "example"),
          call("live_tests", runAll, "run"),
          call("execute", example, "again"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      repeatableRead: true,
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": describedTool("What to search for."),
    "test/cases.json": JSON.stringify(cases),
  });
  await f.run();
  const record = published.seen[0]?.liveTests as { cases: { results: { playwright: { status: string } } }[] };
  const statuses = record.cases.map((testCase) => testCase.results.playwright.status);
  expect(statuses).toHaveLength(4);
  expect(statuses).not.toContain("stale");
  expect(batches).toHaveLength(status === "stale" ? 2 : 1);
});

it("gives the example's review each judged batch, and whether its source is still the one it ran", async () => {
  const { host } = liveTestHost({
    nothing: { status: "completed", output: { results: [{ name: "Lamp" }], has_next_page: false, next_cursor: null } },
  });
  let batches: Effect.Effect<readonly ReviewedLiveTestBatch[]> | undefined;
  const binding: LiveTestHost = {
    ...host,
    bindBatches: (read) => {
      batches = read;
    },
  };
  // What the host's review of each example would put in its trusted context.
  const reviewed: (readonly ReviewedLiveTestBatch[])[] = [];
  const reviewAndExecute: MintDependencies["reviewAndExecute"] = (input, beforeDispatch) =>
    Effect.gen(function* () {
      reviewed.push(yield* batches ?? Effect.succeed([]));
      return yield* completedExample(input, beforeDispatch);
    });
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      // After the first example passes, the agent edits the source and runs the example again.
      if (index === 2) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      return (
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("execute", example, "edited"),
        ][index] ?? prose()
      );
    },
    { liveTests: binding, deadline: Deadline.after(30 * 60_000), repeatableRead: true, reviewAndExecute },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();

  const batch = {
    batchId: "review_batch",
    entrypoint: "operation/src/tool.ts",
    sourceDigest: expect.any(String),
    cases: [
      { id: "repeat-1", verdict: "pass", start: "warm" },
      { id: "sort-price", verdict: "pass", start: "cold" },
      { id: "nothing", verdict: "fail", start: "cold" },
      { id: "page-2", verdict: "pass", start: "warm" },
    ],
  };
  // The example right after the batch runs the source the batch ran; the one after the edit does not.
  expect(reviewed).toEqual([
    [{ ...batch, sourceUnchanged: true }],
    [{ ...batch, sourceUnchanged: false }],
  ]);
});

it("keeps a batch whose failure still stands on the source in the example review's window", async () => {
  // `nothing` expects no results and gets some, so it fails every time it runs.
  const { host } = liveTestHost({
    nothing: { status: "completed", output: { results: [{ name: "Lamp" }], has_next_page: false, next_cursor: null } },
  });
  let batches: Effect.Effect<readonly ReviewedLiveTestBatch[]> | undefined;
  const binding: LiveTestHost = {
    ...host,
    bindBatches: (read) => {
      batches = read;
    },
  };
  const reviewed: (readonly ReviewedLiveTestBatch[])[] = [];
  const reviewAndExecute: MintDependencies["reviewAndExecute"] = (input, beforeDispatch) =>
    Effect.gen(function* () {
      reviewed.push(yield* batches ?? Effect.succeed([]));
      return yield* completedExample(input, beforeDispatch);
    });
  const only = (ids: readonly string[]) => ({ ...runAll, cases: ids });
  const f = await fixture(
    (_request, index) =>
      [
        // The whole suite, with `nothing` failing; then only the passing cases, in later batches
        // that would push the failing one out of a window of the latest four.
        call("live_tests", runAll, "all"),
        call("live_tests", only(["repeat-1", "sort-price", "page-2"]), "passing"),
        call("live_tests", only(["repeat-1"]), "one"),
        call("live_tests", only(["sort-price"]), "two"),
        call("live_tests", only(["page-2"]), "three"),
        call("execute", example, "example"),
      ][index] ?? prose(),
    { liveTests: binding, deadline: Deadline.after(30 * 60_000), reviewAndExecute },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();

  // The example's review still sees `nothing` failing on the source it runs.
  const failing = (reviewed[0] ?? []).flatMap((batch) =>
    batch.sourceUnchanged ? batch.cases.filter((ran) => ran.verdict !== "pass").map((ran) => ran.id) : [],
  );
  expect(failing).toEqual(["nothing"]);
});

/**
 * Runs `batches` in turn, each a list of case ids on an entrypoint, with each batch's outcomes by
 * its index, then the example on src/tool.ts; returns the non-passing cases the example's review
 * sees on unchanged source, with their verdicts.
 */
const failuresSeenByExample = async (
  batches: readonly {
    readonly entrypoint: string;
    readonly cases: readonly string[];
    /** src/tool.ts as the agent rewrites it before this batch runs. */
    readonly source?: string;
  }[],
  outcomes: (batch: number) => Readonly<Record<string, LiveTestOutcome>>,
  /** src/tool.ts as the agent leaves it before the example. */
  sourceAtExample?: string,
) => {
  const { host } = liveTestHost(outcomes);
  let bound: Effect.Effect<readonly ReviewedLiveTestBatch[]> | undefined;
  const binding: LiveTestHost = {
    ...host,
    bindBatches: (batchesNow) => {
      bound = batchesNow;
    },
  };
  const reviewed: (readonly ReviewedLiveTestBatch[])[] = [];
  const reviewAndExecute: MintDependencies["reviewAndExecute"] = (input, beforeDispatch) =>
    Effect.gen(function* () {
      reviewed.push(yield* bound ?? Effect.succeed([]));
      return yield* completedExample(input, beforeDispatch);
    });
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      const source = index < batches.length ? batches[index]?.source : sourceAtExample;
      if (index <= batches.length && source !== undefined)
        await writeWorkspace(root, { "src/tool.ts": source });
      return (
        [
          ...batches.map(({ entrypoint, cases: ids }, batch) =>
            call("live_tests", { ...runAll, entrypoint, cases: ids }, `batch-${batch}`),
          ),
          call("execute", example, "example"),
        ][index] ?? prose()
      );
    },
    { liveTests: binding, deadline: Deadline.after(30 * 60_000), reviewAndExecute },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/other.ts": `${toolSource}void "another version";\n`,
    "test/cases.json": JSON.stringify(cases),
  });
  await f.run();
  return (reviewed[0] ?? []).flatMap((batch) =>
    batch.sourceUnchanged && batch.entrypoint === "operation/src/tool.ts"
      ? batch.cases.filter((ran) => ran.verdict !== "pass").map((ran) => `${ran.id}:${ran.verdict}`)
      : [],
  );
};
const allCases = ["repeat-1", "sort-price", "nothing", "page-2"];
const singles = ["repeat-1", "sort-price", "page-2"].map((id) => ({ entrypoint: "src/tool.ts", cases: [id] }));
const resultsForNothing = {
  nothing: { status: "completed", output: { results: [{ name: "Lamp" }], has_next_page: false, next_cursor: null } },
} as const;
/** `nothing` finds no results, as it expects, so it passes. */
const nothingPasses = {
  nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
} as const;

it("keeps a failure in review when the case passes only on another entrypoint", async () => {
  const failures = await failuresSeenByExample(
    [
      { entrypoint: "src/tool.ts", cases: allCases },
      { entrypoint: "src/other.ts", cases: ["nothing"] },
      ...singles,
    ],
    // `nothing` fails on the first batch and passes on the other entrypoint's.
    (batch) => (batch === 0 ? resultsForNothing : nothingPasses),
  );
  expect(failures).toEqual(["nothing:fail"]);
});

it("shows the failure on the current source when the same case also failed on another", async () => {
  const edited = `${toolSource}void "edited";\n`;
  const failures = await failuresSeenByExample(
    [
      // `nothing` fails on the original source, again on the edited one, then the agent reverts
      // exactly and runs only the passing cases.
      { entrypoint: "src/tool.ts", cases: allCases },
      { entrypoint: "src/tool.ts", cases: ["nothing"], source: edited },
      ...singles.map((batch, index) => (index === 0 ? { ...batch, source: toolSource } : batch)),
    ],
    () => resultsForNothing,
  );
  expect(failures).toEqual(["nothing:fail"]);
});

it("keeps a failure in review when the source goes back to the one it failed on", async () => {
  const edited = `${toolSource}void "edited";\n`;
  const onEdited = (ids: readonly string[]) => ({ entrypoint: "src/tool.ts", cases: ids, source: edited });
  const failures = await failuresSeenByExample(
    [
      // `nothing` fails on the original source, then on the edited one, then passes there.
      { entrypoint: "src/tool.ts", cases: allCases },
      onEdited(["nothing"]),
      ...["repeat-1", "sort-price", "page-2", "repeat-1"].map((id) => onEdited([id])),
      onEdited(["nothing"]),
    ],
    (batch) => (batch === 6 ? nothingPasses : resultsForNothing),
    // The agent reverts the edit exactly before the example.
    toolSource,
  );
  expect(failures).toEqual(["nothing:fail"]);
});

it("keeps a failure in review when its rerun on the same source was inconclusive", async () => {
  const failures = await failuresSeenByExample(
    [
      { entrypoint: "src/tool.ts", cases: allCases },
      { entrypoint: "src/tool.ts", cases: ["nothing"] },
      ...singles,
    ],
    (batch) =>
      batch === 0
        ? resultsForNothing
        : batch === 1
          ? { nothing: { status: "inconclusive", reason: "challenge" } }
          : {},
  );
  expect(failures).toEqual(["nothing:fail", "nothing:inconclusive"]);
});

it("tells the agent when the host could not read the schemas its verdicts and next pages need", async () => {
  const { host, batches } = liveTestHost({});
  const unreadable: LiveTestHost = {
    ...host,
    schemas: () => Effect.fail(new MintFailure({ code: "Unavailable" })),
  };
  const f = await fixture(
    (_request, index) => [call("live_tests", runAll, "run")][index] ?? prose(),
    { liveTests: unreadable, deadline: Deadline.after(30 * 60_000) },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  const single = { cases: cases.cases.filter((testCase) => testCase.next_page !== true) };
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(single) });
  await f.run();
  expect(batches).toHaveLength(1);
  const ran = resultOf(f.requests[1], "run");
  expect(ran["status"]).toBe("ran");
  expect(ran).toHaveProperty("schemaProblem");
});

// Fails when a batch runs, or knows a case by, the agent's screened view of its cases: a value the
// host's projection masks, such as one under a credential-like key, reached the tool masked, and an
// edit to it alone left the case's earlier pass standing.
const byId = (session_id: string) => ({
  cases: [
    {
      id: "by-id",
      purpose: "One record by its id.",
      input: { query: "lamp", session_id },
      expect: "result",
    },
  ],
});
it("runs each case on its file's value while the agent's view stays screened", async () => {
  const { host, batches } = liveTestHost({}, undefined, { carriesPassedCases: true });
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 1)
        await writeWorkspace(root, { "test/cases.json": JSON.stringify(byId("40712")) });
      return (
        [call("live_tests", runAll, "first"), call("live_tests", runAll, "edited")][index] ??
        prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      projection: portableMintProjection(["40711", "40712"]),
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "test/cases.json": JSON.stringify(byId("40711")),
  });
  await f.run();
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.input))).toEqual([
    [byId("40711").cases[0]?.input],
    [byId("40712").cases[0]?.input],
  ]);
  expect(resultOf(f.requests[1], "first")).toMatchObject({ status: "ran" });
  expect(resultOf(f.requests[2], "edited")).not.toHaveProperty("carried");
  expect(JSON.stringify(f.requests.map((request) => request.input))).not.toMatch(/4071[12]/u);
});

// Fails when the source digest follows the host runtime's relative import out of the workspace:
// the workspace refuses that path, so live_tests answered source_unreadable and ran nothing.
it.each(["../../runtime/index.js", "../../browser/index.js"])(
  "runs the batch for a tool that imports the host runtime as %s",
  async (sdk) => {
    const { host, batches } = liveTestHost({});
    const f = await fixture(
      (_request, index) =>
        [call("live_tests", { ...runAll, entrypoint: "src/tool.mjs" }, "run")][index] ?? prose(),
      { liveTests: host, deadline: Deadline.after(30 * 60_000) },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    const single = { cases: cases.cases.filter((testCase) => testCase.next_page !== true) };
    await writeWorkspace(root, {
      "src/tool.mjs": `import { defineOperation } from "${sdk}";\nexport default defineOperation;\n`,
      "test/cases.json": JSON.stringify(single),
    });
    await f.run();
    expect(resultOf(f.requests[1], "run")).toMatchObject({ status: "ran" });
    expect(batches).toHaveLength(1);
    expect(batches[0]?.sourceDigest).toEqual(expect.any(String));
  },
);

// Fails when the digest swallows a read the workspace refused: the host never hears of it.
it("reports a source digest the host could not read, and runs nothing", async () => {
  const { host, batches } = liveTestHost({});
  const reported: { readonly error: unknown; readonly operation: string }[] = [];
  const f = await fixture(
    (_request, index) => [call("live_tests", runAll, "run")][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reporting: {
        failure: (error, details) =>
          Effect.sync(() => {
            reported.push({ error, operation: details.operation });
          }),
        bestEffort: (effect) => Effect.ignore(effect),
      },
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  // The workspace refuses a path with a space, so the import cannot be read.
  await writeWorkspace(root, {
    "src/tool.ts": `import helper from "./helper copy.mjs";\nexport default helper;\n`,
    "test/cases.json": JSON.stringify(cases),
  });
  await f.run();
  expect(resultOf(f.requests[1], "run")).toMatchObject({ status: "source_unreadable" });
  expect(batches).toHaveLength(0);
  expect(reported).toEqual(
    expect.arrayContaining([
      { error: expect.any(MintFailure) as unknown, operation: "stepDigest" },
    ]),
  );
});

it("checks each case's output as it checks an example's, and the record keeps the findings", async () => {
  const markup = {
    status: "completed" as const,
    output: {
      results: [{ name: "Example &amp; Co <b>Lamp</b>" }],
      has_next_page: false,
      next_cursor: null,
    },
  };
  const { host } = liveTestHost({ "repeat-1": markup });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();

  // The agent reads the case's findings, a blocking one marked, with what it means and a sample.
  const ran = resultOf(f.requests[1], "run") as {
    cases: Record<string, unknown>[];
    outputChecksInstruction?: string;
  };
  const flagged = ran.cases.find((testCase) => testCase["id"] === "repeat-1");
  expect(flagged?.["outputChecks"]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: "results[].name",
        check: "markup",
        blocking: true,
        meaning: expect.any(String),
        sample: expect.stringContaining("Lamp"),
      }),
    ]),
  );
  expect(ran.cases.find((testCase) => testCase["id"] === "sort-price")).not.toHaveProperty(
    "outputChecks",
  );
  expect(ran.outputChecksInstruction).toEqual(expect.any(String));

  // A finding on a case never refuses publication; the record keeps it compactly for the review.
  expect(published.seen).toHaveLength(1);
  const record = published.seen[0]?.liveTests as {
    cases: { id: string; results: { playwright: Record<string, unknown> } }[];
  };
  expect(
    record.cases.find((testCase) => testCase.id === "repeat-1")?.results.playwright["outputChecks"],
  ).toEqual([
    { path: "results[].name", check: "markup", count: 1, blocking: true },
  ]);
});

it("flags a field no case filled on each case, and gives publication every case's fields", async () => {
  const output = (results: readonly object[], storeNotice: string | null) => ({
    status: "completed" as const,
    output: { results, has_next_page: false, next_cursor: null, store_notice: storeNotice },
  });
  const { host } = liveTestHost({
    "repeat-1": output([{ name: "Lamp", note: null }, { name: "Desk lamp", note: null }], null),
    "sort-price": output([{ name: "Floor lamp", note: null }], "Prices for the chosen store"),
  });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();

  const record = published.seen[0]?.liveTests as {
    cases: { id: string; results: { playwright: { outputChecks?: { path: string; check: string }[] } } }[];
  };
  const checksOf = (id: string) =>
    (record.cases.find((testCase) => testCase.id === id)?.results.playwright.outputChecks ?? []).map(
      ({ path, check }) => `${path} ${check}`,
    );
  // Three records across the cases, none with a note; the store notice one case filled.
  expect(checksOf("repeat-1")).toEqual(["results[].note empty_field"]);
  expect(checksOf("sort-price")).toEqual(["results[].note empty_field"]);
  // Publication gets each case's fields as paths and counts, never a value.
  const tested = published.seen[0]?.testedFields ?? [];
  expect(tested).toHaveLength(cases.cases.length);
  expect(tested).toContainEqual(expect.objectContaining({ store_notice: { records: 1, filled: 1 } }));
  expect(JSON.stringify(tested)).not.toContain("Prices for");
});

it("keeps a deleted or changed case's failure in the publication record, counting neither way", async () => {
  const { host, batches } = liveTestHost({
    "sort-price": { status: "failed", errorClass: "TimeoutError", frame: "src/tool.ts:12" },
  });
  const published = publications();
  let root = "";
  // Without the failing sort case, and with the failing no-results case on another query.
  const trimmed = {
    ...cases,
    cases: cases.cases
      .filter((testCase) => testCase.id !== "sort-price")
      .map((testCase) =>
        testCase.id === "nothing" ? { ...testCase, input: { query: "zzqy" } } : testCase,
      ),
  };
  const f = await fixture(
    async (_request, index) => {
      if (index === 1)
        await writeWorkspace(root, { "test/cases.json": JSON.stringify(withPassing(trimmed, 1)) });
      return (
        [
          call("live_tests", runAll, "first"),
          call("live_tests", runAll, "second"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();
  expect(batches).toHaveLength(2);
  const record = published.seen[0]?.liveTests as {
    cases: { id: string }[];
    retired: Record<string, unknown>[];
  };
  expect(record.cases.map((testCase) => testCase.id)).not.toContain("sort-price");
  expect(record.retired).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "sort-price",
        retiredBecause: "deleted from the cases file",
        lastVerdict: "fail",
        frame: "src/tool.ts:12",
        input: { query: "lamp", sort: "price_low" },
        onPublishedSource: true,
        testRetired: true,
      }),
      expect.objectContaining({
        id: "nothing",
        retiredBecause: "changed after it failed",
        lastVerdict: "fail",
        input: { query: "zzqx" },
        testRetired: true,
      }),
    ]),
  );
  expect(record.retired.filter((entry) => "clearedBy" in entry)).toEqual([]);
  expect(published.seen[0]?.coverage).toContain(
    "2 retired cases (2 last failed). 0 of those failures still count.",
  );
});

/**
 * Runs `turns` of live_tests batches, editing the workspace before each, then publishes. Each
 * batch reads the tool's schemas from `schemasAt` for its index, `schemas` unless given.
 */
const batchesThenPublish = async (
  outcomes: Outcomes,
  edits: readonly Readonly<Record<string, string>>[],
  schemasAt?: (batch: number) => ToolSchemas,
  result?: LiveTestBatchResult,
  projection?: ReturnType<typeof portableMintProjection>,
) => {
  let turn = 0;
  const { host, batches } = liveTestHost(outcomes, result, {
    schemasNow: () => schemasAt?.(Math.min(turn, edits.length - 1)) ?? schemas,
  });
  const published = publications();
  let root = "";
  const runs = edits.map((_edit, index) => call("live_tests", runAll, `run_${index}`));
  const f = await fixture(
    async (_request, index) => {
      turn = index;
      const edit = edits[index];
      if (edit !== undefined) await writeWorkspace(root, edit);
      return (
        [...runs, call("execute", example, "example"), call("finish_build", finish, "finish")][
          index
        ] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
      ...(projection === undefined ? {} : { projection }),
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await f.run();
  expect(batches).toHaveLength(edits.length);
  return {
    ...(published.seen[0]?.liveTests as { retired: Record<string, unknown>[] }),
    batches,
    coverage: published.seen[0]?.coverage ?? "",
    replies: runs.map((_run, index) => resultOf(f.requests[index + 1], `run_${index}`)),
    instructions: runs.map((_run, index) =>
      String(resultOf(f.requests[index + 1], `run_${index}`)["instruction"]),
    ),
  };
};
const otherStore = (expectation: string) =>
  JSON.stringify({
    cases: [
      {
        id: "other-store",
        purpose: "A second store the store picker lists.",
        input: { query: "lamp", store: "Mill Street" },
        expect: expectation,
      },
    ],
  });
const emptyList = {
  status: "completed" as const,
  output: { results: [], has_next_page: false, next_cursor: null },
};

// A case the minter made up can expect an answer the site never gives; once it expects another,
// its old failure no longer counts.
it("drops a failure out of the tally once its case expects another answer", async () => {
  // The second store's results come back empty; the agent relabels the case to expect that.
  const record = await batchesThenPublish({ "other-store": emptyList }, [
    { "src/tool.ts": toolSource, "test/cases.json": otherStore("result") },
    { "test/cases.json": otherStore("empty") },
  ]);
  expect(record.retired).toEqual([
    expect.objectContaining({
      id: "other-store",
      lastVerdict: "fail",
      expect: "result",
      testRetired: true,
    }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("changedExpectationBy");
  expect(record.retired[0]).not.toHaveProperty("clearedBy");
});

it("names no case for a changed expectation that does not pass", async () => {
  const record = await batchesThenPublish({ "other-store": emptyList }, [
    { "src/tool.ts": toolSource, "test/cases.json": otherStore("result") },
    { "test/cases.json": JSON.stringify(withPassing(JSON.parse(otherStore("invalid_input")), 3)) },
  ]);
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "other-store", lastVerdict: "fail", expect: "result" }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("changedExpectationBy");
});

it("excuses a failure only by a case passing its input and expectation after the code changed", async () => {
  const record = await batchesThenPublish(
    (batch) => (batch === 0 ? { "other-store": emptyList } : {}),
    [
      { "src/tool.ts": toolSource, "test/cases.json": otherStore("result") },
      {
        "src/tool.ts": `${toolSource}void "fixed";\n`,
        "test/cases.json": otherStore("result").replace('"other-store"', '"second-store"'),
      },
    ],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({
      id: "other-store",
      retiredBecause: "deleted from the cases file",
      excusedBy: "second-store",
    }),
  ]);
});

it("does not excuse a failure with answers by a pass of the same input with other answers", async () => {
  const [storeCase] = (JSON.parse(otherStore("result")) as { cases: object[] }).cases;
  const withSeason = (id: string, season: string) =>
    JSON.stringify({ cases: [{ ...storeCase, id, answers: { season } }] });
  const record = await batchesThenPublish(
    (batch) => (batch === 0 ? { "other-store": emptyList } : {}),
    [
      { "src/tool.ts": toolSource, "test/cases.json": withSeason("other-store", "o2") },
      {
        "src/tool.ts": `${toolSource}void "fixed";\n`,
        "test/cases.json": withSeason("second-store", "o1"),
      },
    ],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({
      id: "other-store",
      retiredBecause: "deleted from the cases file",
      answers: { season: "o2" },
      testRetired: true,
    }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("excusedBy");
});

// A run for another country tested other pages, so it never excuses a failure for this one.
it("does not excuse a failure for one country by a pass of the same input for none", async () => {
  const [storeCase] = (JSON.parse(otherStore("result")) as { cases: object[] }).cases;
  const record = await batchesThenPublish(
    (batch) => (batch === 0 ? { "other-store": emptyList } : {}),
    [
      {
        "src/tool.ts": toolSource,
        "test/cases.json": JSON.stringify({ cases: [{ ...storeCase, country: "MX" }] }),
      },
      {
        "src/tool.ts": `${toolSource}void "fixed";\n`,
        "test/cases.json": JSON.stringify({ cases: [{ ...storeCase, id: "second-store" }] }),
      },
    ],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "other-store", country: "MX", testRetired: true }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("excusedBy");
});

it("keeps a failure that passed when run again on the same code as flaky", async () => {
  const record = await batchesThenPublish(
    (batch) => (batch === 0 ? { "other-store": emptyList } : {}),
    [{ "src/tool.ts": toolSource, "test/cases.json": otherStore("result") }, {}],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({
      id: "other-store",
      lastVerdict: "fail",
      flaky: true,
      onPublishedSource: true,
    }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("excusedBy");
});

// Publication review holds a flaky case as a missing wait, so the batch reply says so instead of
// "Every case passes" until a pass after a code change.
it("names a case that passed only when run again unchanged as flaky in the batch reply", async () => {
  const { instructions, replies } = await batchesThenPublish(
    (batch) => (batch === 0 ? { "other-store": emptyList } : {}),
    [
      { "src/tool.ts": toolSource, "test/cases.json": otherStore("result") },
      {},
      { "src/tool.ts": "export default { name: 'search_catalog', waits: true };\n" },
    ],
  );
  expect(instructions[1]).toContain("other-store failed on this same source");
  expect(instructions[1]).not.toMatch(/^Every case passes/);
  expect(instructions[2]).toMatch(/^Every case passes on the current source/);
  // Before the next full batch, the reply shows the retired failure that still counts, until a
  // pass after a code change clears it.
  expect(replies[1]?.["retiredStillCounting"]).toEqual([
    expect.objectContaining({ version: "playwright", id: "other-store", expect: "result" }),
  ]);
  expect(replies[2]).not.toHaveProperty("retiredStillCounting");
});

// A host that retries a failed case runs it once more itself before the minter hears of it, and a
// pass then is kept as flaky but holds nothing.
it("runs a failure the host retries once more, and a pass there counts neither way", async () => {
  const { host, batches } = liveTestHost((batch) =>
    batch === 0 ? { "other-store": emptyList } : {},
  );
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 0)
        await writeWorkspace(root, {
          "src/tool.ts": toolSource,
          "test/cases.json": otherStore("result"),
        });
      return (
        [
          call("live_tests", runAll, "run_0"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: { ...host, retriesFailure: () => true },
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await f.run();
  expect(batches.map((batch) => batch.cases.map(({ id }) => id))).toEqual([
    ["other-store"],
    ["other-store"],
  ]);
  // The host's retry is no rerun before a review.
  expect(batches.every((batch) => batch.hostRerun === undefined)).toBe(true);
  expect(String(resultOf(f.requests[1], "run_0")["instruction"])).toMatch(/^Every case passes/);
  const { retired } = published.seen[0]?.liveTests as { retired: Record<string, unknown>[] };
  expect(retired).toEqual([
    expect.objectContaining({ id: "other-store", flaky: true, hostRetried: true }),
  ]);
  expect(retired[0]).not.toHaveProperty("clearedBy");
});

// The host runs a case once more only once per source: failing again there counts, and a pass on
// the minter's own run after that is flaky as before.
it("runs a failure the host retries once per source, then counts it as any other", async () => {
  const { host, batches } = liveTestHost((batch) =>
    batch === 0 || batch === 2 ? { "other-store": emptyList } : {},
  );
  let root = "";
  const runs = [0, 1, 2].map((index) => call("live_tests", runAll, `run_${index}`));
  const f = await fixture(
    async (_request, index) => {
      if (index === 0)
        await writeWorkspace(root, {
          "src/tool.ts": toolSource,
          "test/cases.json": otherStore("result"),
        });
      return runs[index] ?? prose();
    },
    {
      liveTests: { ...host, retriesFailure: () => true },
      deadline: Deadline.after(30 * 60_000),
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await f.run();
  expect(batches).toHaveLength(4);
  const instructions = runs.map((_run, index) =>
    String(resultOf(f.requests[index + 1], `run_${index}`)["instruction"]),
  );
  expect(instructions[0]).toMatch(/^Every case passes/);
  expect(instructions[1]).toMatch(/^Fix the code/);
  expect(instructions[2]).toContain("other-store failed on this same source");
});

const withOthers = JSON.stringify(withPassing(JSON.parse(otherStore("result")), 3));
const siteBlock = { status: "inconclusive" as const, reason: "site_block" as const };

// On a host that carries passed cases, one that passed on the same case and source, with no failure
// there, tests nothing new when run again: a batch naming it brings it back carried, code unchanged, and runs only the others,
// until the code changes.
it("carries a case that passed on the same case and source, and runs it again once the code changes", async () => {
  const { host, batches } = liveTestHost(
    (batch) => (batch === 0 ? { "also-1": emptyList } : {}),
    undefined,
    { carriesPassedCases: true },
  );
  let root = "";
  const runs = [0, 1, 2].map((index) => call("live_tests", runAll, `run_${index}`));
  const f = await fixture(
    async (_request, index) => {
      if (index === 0)
        await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": withOthers });
      if (index === 2)
        await writeWorkspace(root, {
          "src/tool.ts": "export default { name: 'search_catalog', waits: true };\n",
        });
      return runs[index] ?? prose();
    },
    { liveTests: host, deadline: Deadline.after(30 * 60_000) },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await f.run();
  const all = ["other-store", "also-1", "also-2", "also-3"];
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.id))).toEqual([
    all,
    ["also-1"],
    all,
  ]);
  expect(resultOf(f.requests[2], "run_1")).toMatchObject({
    status: "ran",
    carried: ["other-store", "also-2", "also-3"],
  });
  expect(statuses(resultOf(f.requests[2], "run_1"))).toEqual(
    Object.fromEntries(all.map((id) => [id, "pass"])),
  );
  expect(resultOf(f.requests[3], "run_2")).not.toHaveProperty("carried");
});

// Without the flag the host sees every batch whole, passed cases included.
it("runs a passed case again on unchanged code on a host that doesn't carry passed cases", async () => {
  const { host, batches } = liveTestHost({});
  const f = await fixture(
    (_request, index) =>
      [call("live_tests", runAll, "first"), call("live_tests", runAll, "again")][index] ?? prose(),
    { liveTests: host, deadline: Deadline.after(30 * 60_000) },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": withOthers });
  await f.run();
  const all = ["other-store", "also-1", "also-2", "also-3"];
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.id))).toEqual([all, all]);
  expect(resultOf(f.requests[2], "again")).not.toHaveProperty("carried");
});

// A failure in a batch where the site blocked or challenged a browser shows the site refusing the
// browser, not a race, so a pass when run again unchanged retires it counting neither way.
it.each(["site_block", "challenge"] as const)(
  "retires a failure from a batch with a %s that passed when run again unchanged, never as flaky",
  async (reason) => {
    const record = await batchesThenPublish(
      (batch) =>
        batch === 0
          ? { "other-store": emptyList, "also-1": { status: "inconclusive", reason } }
          : {},
      [{ "src/tool.ts": toolSource, "test/cases.json": withOthers }, {}],
    );
    expect(record.retired).toEqual([
      expect.objectContaining({ id: "other-store", lastVerdict: "fail", siteBlocked: true }),
    ]);
    expect(record.retired[0]).not.toHaveProperty("flaky");
    expect(record.retired[0]).not.toHaveProperty("clearedBy");
    expect(record.coverage).toContain("0 of those failures still count.");
    expect(record.instructions[1]).toMatch(/^Every case passes on the current source/);
  },
);

// A blocked batch's failure whose case then changed is retired as changed, not siteBlocked.
it("retires a blocked batch's failure whose case changed after it as changed", async () => {
  const record = await batchesThenPublish(
    (batch) => (batch === 0 ? { "other-store": emptyList, "also-1": siteBlock } : {}),
    [
      { "src/tool.ts": toolSource, "test/cases.json": withOthers },
      { "test/cases.json": withOthers.replace("Mill Street", "Elm Street") },
    ],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({
      id: "other-store",
      retiredBecause: "changed after it failed",
      lastVerdict: "fail",
      testRetired: true,
    }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("siteBlocked");
});

// A failure retired as siteBlocked that later fails again in a batch the site did not block, and
// passes again on the same source, is flaky: flaky wins.
it("keeps a failure as flaky once it fails unblocked after a siteBlocked retirement", async () => {
  const record = await batchesThenPublish(
    (batch) =>
      batch === 0
        ? { "other-store": emptyList, "also-1": siteBlock }
        : batch === 2
          ? { "other-store": emptyList }
          : {},
    [{ "src/tool.ts": toolSource, "test/cases.json": withOthers }, {}, {}, {}],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "other-store", lastVerdict: "fail", flaky: true }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("siteBlocked");
  expect(record.instructions[3]).toContain("other-store failed on this same source");
});

// The same, when the case changes after its unblocked failure: the failure is retired as changed.
it("retires an unblocked failure after a siteBlocked retirement as changed once the case changes", async () => {
  const record = await batchesThenPublish(
    (batch) =>
      batch === 0
        ? { "other-store": emptyList, "also-1": siteBlock }
        : batch === 2
          ? { "other-store": emptyList }
          : {},
    [
      { "src/tool.ts": toolSource, "test/cases.json": withOthers },
      {},
      {},
      { "test/cases.json": withOthers.replace("Mill Street", "Elm Street") },
    ],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({
      id: "other-store",
      retiredBecause: "changed after it failed",
      lastVerdict: "fail",
      testRetired: true,
    }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("siteBlocked");
});

// A failure in a batch the site did not block stays flaky, even when a blocked batch fails it again.
it("keeps a failure from a batch the site did not block as flaky", async () => {
  const record = await batchesThenPublish(
    (batch) =>
      batch === 0
        ? { "other-store": emptyList }
        : batch === 1
          ? { "other-store": emptyList, "also-1": siteBlock }
          : {},
    [{ "src/tool.ts": toolSource, "test/cases.json": withOthers }, {}, {}],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "other-store", lastVerdict: "fail", flaky: true }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("siteBlocked");
  expect(record.instructions[2]).toContain("other-store failed on this same source");
});

// A failure judged by the list the host guessed, run again once the cases file names its list,
// was the host's misjudgment, not a race: the new result replaces it.
it("replaces a failure judged by another resultsList instead of keeping it as flaky", async () => {
  const one = { status: "completed" as const, output: { name: "Desk lamp", price: "12", results: [] } };
  const named = JSON.stringify({ ...JSON.parse(otherStore("result")), resultsList: null });
  const record = await batchesThenPublish({ "other-store": one }, [
    { "src/tool.ts": toolSource, "test/cases.json": otherStore("result") },
    { "test/cases.json": named },
  ]);
  expect(record.retired).toEqual([]);
  expect(record).toMatchObject({
    resultsList: null,
    cases: [{ id: "other-store", results: { playwright: { status: "pass" } } }],
  });
});

// The same with a rerun the site blocked in between, which tested nothing.
it("replaces a failure judged by another resultsList after a rerun the site blocked", async () => {
  const output = { name: "Desk lamp", price: "12", results: [] };
  const one = { status: "completed" as const, output };
  const named = JSON.stringify({ ...JSON.parse(otherStore("result")), resultsList: null });
  const record = await batchesThenPublish(
    (batch) => ({ "other-store": batch === 1 ? siteBlock : one }),
    [
      { "src/tool.ts": toolSource, "test/cases.json": otherStore("result") },
      {},
      { "test/cases.json": named },
    ],
  );
  expect(record.retired).toEqual([]);
  expect(record).toMatchObject({
    cases: [{ id: "other-store", results: { playwright: { status: "pass" } } }],
  });
});

// A next-page case the host judged by a one-row totals list that repeats on every page passes once
// the cases file names the bookings list, on the same source: the new result replaces the failure.
it("replaces a next-page failure judged by another resultsList instead of keeping it as flaky", async () => {
  const rows = { type: "array", items: { type: "object" } };
  const output = { type: "object", properties: { totals: rows, bookings: rows, next_cursor: { type: "string" } } };
  const page = (time: string) => ({ totals: [{ count: "11" }], bookings: [{ time }], next_cursor: "2" });
  const file = (more: object) =>
    JSON.stringify({ cases: [cases.cases[3]], ...more });
  const record = await batchesThenPublish(
    {},
    [{ "src/tool.ts": toolSource, "test/cases.json": file({}) }, { "test/cases.json": file({ resultsList: "bookings" }) }],
    () => ({ input: schemas.input, output }),
    {
      status: "ran",
      lanes: 1,
      cases: [
        {
          id: "page-2",
          outcome: { status: "completed", output: page("9:00") },
          followUp: { status: "completed", output: page("9:30") },
          durationMs: 1,
        },
      ],
    },
  );
  expect(record.retired).toEqual([]);
  expect(record).toMatchObject({ cases: [{ id: "page-2", results: { playwright: { status: "pass" } } }] });
});

// A host fault on the rerun tests nothing about the tool, so the failure keeps counting as the
// case's result. A challenge or a site block there is the site walling the case: the case is
// inconclusive, as the batch counts it, and counts neither way.
it.each([
  { reason: "host", status: "fail" },
  { reason: "challenge", status: "inconclusive" },
  { reason: "site_block", status: "inconclusive" },
] as const)(
  "after a failure, a rerun on the same code inconclusive on $reason leaves the case $status",
  async ({ reason, status }) => {
    const rerun = { status: "inconclusive" as const, reason };
    const record = (await batchesThenPublish(
      (batch) => ({ "other-store": batch === 0 ? emptyList : rerun }),
      [
        {
          "src/tool.ts": toolSource,
          "test/cases.json": JSON.stringify(withPassing(JSON.parse(otherStore("result")), 3)),
        },
        {},
      ],
    )) as unknown as {
      readonly retired: readonly Record<string, unknown>[];
      readonly cases: readonly { readonly id: string; readonly results: Record<string, unknown> }[];
    };
    expect(record.retired).toEqual([]);
    expect(record.cases.find((entry) => entry.id === "other-store")?.results).toMatchObject({
      playwright: { status },
    });
  },
);

// A rerun the site walled tested nothing, so it drops out of the case's runs: a pass after it
// shows the failure before it was flaky, as a pass right after it does.
it("keeps a failure as flaky when it passes after a rerun the site blocked", async () => {
  const record = await batchesThenPublish(
    (batch) =>
      batch === 0
        ? { "other-store": emptyList }
        : batch === 1
          ? { "other-store": siteBlock }
          : {},
    [{ "src/tool.ts": toolSource, "test/cases.json": withOthers }, {}, {}],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "other-store", lastVerdict: "fail", flaky: true }),
  ]);
});

const oneCase = (id: string, expectation: string, input: object) =>
  JSON.stringify(
    withPassing(
      { cases: [{ id, purpose: "One synthetic input the site answers.", input, expect: expectation }] },
      3,
    ),
  );
const longQuery = { query: "lamp ".repeat(60) };
/** The search schemas with the query bounded at `maxLength`, and any `more` of the input schema. */
const queryBoundedAt = (maxLength: number, more: Record<string, unknown> = {}) => ({
  ...schemas,
  input: {
    ...schemas.input,
    properties: { ...schemas.input.properties, query: { type: "string", minLength: 1, maxLength } },
    ...more,
  },
});
/** The search schemas with the query bounded as the site's own search field is. */
const boundedQuery = queryBoundedAt(100);
type Retired = Record<string, unknown> & {
  readonly clearedBy?: { readonly ways: readonly string[]; readonly siteAnswer?: string };
};
const stillCounting = (record: { readonly retired: readonly Record<string, unknown>[] }) =>
  record.retired.filter((entry) => "clearedBy" in entry).length;
const siteRefused = { status: "failed" as const, errorClass: "HttpError", frame: "src/tool.ts:9" };
const oneResult = {
  status: "completed" as const,
  output: { results: [{ name: "Lamp" }], has_next_page: false, next_cursor: null },
};

/**
 * Runs `input` as a case that fails on the first source, whose schemas are `first`, deletes it with
 * a source edit, and publishes against `published`, the schemas the edited source declares.
 */
const retiredUnder = (input: object, published: ToolSchemas, first: ToolSchemas = schemas) =>
  batchesThenPublish(
    { "old-input": siteRefused },
    [
      { "src/tool.ts": toolSource, "test/cases.json": oneCase("old-input", "result", input) },
      {
        "src/tool.ts": `${toolSource}void "schema changed";\n`,
        "test/cases.json": JSON.stringify(withPassing({ cases: [] }, 3)),
      },
    ],
    (batch) => (batch === 0 ? first : published),
  );

// Fails when a retired failure that ran on a value the agent's view masks is matched by that view:
// masked values read alike, so a pass on another value excused it, or the schema judged the mask.
const sessionIdPattern = {
  ...schemas,
  input: {
    ...schemas.input,
    properties: {
      ...schemas.input.properties,
      session_id: { type: "string", pattern: "^[0-9]+$" },
    },
  },
};
it.each([
  ["no bound", schemas],
  ["an id pattern", sessionIdPattern],
])("matches no retired failure by an input its view masks, under %s", async (_name, bound) => {
  const masked = (session_id: string) => JSON.stringify(withPassing(byId(session_id), 3));
  const record = await batchesThenPublish(
    (batch) => (batch === 0 ? { "by-id": siteRefused } : {}),
    [
      { "src/tool.ts": toolSource, "test/cases.json": masked("40711") },
      { "src/tool.ts": `${toolSource}void "fixed";\n`, "test/cases.json": masked("40712") },
    ],
    () => bound,
    undefined,
    portableMintProjection(["40711", "40712"]),
  );
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "by-id", lastVerdict: "fail", testRetired: true }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("excusedBy");
  expect(record.retired[0]).not.toHaveProperty("outsideSchema");
});

// A failure whose input the published schema now refuses tests an input the tool no longer
// claims. The host reads that from the schema itself, so no relabelled case is involved.
it("stops counting a retired failure once the published schema rejects its input", async () => {
  const record = await retiredUnder(longQuery, boundedQuery);
  expect(record.retired).toEqual([
    expect.objectContaining({
      id: "old-input",
      lastVerdict: "fail",
      outsideSchema: { path: "/query", keyword: "maxLength" },
    }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("clearedBy");
  expect(record.coverage).toContain("0 of those failures still count.");
});

// A bound the schema puts on a value the old input supplied is the claim that changed. Every
// other error holds for the input's values: a field the schema newly requires, or a rule over the
// whole input, would mark every old case outside while the schema still accepts what it sent.
it("marks a retired failure outsideSchema only where the schema bounds a value it supplied", async () => {
  const zipRequired = {
    ...schemas,
    input: {
      ...schemas.input,
      required: ["query", "zip"],
      properties: { ...schemas.input.properties, zip: { type: "string" } },
    },
  };
  const newlyRequired = await retiredUnder({ query: "lamp" }, zipRequired);
  expect(newlyRequired.retired[0]).not.toHaveProperty("outsideSchema");

  const eitherIdentifier = queryBoundedAt(1000, {
    anyOf: [{ required: ["zip"] }, { required: ["store_id"] }],
  });
  const wholeInputRule = await retiredUnder({ query: "lamp" }, eitherIdentifier);
  expect(wholeInputRule.retired[0]).not.toHaveProperty("outsideSchema");

  // The bound sits in one branch of a rule over the whole input, which the input breaks by lacking
  // both identifiers: the query's length is not why the schema rejects it.
  const boundInBranch = await retiredUnder(longQuery, {
    ...schemas,
    input: {
      ...schemas.input,
      anyOf: [
        { required: ["zip"] },
        { required: ["store_id"], properties: { query: { type: "string", maxLength: 5 } } },
      ],
    },
  });
  expect(boundInBranch.retired[0]).not.toHaveProperty("outsideSchema");

  const loosened = await retiredUnder(longQuery, schemas, queryBoundedAt(400));
  expect(loosened.retired[0]).not.toHaveProperty("outsideSchema");

  // Every error counts, not the first: the new required field beside the bound on the query.
  const boundedAndRequired = await retiredUnder(
    longQuery,
    queryBoundedAt(100, { required: ["zip", "query"] }),
  );
  expect(boundedAndRequired.retired[0]).toMatchObject({
    outsideSchema: { path: "/query", keyword: "maxLength" },
  });
  expect(stillCounting(boundedAndRequired)).toBe(0);

  const closed = await retiredUnder(
    { query: "lamp", store: "Mill Street" },
    queryBoundedAt(1000, { additionalProperties: false }),
  );
  expect(closed.retired[0]).toMatchObject({
    outsideSchema: { path: "/store", keyword: "additionalProperties" },
  });
});

// A refusal satisfies an expectation of error as judgeCase judges it, so a case that now refuses
// the input with InvalidInput after a fix shows the earlier failure fixed.
it("excuses a failure that expected error by a later InvalidInput for the same input", async () => {
  const input = { query: "lamp", store: "Nowhere Street" };
  const record = await batchesThenPublish(
    (batch) =>
      batch === 0
        ? { "store-refused": { status: "failed", errorClass: "TimeoutError", frame: "src/tool.ts:14" } }
        : { "store-not-listed": { status: "invalid_input", field: "store", available: ["Mill Street"] } },
    [
      { "src/tool.ts": toolSource, "test/cases.json": oneCase("store-refused", "error", input) },
      {
        "src/tool.ts": `${toolSource}void "refuses an unlisted store";\n`,
        "test/cases.json": oneCase("store-not-listed", "invalid_input", input),
      },
    ],
  );
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "store-refused", lastVerdict: "fail", excusedBy: "store-not-listed" }),
  ]);
  expect(stillCounting(record)).toBe(0);
  // A case that expects a refusal runs its closest choice once more on a host that picks.
  expect(record.batches.map((batch) => batch.cases[0]?.picks)).toEqual([true, true]);
});

// A case for a place in another country names it, so a host that can leave from there runs it
// from there; a case naming none leaves it out.
it("hands the host each case's country with its input", async () => {
  const abroad = JSON.stringify(
    withPassing(
      {
        cases: [
          {
            id: "abroad",
            purpose: "A store in another country.",
            input: { query: "lamp", store: "Reforma" },
            expect: "result",
            country: "MX",
          },
        ],
      },
      3,
    ),
  );
  const record = await batchesThenPublish({}, [{ "src/tool.ts": toolSource, "test/cases.json": abroad }]);
  expect(record.batches[0]?.cases.map((testCase) => [testCase.id, testCase.country])).toEqual([
    ["abroad", "MX"],
    ["also-1", undefined],
    ["also-2", undefined],
    ["also-3", undefined],
  ]);
});

// A tool that read a directory's categories only to its first page refused a value from later in
// the list, and its refusal listed 100 choices from A to C.
it("flags a refusal whose choices look like part of the site's list, and still passes the case", async () => {
  const input = { query: "lamp", store: "Nowhere Street" };
  // Names from A to C, in order.
  const listed = (count: number) =>
    Array.from({ length: count }, (_, index) => `${"ABC".charAt(Math.floor((index * 3) / count))} Street ${index}`);
  const cut = (available: readonly string[]) =>
    batchesThenPublish({ "store-not-listed": { status: "invalid_input", field: "store", available } }, [
      { "src/tool.ts": toolSource, "test/cases.json": oneCase("store-not-listed", "invalid_input", input) },
    ]);
  const checksOf = (record: Awaited<ReturnType<typeof cut>>) =>
    (record as unknown as { cases: { results: { playwright: Record<string, unknown> } }[] }).cases[0]?.results
      .playwright;
  for (const count of [50, 30])
    expect(checksOf(await cut(listed(count)))).toMatchObject({
      status: "pass",
      outputChecks: [{ path: "available", check: "cut_choices", count: 1, blocking: false }],
    });
  expect(checksOf(await cut(["Elm Road", "Mill Street", "Zephyr Lane"]))).not.toHaveProperty("outputChecks");
  // A refusal keeps at most 100 choices, so 100 alone is no sign of a cut list.
  const hundred = Array.from({ length: 100 }, (_, index) => `Street ${index}`);
  expect(checksOf(await cut(hundred))).not.toHaveProperty("outputChecks");
});

// On the same source the refusal and the failure come from the same code: the pass shows the
// relabel, not a fix.
it("never excuses a failure by a refusal that passes on the same source", async () => {
  const input = { query: "lamp", store: "Nowhere Street" };
  const record = await batchesThenPublish(
    (batch) =>
      batch === 0
        ? { "store-refused": { status: "failed", errorClass: "TimeoutError", frame: "src/tool.ts:14" } }
        : { "store-not-listed": { status: "invalid_input", field: "store", available: ["Mill Street"] } },
    [
      { "src/tool.ts": toolSource, "test/cases.json": oneCase("store-refused", "error", input) },
      { "test/cases.json": oneCase("store-not-listed", "invalid_input", input) },
    ],
  );
  const [retired] = record.retired as Retired[];
  expect(retired).toMatchObject({ id: "store-refused", testRetired: true });
  expect(retired).not.toHaveProperty("excusedBy");
});

// InputNotApplied passes a case that expects error, but a case that expects invalid_input passes
// only on InvalidInput, so it shows a different answer, not the old expectation met.
it("never excuses an invalid_input failure by an InputNotApplied pass", async () => {
  const input = { query: "lamp", store: "Nowhere Street" };
  const record = await batchesThenPublish(
    (batch) =>
      batch === 0
        ? { "store-unlisted": oneResult }
        : { "store-not-applied": { status: "failed", errorClass: "InputNotApplied", frame: "src/tool.ts:14" } },
    [
      { "src/tool.ts": toolSource, "test/cases.json": oneCase("store-unlisted", "invalid_input", input) },
      {
        "src/tool.ts": `${toolSource}void "reports the store unapplied";\n`,
        "test/cases.json": oneCase("store-not-applied", "error", input),
      },
    ],
  );
  const [retired] = record.retired as Retired[];
  expect(retired).toMatchObject({ id: "store-unlisted", lastVerdict: "fail", testRetired: true });
  expect(retired).not.toHaveProperty("excusedBy");
});

it("publishes with the gaps when too little time is left for a batch, and the record says so", async () => {
  const { host, batches } = liveTestHost({});
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      // Less than the batch's margin before the attempt's end.
      deadline: Deadline.after(2 * 60_000 + 30_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();
  expect(batches).toHaveLength(0);
  expect(resultOf(f.requests[1], "run")).toMatchObject({ status: "no_time" });
  expect(published.seen).toHaveLength(1);
  expect(published.seen[0]?.liveTests).toMatchObject({ outOfTime: true });
  expect(published.seen[0]?.coverage).toContain("ran out of time");
});

// A host whose cases may each run longer than the default gets no batch it cannot fit one case in:
// such a batch would only end every case inconclusive for the deadline.
it("refuses a batch as no_time when less than the host's case limit is left, and runs one that fits", async () => {
  const attempt = async (batchMs: number) => {
    const { host, batches } = liveTestHost({});
    const f = await fixture(
      (_request, index) =>
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose(),
      {
        liveTests: { ...host, caseTimeoutMs: 120_000 },
        // The attempt keeps two minutes after the batch; `batchMs` is what the batch may use.
        deadline: Deadline.after(2 * 60_000 + batchMs),
        reviewAndExecute: completedExample,
        publish: publications().publish,
      },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
    await f.run();
    return { batches: batches.length, status: resultOf(f.requests[1], "run")["status"] };
  };
  expect(await attempt(90_000)).toEqual({ batches: 0, status: "no_time" });
  expect(await attempt(150_000)).toEqual({ batches: 1, status: "ran" });
});

// A slow site's case can need longer than the host's own limit, so a batch may ask for more, up to
// the host's maximum; the minter reads the limit each case ran with.
it("runs a batch's cases at the longer limit it asks for, cut to the host's maximum", async () => {
  const attempt = async (
    caseSeconds: number | null | undefined,
    maxCaseTimeoutMs?: number,
    batchMs = 28 * 60_000,
  ) => {
    const { host, batches } = liveTestHost({});
    const f = await fixture(
      (_request, index) =>
        [
          call("live_tests", caseSeconds === undefined ? runAll : { ...runAll, caseSeconds }, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose(),
      {
        liveTests: {
          ...host,
          caseTimeoutMs: 120_000,
          ...(maxCaseTimeoutMs === undefined ? {} : { maxCaseTimeoutMs }),
        },
        // The attempt keeps two minutes after the batch; `batchMs` is what the batch may use.
        deadline: Deadline.after(2 * 60_000 + batchMs),
        reviewAndExecute: completedExample,
        publish: publications().publish,
      },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
    await f.run();
    const result = resultOf(f.requests[1], "run");
    // Every attempt runs its batch; only the limit differs.
    expect({ status: result["status"], batches: batches.length }).toEqual({ status: "ran", batches: 1 });
    return { batchMs: batches[0]?.caseTimeoutMs, reported: result["caseSeconds"] };
  };
  expect(await attempt(160, 180_000)).toEqual({ batchMs: 160_000, reported: 160 });
  expect(await attempt(240, 180_000)).toEqual({ batchMs: 180_000, reported: 180 });
  // No longer than the host's own limit, or a host that takes no longer one: the host's own.
  expect(await attempt(90, 180_000)).toEqual({ batchMs: undefined, reported: 120 });
  expect(await attempt(160)).toEqual({ batchMs: undefined, reported: 120 });
  expect(await attempt(160, 100_000)).toEqual({ batchMs: undefined, reported: 120 });
  // No request: the host's own limit, reported as no limit asked for.
  expect(await attempt(null, 180_000)).toEqual({ batchMs: undefined, reported: undefined });
  expect(await attempt(undefined, 180_000)).toEqual({ batchMs: undefined, reported: undefined });
  // Too little left for the longer limit: the host's own, so its shorter cases still run.
  expect(await attempt(160, 180_000, 150_000)).toEqual({ batchMs: undefined, reported: 120 });
});

it("says time ran out only when the attempt's end, not the batch's own cap, stopped a case", async () => {
  const stopped = { status: "inconclusive" as const, reason: "deadline" as const };
  const record = async (attemptMs: number) => {
    const { host, batches } = liveTestHost({ "sort-price": stopped, nothing: emptyResults });
    const published = publications();
    const f = await fixture(
      (_request, index) =>
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose(),
      {
        liveTests: host,
        deadline: Deadline.after(attemptMs),
        reviewAndExecute: completedExample,
        publish: published.publish,
      },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
    await f.run();
    expect(batches).toHaveLength(1);
    return published.seen[0]?.liveTests as { outOfTime?: boolean };
  };
  // Half an hour left: the batch's own ten-minute cap stopped the case, so testing can go on.
  expect((await record(30 * 60_000)).outOfTime).toBeUndefined();
  // Five minutes left: the attempt's end set the batch's deadline.
  expect((await record(5 * 60_000)).outOfTime).toBe(true);
});

// A review that asked for evidence only a new live run could give, after the host's batch limit
// left none, sent the build into a dead end. The record now tells the review no run is left.
it("tells the publication review when no live test batch can run again", async () => {
  const record = async (capped: boolean) => {
    const { host, batches } = liveTestHost({});
    const published = publications();
    const f = await fixture(
      (_request, index) =>
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose(),
      {
        // A capped host raises its case limit past any deadline once its last batch ran.
        liveTests: {
          ...host,
          get caseTimeoutMs() {
            return capped && batches.length > 0 ? Number.MAX_SAFE_INTEGER : 60_000;
          },
        },
        deadline: Deadline.after(30 * 60_000),
        reviewAndExecute: completedExample,
        publish: published.publish,
      },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
    await f.run();
    expect(batches).toHaveLength(1);
    return published.seen[0]?.liveTests as { noRunsLeft?: boolean; outOfTime?: boolean };
  };
  expect(await record(true)).toMatchObject({ noRunsLeft: true });
  expect((await record(true)).outOfTime).toBeUndefined();
  expect((await record(false)).noRunsLeft).toBeUndefined();
});

// Once time runs out, the review keeps each gap a note; the batch cap's narrowing rule must not
// turn those gaps back into findings.
it("leaves noRunsLeft out once the attempt ran out of time for live tests", async () => {
  const stopped = { status: "inconclusive" as const, reason: "deadline" as const };
  const { host } = liveTestHost({ "sort-price": stopped, nothing: emptyResults });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(5 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();
  const record = published.seen[0]?.liveTests as { noRunsLeft?: boolean; outOfTime?: boolean };
  expect(record.outOfTime).toBe(true);
  expect(record.noRunsLeft).toBeUndefined();
});

it("never counts a case the site blocked on the browser's egress against the tool", async () => {
  const { host, batches } = liveTestHost({ "sort-price": { status: "inconclusive", reason: "site_block" } });
  const file = withPassing(cases, 1);
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();

  expect(batches).toHaveLength(1);
  const blocked = (resultOf(f.requests[1], "run")["cases"] as { id: string }[]).find(
    (testCase) => testCase.id === "sort-price",
  );
  expect(blocked).toMatchObject({ status: "inconclusive", got: "site_block" });
  expect(published.seen[0]?.coverage).toContain("3 pass, 1 fail, 1 inconclusive;");
});

// A request that says to stop at blocks speaks of the tool's own runs, not of a test browser the
// host opened on its own exit, so a site block there never ends the build as caller_input.
it("refuses caller_input after the site blocked a test browser, and the build goes on to publish", async () => {
  const { host } = liveTestHost({
    "sort-price": { status: "inconclusive", reason: "site_block" },
    nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
  });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        // Two lanes: only the second lane's first case, sort-price, runs cold.
        call("live_tests", { ...runAll, maxWorkers: 2 }, "run"),
        call("execute", example, "example"),
        call(
          "report_blocked",
          {
            reason: "caller_input",
            explanation: "The site blocked one test search, and the request says to stop at a block.",
            intent: "The request says if the site shows a robot check, stop without getting around it.",
          },
          "blocked",
        ),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    {
      ...read,
      intent:
        "Search the catalog for a query. If the site shows a robot check or blocks access, stop without getting around it.",
    },
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "test/cases.json": JSON.stringify(withPassing(cases, 1)),
  });
  const outcome = await f.run();

  const ran = resultOf(f.requests[1], "run")["cases"] as { id: string; status: string }[];
  expect(ran.filter((testCase) => testCase.status === "pass")).toHaveLength(4);
  expect(ran.find((testCase) => testCase.id === "sort-price")).toMatchObject({
    status: "inconclusive",
    got: "site_block",
    start: "cold",
  });
  expect(resultOf(f.requests[3], "blocked")).toMatchObject({
    status: "blocked_refused",
    reason: "caller_input_site_block",
  });
  expect(published.seen).toHaveLength(1);
  expect(outcome.build).toBe("published");
});

it("runs nothing when Guardian denies the batch, and says why", async () => {
  const { host, batches } = liveTestHost(
    {},
    {
      status: "review_denied",
      reviewId: "review_denied_batch",
      rationale: "Case repeat-1 guesses an order number.",
    },
  );
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
  await f.run();
  // The host never sends Guardian the cases it denied again, before the review either.
  expect(batches).toHaveLength(1);
  expect(resultOf(f.requests[1], "run")).toMatchObject({
    status: "review_denied",
    rationale: "Case repeat-1 guesses an order number.",
  });
  const record = published.seen[0]?.liveTests as { cases: { results: { playwright: { status: string } } }[] };
  expect(record.cases.every((testCase) => testCase.results.playwright.status === "not_run")).toBe(true);
});

it.each(["ReviewDenied", "ReviewUnavailable"] as const)(
  "reports %s from schema review before validating the pagination case",
  async (code) => {
    const { host, batches } = liveTestHost({});
    const f = await fixture(
      (_request, index) => index === 0 ? call("live_tests", runAll, "run") : prose(),
      {
        liveTests: {
          ...host,
          schemas: () => Effect.fail(new MintFailure({ code })),
        },
        deadline: Deadline.after(30 * 60_000),
        reviewAndExecute: completedExample,
      },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(cases) });
    await f.run();
    expect(resultOf(f.requests[1], "run")).toMatchObject({
      status: code === "ReviewDenied" ? "review_denied" : "review_unavailable",
    });
    expect(batches).toHaveLength(0);
  },
);

const httpSource = "export default { name: 'search_catalog_http' };\n";
const runHttp = { action: "run", entrypoint: "src/tool-http.mjs", cases: null, maxWorkers: 3 };
const planOf = (entrypoint: string) => ({ action: "plan", entrypoint, cases: null, maxWorkers: null });
const statuses = (result: Record<string, unknown>) =>
  Object.fromEntries(
    (result["cases"] as { id: string; status: string }[]).map((testCase) => [testCase.id, testCase.status]),
  );

// A read signed out runs the same cases as a batch on both versions. Each version keeps its own
// results: a batch on the HTTP version neither replaces nor stales the Playwright version's.
it("runs the cases as a batch on each version, and each version keeps its own results", async () => {
  const { host, batches } = liveTestHost((batch) =>
    batch === 0
      ? {
          "sort-price": { status: "failed", errorClass: "TimeoutError", message: "Timed out" },
          nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
        }
      : {
          nothing: {
            status: "failed",
            errorClass: "OperationFailure",
            message: "Unexpected status 500",
            frame: "src/tool-http.mjs:9",
          },
        },
  );
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "example"),
        call("live_tests", runAll, "run_playwright"),
        call("live_tests", runHttp, "run_http"),
        call("live_tests", planOf("src/tool.ts"), "plan_playwright"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "test/cases.json": JSON.stringify(cases),
  });
  await f.run();

  expect(batches.map((batch) => batch.entrypoint)).toEqual(["src/tool.ts", "src/tool-http.mjs"]);
  const both = { "repeat-1": "pass", "page-2": "pass" };
  expect(statuses(resultOf(f.requests[3], "run_http"))).toEqual({
    ...both,
    "sort-price": "pass",
    nothing: "fail",
  });
  // After the HTTP batch, the Playwright version's results stand as they ran.
  expect(statuses(resultOf(f.requests[4], "plan_playwright"))).toEqual({
    ...both,
    "sort-price": "fail",
    nothing: "pass",
  });

  // The record shows each case's result on each version, against that version's own source.
  const record = published.seen[0]?.liveTests as {
    versions: { version: string; entrypoint: string }[];
    cases: { id: string; results: Record<string, { status: string }> }[];
  };
  expect(record.versions.map(({ version, entrypoint }) => [version, entrypoint])).toEqual([
    ["playwright", "src/tool.ts"],
    ["http", "src/tool-http.mjs"],
  ]);
  const byCase = Object.fromEntries(
    record.cases.map((testCase) => [
      testCase.id,
      [testCase.results["playwright"]?.status, testCase.results["http"]?.status],
    ]),
  );
  expect(byCase).toEqual({
    "repeat-1": ["pass", "pass"],
    "sort-price": ["fail", "pass"],
    nothing: ["pass", "fail"],
    "page-2": ["pass", "pass"],
  });
  expect(published.seen[0]?.coverage).toContain(
    "HTTP version (src/tool-http.mjs): 3 pass, 1 fail, 0 inconclusive; 1 passed cold.",
  );
});

// An HTTP version's BrowserNeeded passes only on a case the Playwright version passed in this
// attempt, which a host then runs for it; on any other case it is the tool's failure.
it("passes an HTTP version's BrowserNeeded only on a case the Playwright version passed", async () => {
  const handedOver = { status: "failed", errorClass: "BrowserNeeded", message: "Sorted only on the page" } as const;
  const { host } = liveTestHost((batch) =>
    batch === 0
      ? { "sort-price": { status: "failed", errorClass: "TimeoutError", message: "Timed out" } }
      : { "repeat-1": handedOver, "sort-price": handedOver },
  );
  const hostVerdicts = new Map<string, string | undefined>();
  const f = await fixture(
    (_request, index) =>
      [call("live_tests", runAll, "run_playwright"), call("live_tests", runHttp, "run_http")][index] ??
      prose(),
    {
      liveTests: {
        ...host,
        run: (batch) =>
          host.run(batch).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (batch.entrypoint === "src/tool-http.mjs" && result.status === "ran")
                  for (const run of result.cases) hostVerdicts.set(run.id, batch.verdictOf?.(run));
              }),
            ),
          ),
      },
      deadline: Deadline.after(30 * 60_000),
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "test/cases.json": JSON.stringify(cases),
  });
  await f.run();
  expect(statuses(resultOf(f.requests[2], "run_http"))).toMatchObject({
    "repeat-1": "pass",
    "sort-price": "fail",
  });
  expect(Object.fromEntries(hostVerdicts)).toMatchObject({
    "repeat-1": "pass",
    "sort-price": "fail",
  });
});

/** A scripted minter that checkpoints before each model call, as a host's recovery store does. */
const checkpointingMinter = (respondTo: (index: number) => ModelResponse) => {
  const requests: ModelRequest[] = [];
  const recoveryFactory: MintRecoveryFactory = (store) =>
    Effect.succeed({
      model: (state, counters, invoke) =>
        store
          .save({ version: 1, sdkVersion: "0.18.0", sdkState: state(), ...counters, tools: [] })
          .pipe(Effect.zipRight(invoke)),
      tool: (_call, invoke) => invoke,
    });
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
  return { requests, model: makeOpenAIMinter(provider, "medium", {}, { recoveryFactory }) };
};

// A checkpoint from an older release keeps results without an entrypoint: a worker that takes
// it over restores them as the Playwright version's, and the HTTP version has run nothing yet.
it("restores an older checkpoint's results as the Playwright version's", async () => {
  const { host } = liveTestHost({
    nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
  });
  const checkpoints: { agent: MintAgentSnapshot; harness: MintHarnessSnapshot }[] = [];
  const files = {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "test/cases.json": JSON.stringify(cases),
  };
  const before = checkpointingMinter(
    (index) =>
      [call("execute", example, "example"), call("live_tests", runAll, "run")][index] ?? prose(),
  );
  const first = await fixture(() => prose(), {
    model: before.model,
    liveTests: host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: completedExample,
    agentRecovery: {
      save: (agent, harness) =>
        Effect.sync(() => {
          checkpoints.push({ agent, harness });
        }),
    },
  }, read);
  await writeWorkspace((first.workspace as unknown as { root: string }).root, files);
  await first.run().catch(() => undefined);
  const saved = checkpoints.find((checkpoint) => (checkpoint.harness.liveTests ?? []).length > 0);
  if (saved === undefined) throw new Error("No checkpoint with live test results");
  // What an older release wrote: the same results, with no entrypoint.
  const older = Schema.decodeUnknownSync(MintHarnessSnapshot)(
    JSON.parse(
      JSON.stringify({
        ...saved.harness,
        liveTests: saved.harness.liveTests?.map(({ entrypoint: _entrypoint, ...record }) => record),
      }),
    ),
  );
  expect(older.liveTests?.some((record) => record.entrypoint !== undefined)).toBe(false);

  const published = publications();
  const after = checkpointingMinter(
    (index) =>
      [
        call("live_tests", planOf("src/tool.ts"), "plan_playwright"),
        call("live_tests", planOf("src/tool-http.mjs"), "plan_http"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
  );
  const second = await fixture(() => prose(), {
    model: after.model,
    liveTests: host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: completedExample,
    publish: published.publish,
    agentRecovery: { initial: { agent: saved.agent, harness: older }, save: () => Effect.void },
  }, read);
  await writeWorkspace((second.workspace as unknown as { root: string }).root, files);
  await second.run();
  const pass = { "repeat-1": "pass", "sort-price": "pass", nothing: "pass", "page-2": "pass" };
  expect(statuses(resultOf(after.requests[1], "plan_playwright"))).toEqual(pass);
  expect(statuses(resultOf(after.requests[2], "plan_http"))).toEqual(
    Object.fromEntries(Object.keys(pass).map((id) => [id, "not_run"])),
  );
  const record = published.seen[0]?.liveTests as {
    cases: { results: Record<string, { status: string }> }[];
  };
  expect(record.cases.map((testCase) => testCase.results["playwright"]?.status)).toEqual(
    Object.values(pass),
  );
  // Before the review the host ran the HTTP version's cases, which had run nothing.
  expect(record.cases.map((testCase) => testCase.results["http"]?.status)).toEqual(
    Object.values(pass),
  );
});

// A count's honest answer to an input that matches nothing is zero, a filled value the judge reads
// as a result, never as empty. The minter marks that case `noMatch`, and the record says so.
const countSchemas = {
  input: {
    type: "object",
    required: ["month", "year"],
    properties: {
      month: { type: "integer", minimum: 1, maximum: 12 },
      year: { type: "integer" },
    },
  },
  output: {
    type: "object",
    required: ["month", "year", "start_date", "end_date", "review_count"],
    properties: {
      month: { type: "integer" },
      year: { type: "integer" },
      start_date: { type: "string" },
      end_date: { type: "string" },
      review_count: { type: "integer" },
    },
  },
};
const monthCount = (month: number, count: number) => ({
  status: "completed" as const,
  output: {
    month,
    year: 2024,
    start_date: `2024-0${month}-01`,
    end_date: `2024-0${month}-28`,
    review_count: count,
  },
});
const countCases = (noMatch: boolean) => ({
  cases: [
    {
      id: "busy-month",
      purpose: "A month the site lists reviews for.",
      input: { month: 4, year: 2024 },
      expect: "result",
    },
    {
      id: "quiet-month",
      purpose: "A month the site lists no reviews for; its filtered list shows a total of 0.",
      input: { month: 2, year: 2024 },
      expect: "result",
      ...(noMatch ? { noMatch: true } : {}),
    },
  ],
});
const countFinish = {
  ...finish,
  metadata: { name: "count_reviews", description: "Count a month's reviews" },
};

it("keeps a case marked noMatch in the publication record, and marking a passed case keeps its result", async () => {
  const { host } = liveTestHost(
    { "busy-month": monthCount(4, 351), "quiet-month": monthCount(2, 0) },
    undefined,
    { schemasNow: () => countSchemas },
  );
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      // After the batch passed, the minter marks its zero case as the no-match case.
      if (index === 2)
        await writeWorkspace(root, { "test/cases.json": JSON.stringify(countCases(true)) });
      return (
        [
          call("execute", example, "example"),
          call("live_tests", runAll, "run"),
          call("live_tests", plan, "plan"),
          call("finish_build", countFinish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "test/cases.json": JSON.stringify(countCases(false)),
  });
  const outcome = await f.run();

  // The zero is a result, as before, and the case passes as one.
  const ran = resultOf(f.requests[2], "run")["cases"] as Record<string, unknown>[];
  expect(ran.find((testCase) => testCase["id"] === "quiet-month")).toMatchObject({
    status: "pass",
    got: "a result",
  });
  // The flag describes the case, as its purpose does: adding it leaves the result standing.
  const planned = resultOf(f.requests[3], "plan")["cases"] as Record<string, unknown>[];
  expect(planned.find((testCase) => testCase["id"] === "quiet-month")).toMatchObject({
    status: "pass",
    noMatch: true,
  });
  expect(planned.find((testCase) => testCase["id"] === "busy-month")).not.toHaveProperty("noMatch");

  expect(outcome.build).toBe("published");
  const record = published.seen[0]?.liveTests as {
    cases: { id: string; noMatch?: boolean; results: Record<string, { status: string }> }[];
  };
  expect(record.cases.find((testCase) => testCase.id === "quiet-month")).toMatchObject({
    noMatch: true,
    results: { playwright: { status: "pass" } },
  });
  // A case without the flag is recorded as it always was.
  expect(record.cases.find((testCase) => testCase.id === "busy-month")).not.toHaveProperty(
    "noMatch",
  );
});

// A read that left out most of the rows it read still returned results, so its case passes. Once
// skipped_items is over a quarter of what it read, the minter is asked whether it means to, until
// the case says why.
it("flags, without failing, a case whose output left out over a quarter of the items it read", async () => {
  const page = (names: readonly string[], skipped: number) => ({
    status: "completed" as const,
    output: {
      results: names.map((name) => ({ name })),
      has_next_page: false,
      next_cursor: null,
      skipped_items: skipped,
    },
  });
  const note = "Three of the page's four tiles are ads with no name, id or link.";
  const file = (noted: boolean) =>
    JSON.stringify({
      cases: [
        {
          id: "most-skipped",
          purpose: "Four lamps.",
          input: { query: "lamp" },
          expect: "result",
          ...(noted ? { skipped_note: note } : {}),
        },
        { id: "few-skipped", purpose: "Four seats, one ad.", input: { query: "seat" }, expect: "result" },
      ],
    });
  const record = await batchesThenPublish(
    { "most-skipped": page(["Lamp"], 3), "few-skipped": page(["Chair", "Stool", "Bench", "Sofa"], 1) },
    [{ "src/tool.ts": toolSource, "test/cases.json": file(false) }, { "test/cases.json": file(true) }],
  );
  const [first, second] = record.replies.map((reply) => reply["cases"] as Record<string, unknown>[]);
  const verdictOf = (cases: Record<string, unknown>[] | undefined, id: string) =>
    cases?.find((testCase) => testCase["id"] === id);
  expect(verdictOf(first, "most-skipped")).toMatchObject({
    status: "pass",
    got: "results (1)",
    detail:
      "Are you sure the tool should leave out 3 of the 4 items it read (skipped_items)? Keep every item whose name, id or link can be read.",
  });
  expect(verdictOf(first, "few-skipped")).toMatchObject({ status: "pass" });
  expect(verdictOf(first, "few-skipped")).not.toHaveProperty("detail");
  // Once the case says why, it is no longer flagged.
  expect(verdictOf(second, "most-skipped")).toMatchObject({ status: "pass" });
  expect(verdictOf(second, "most-skipped")).not.toHaveProperty("detail");
  expect(record.retired).toEqual([]);
  expect(record).toMatchObject({
    cases: [
      { id: "most-skipped", skipped_note: note, results: { playwright: { status: "pass" } } },
      { id: "few-skipped", results: { playwright: { status: "pass" } } },
    ],
  });
});

// A whole-catalog read can return megabytes. The plan shows a named case's output
// whole only while it is small; a larger one is saved as a workspace file and the plan shows its
// digest, so one plan never carries more than the host returns for any result.
it("shows a named case's multi-megabyte output as a digest naming the file that holds it", async () => {
  const catalog = {
    results: Array.from({ length: 12_000 }, (_unused, index) => ({
      name: `Synthetic item ${index}`,
      description: `A synthetic description of item ${index}. `.repeat(8),
      price: { amount: 5 + (index % 40), currency: "USD" },
    })),
    has_next_page: false,
    next_cursor: null,
  };
  const { host } = liveTestHost({
    "repeat-1": { status: "completed", output: catalog },
    nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
  });
  const saved = new Map<string, string>();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "example"),
        call("live_tests", runAll, "run"),
        call("live_tests", { ...plan, cases: ["repeat-1", "nothing"] }, "plan"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      saveResult: (path, text) =>
        Effect.sync(() => {
          saved.set(path, text);
        }),
    },
    read,
  );
  await writeWorkspace((f.workspace as unknown as { root: string }).root, {
    "src/tool.ts": toolSource,
    "test/cases.json": JSON.stringify(cases),
  });
  await f.run();

  const catalogBytes = new TextEncoder().encode(JSON.stringify(catalog)).byteLength;
  expect(catalogBytes).toBeGreaterThan(4_000_000);
  const afterPlan = f.requests.find((request) =>
    JSON.stringify(request.input).includes('"callId":"plan"'),
  );
  const planned = resultOf(afterPlan, "plan");
  // The whole plan stays within the most the host returns for one result.
  expect(new TextEncoder().encode(JSON.stringify(planned)).byteLength).toBeLessThan(
    resultHardCapBytes,
  );
  const shown = planned["cases"] as Record<string, unknown>[];
  // A small output comes back whole, as before.
  expect(shown.find((testCase) => testCase["id"] === "nothing")).toMatchObject({
    output: { results: [], has_next_page: false, next_cursor: null },
  });
  // A large one comes back as its size, shape and first items, naming the file with all of it.
  const large = shown.find((testCase) => testCase["id"] === "repeat-1");
  expect(large).not.toHaveProperty("output");
  const digest = large?.["outputDigest"] as { totalBytes: number; path: string; shape: unknown };
  expect(digest.totalBytes).toBe(catalogBytes);
  expect(digest.shape).toMatchObject({ fields: { results: { type: "array", length: 12_000 } } });
  expect(JSON.parse(saved.get(digest.path) ?? "null")).toEqual(catalog);
  // Cases the plan did not name show no output at all.
  expect(shown.find((testCase) => testCase["id"] === "sort-price")).not.toHaveProperty(
    "outputDigest",
  );
});

/** A list output of `count` synthetic items, about 190 bytes each. */
const itemsOutput = (count: number, tag: string) => ({
  results: Array.from({ length: count }, (_unused, index) => ({
    name: `Synthetic ${tag} item ${index}`,
    description: `A synthetic description of ${tag} item ${index}. `.repeat(3),
  })),
  has_next_page: false,
  next_cursor: null,
});

/**
 * Runs every case in `ids` once, each returning `outputs[id]`, then a plan naming them all, and
 * returns the plan's cases by id and the files the host saved (none without `saveResult`).
 */
const planNaming = async (
  outputs: Readonly<Record<string, unknown>>,
  options: { readonly saves: boolean },
) => {
  const ids = Object.keys(outputs);
  const { host } = liveTestHost(
    Object.fromEntries(
      ids.map((id) => [id, { status: "completed" as const, output: outputs[id] }]),
    ),
  );
  const saved = new Map<string, string>();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "example"),
        call("live_tests", runAll, "run"),
        call("live_tests", { ...plan, cases: ids }, "plan"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      ...(options.saves
        ? {
            saveResult: (path: string, text: string) =>
              Effect.sync(() => {
                saved.set(path, text);
              }),
          }
        : {}),
    },
    read,
  );
  await writeWorkspace((f.workspace as unknown as { root: string }).root, {
    "src/tool.ts": toolSource,
    "test/cases.json": JSON.stringify({
      cases: ids.map((id) => ({
        id,
        purpose: "A query that returns many results.",
        input: { query: id },
        expect: "result",
      })),
    }),
  });
  await f.run();
  const afterPlan = f.requests.find((request) =>
    JSON.stringify(request.input).includes('"callId":"plan"'),
  );
  const planned = resultOf(afterPlan, "plan");
  const byId = new Map(
    (planned["cases"] as Record<string, unknown>[]).map((testCase) => [
      String(testCase["id"]),
      testCase,
    ]),
  );
  return { planned, byId, saved };
};

it("shows a plan's outputs whole until their budget is spent, then only where each is saved", async () => {
  // Four outputs of about 12 KiB, each small enough to come back whole on its own.
  const outputs = Object.fromEntries(
    ["first", "second", "third", "fourth"].map((id) => [id, itemsOutput(64, id)]),
  );
  const { planned, byId, saved } = await planNaming(outputs, { saves: true });

  expect(new TextEncoder().encode(JSON.stringify(planned)).byteLength).toBeLessThan(
    resultHardCapBytes,
  );
  expect(byId.get("first")?.["output"]).toEqual(outputs["first"]);
  expect(byId.get("second")?.["output"]).toEqual(outputs["second"]);
  // Past the budget a case shows its size and the file holding all of it, never the output.
  for (const id of ["third", "fourth"]) {
    const testCase = byId.get(id);
    expect(testCase).not.toHaveProperty("output");
    const digest = testCase?.["outputDigest"] as { kind: string; path: string };
    expect(digest.kind).toBe("result_saved");
    expect(JSON.parse(saved.get(digest.path) ?? "null")).toEqual(outputs[id]);
  }
});

it("shows a large output's first part when the host saves no results, and omits it past the budget", async () => {
  const outputs = { large: itemsOutput(20_000, "large"), later: itemsOutput(20_000, "later") };
  const { planned, byId } = await planNaming(outputs, { saves: false });

  expect(new TextEncoder().encode(JSON.stringify(planned)).byteLength).toBeLessThan(
    resultHardCapBytes,
  );
  const first = byId.get("large")?.["outputDigest"] as { kind: string; excerpt: string };
  expect(first.kind).toBe("result_truncated");
  expect(first.excerpt).toContain("Synthetic large item 0");
  // The first part fills most of the budget, so the next case shows only its size.
  const next = byId.get("later")?.["outputDigest"] as { kind: string; totalBytes: number };
  expect(next.kind).toBe("result_omitted");
  expect(next.totalBytes).toBe(new TextEncoder().encode(JSON.stringify(outputs.later)).byteLength);
  expect(byId.get("later")).not.toHaveProperty("output");
});

it("saves the outputs of two cases whose ids differ only in punctuation to files of their own", async () => {
  const outputs = { "store.one": itemsOutput(200, "dotted"), store_one: itemsOutput(200, "plain") };
  const { byId, saved } = await planNaming(outputs, { saves: true });

  const paths = ["store.one", "store_one"].map(
    (id) => (byId.get(id)?.["outputDigest"] as { path: string }).path,
  );
  expect(new Set(paths).size).toBe(2);
  expect(JSON.parse(saved.get(paths[0] ?? "") ?? "null")).toEqual(outputs["store.one"]);
  expect(JSON.parse(saved.get(paths[1] ?? "") ?? "null")).toEqual(outputs.store_one);
});

it("keeps a case's noMatch in its result across a takeover", async () => {
  const { host } = liveTestHost(
    { "busy-month": monthCount(4, 351), "quiet-month": monthCount(2, 0) },
    undefined,
    { schemasNow: () => countSchemas },
  );
  const checkpoints: MintHarnessSnapshot[] = [];
  const minter = checkpointingMinter(
    (index) =>
      [call("execute", example, "example"), call("live_tests", runAll, "run")][index] ?? prose(),
  );
  const f = await fixture(() => prose(), {
    model: minter.model,
    liveTests: host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: completedExample,
    agentRecovery: {
      save: (_agent, harness) =>
        Effect.sync(() => {
          checkpoints.push(harness);
        }),
    },
  }, read);
  await writeWorkspace((f.workspace as unknown as { root: string }).root, {
    "src/tool.ts": toolSource,
    "test/cases.json": JSON.stringify(countCases(true)),
  });
  await f.run().catch(() => undefined);
  const saved = checkpoints.find((harness) => (harness.liveTests ?? []).length > 0);
  if (saved === undefined) throw new Error("No checkpoint with live test results");
  const restored = Schema.decodeUnknownSync(MintHarnessSnapshot)(JSON.parse(JSON.stringify(saved)));
  expect(restored.liveTests?.find((result) => result.id === "quiet-month")).toMatchObject({
    expect: "result",
    noMatch: true,
  });
  expect(restored.liveTests?.find((result) => result.id === "busy-month")).not.toHaveProperty(
    "noMatch",
  );
});

const signInStep = { ...example, purpose: "authenticate", entrypoint: "src/sign-in.ts" };
const signingIn: MintDependencies["reviewAndExecute"] = (input, beforeDispatch) =>
  input.purpose === "authenticate"
    ? (beforeDispatch?.(readAllow) ?? Effect.void).pipe(
        Effect.as({
          executionId: "sign_in_one",
          status: "completed" as const,
          effect: "verified" as const,
          authentication: { state: "authenticated" as const, effect: "verified" as const },
          observations: {},
        }),
      )
    : completedExample(input, beforeDispatch);

// A signed-in read sets every optional input its example left unset in one combined case, and may
// run up to four distinct inputs in all. Running an input again, after a fix or on the HTTP
// version, is free; a batch that would add a fifth input is refused and runs nothing.
const combined = {
  cases: [
    {
      id: "every-filter",
      purpose: "The sort and in-stock filter the example left unset, set from its own rows; each row shows both.",
      input: { query: "lamp", sort: "price_low", in_stock: true },
      expect: "result",
      next_page: true,
    },
    {
      id: "other-sort",
      purpose: "The descending sort opens a results page laid out differently.",
      input: { query: "lamp", sort: "price_high" },
      expect: "result",
    },
  ],
  notTested: [{ what: "A query with no results", reason: "A signed-in read runs its combined case only." }],
};
const thirdCase = { id: "third", purpose: "Another query.", input: { query: "desk" }, expect: "result" };
/** Three more inputs, one past what a signed-in read that ran two may still run. */
const overLimitCases = [
  thirdCase,
  { id: "fourth", purpose: "Another query.", input: { query: "chair" }, expect: "result" },
  { id: "fifth", purpose: "Another query.", input: { query: "sofa" }, expect: "result" },
];
const filterIgnored = {
  status: "failed" as const,
  errorClass: "InputNotApplied",
  message: "The in-stock filter did not apply.",
  frame: "src/tool.ts:4",
};

it("runs a signed-in read's combined filter case on its signed-in browser and refuses a fifth input", async () => {
  const { host, batches } = liveTestHost((batch) =>
    batch === 0 ? { "every-filter": filterIgnored } : {},
  );
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 3)
        await writeWorkspace(root, {
          "test/cases.json": JSON.stringify({ ...combined, cases: [...combined.cases, ...overLimitCases] }),
        });
      // The fix for the ignored filter.
      if (index === 4) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "fixed";\n` });
      return (
        [
          call("execute", signInStep, "sign_in"),
          call("execute", example, "example"),
          call("live_tests", runAll, "run"),
          call("live_tests", { ...runAll, cases: ["third", "fourth", "fifth"] }, "third"),
          call("live_tests", { ...runAll, cases: ["every-filter"] }, "rerun"),
          call("live_tests", { ...runHttp, cases: ["every-filter", "other-sort"] }, "http"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: signingIn,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(combined),
  });
  await f.run();

  // The first passing example reminds a signed-in read of its combined case too.
  expect(resultOf(f.requests[2], "example")["testPlan"]).toMatchObject({ plannedCases: 2 });
  // Two inputs run, on the build's own signed-in browser only.
  expect(statuses(resultOf(f.requests[3], "run"))).toEqual({
    "every-filter": "fail",
    "other-sort": "pass",
  });
  // A batch that would add a fifth input runs nothing.
  expect(resultOf(f.requests[4], "third")).toMatchObject({ status: "limit" });
  // The same input again after the fix, and on the HTTP version, runs.
  expect(statuses(resultOf(f.requests[5], "rerun"))).toEqual({ "every-filter": "pass" });
  expect(statuses(resultOf(f.requests[6], "http"))).toEqual({
    "every-filter": "pass",
    "other-sort": "pass",
  });
  // Before the review the host runs again only other-sort, stale after the fix: an input the
  // build already ran. The cases whose inputs never ran would spend the account's few.
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.id))).toEqual([
    ["every-filter", "other-sort"],
    ["every-filter"],
    ["every-filter", "other-sort"],
    ["other-sort"],
  ]);
  expect(batches.every((batch) => batch.signedIn === true && batch.workers === 1)).toBe(true);
  // Page two runs within the combined case, through the cursor page one returned.
  expect(batches[0]?.cases[0]?.nextPage).toEqual({ inputField: "cursor", outputField: "next_cursor" });

  // Publication gets the host's record of the signed-in cases, marked as a signed-in read's.
  const record = published.seen[0]?.liveTests as {
    signedIn?: boolean;
    cases: { id: string; results: Record<string, { status: string }> }[];
  };
  expect(record.signedIn).toBe(true);
  expect(
    Object.fromEntries(
      record.cases.map((testCase) => [
        testCase.id,
        [testCase.results["playwright"]?.status, testCase.results["http"]?.status],
      ]),
    ),
  ).toEqual({
    // other-sort ran on the source before the fix, and the host ran it again on the fixed one.
    "every-filter": ["pass", "pass"],
    "other-sort": ["pass", "pass"],
    third: ["not_run", "not_run"],
    fourth: ["not_run", "not_run"],
    fifth: ["not_run", "not_run"],
  });
});

// Fails when the signed-in limit counts the agent's screened view of each input: cases that differ
// only in a value the projection masks counted as one input, and all of them ran.
it("counts a signed-in read's inputs as its cases file names them", async () => {
  const values = ["40711", "40712", "40713", "40714", "40715"];
  const { host, batches } = liveTestHost({});
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", runAll, "run"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: signingIn,
      projection: portableMintProjection(values),
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  const cases = values.map((session_id, index) => ({
    id: `case-${index}`,
    purpose: "One record by its id.",
    input: { query: "lamp", session_id },
    expect: "result",
  }));
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify({ cases }),
  });
  await f.run();
  expect(resultOf(f.requests[3], "run")).toMatchObject({ status: "limit" });
  expect(batches).toEqual([]);
});

/** Five cases on one input, each with another answer to the tool's season question. */
const seasonCases = ["o1", "o2", "o3", "o4", "o5"].map((season, index) => ({
  id: `season-${index}`,
  purpose: "Lamps for one season.",
  input: { query: "lamp" },
  answers: { season },
  expect: "result",
}));
const signedInFiles = (cases: readonly object[]) => ({
  "src/tool.ts": toolSource,
  "src/sign-in.ts": toolSource,
  "test/cases.json": JSON.stringify({ cases }),
});

it("counts a signed-in read's cases with other answers as inputs of their own", async () => {
  const { host, batches } = liveTestHost({});
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", runAll, "run"),
      ][index] ?? prose(),
    { liveTests: host, deadline: Deadline.after(30 * 60_000), reviewAndExecute: signingIn },
    read,
  );
  await writeWorkspace((f.workspace as unknown as { root: string }).root, signedInFiles(seasonCases));
  await f.run();
  expect(resultOf(f.requests[3], "run")).toMatchObject({ status: "limit" });
  expect(batches).toEqual([]);
});

it("keeps counting a signed-in read's answered inputs in its later batches", async () => {
  const { host, batches } = liveTestHost({});
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", { ...runAll, cases: seasonCases.slice(0, 4).map(({ id }) => id) }, "four"),
        call("live_tests", { ...runAll, cases: ["season-4"] }, "fifth"),
      ][index] ?? prose(),
    { liveTests: host, deadline: Deadline.after(30 * 60_000), reviewAndExecute: signingIn },
    read,
  );
  await writeWorkspace((f.workspace as unknown as { root: string }).root, signedInFiles(seasonCases));
  await f.run();
  expect(batches).toHaveLength(1);
  expect(resultOf(f.requests[4], "fifth")).toMatchObject({ status: "limit" });
});

it("runs a signed-in read's answered cases again before review once its source changed", async () => {
  const { host, batches } = liveTestHost({});
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 3) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "fixed";\n` });
      return (
        [
          call("execute", signInStep, "sign_in"),
          call("execute", example, "example"),
          call("live_tests", runAll, "run"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: signingIn,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, signedInFiles(seasonCases.slice(0, 2)));
  await f.run();
  expect(batches.map((batch) => batch.cases.map(({ id }) => id))).toEqual([
    ["season-0", "season-1"],
    ["season-0", "season-1"],
  ]);
});

it("counts a signed-in read's test inputs across live_tests and execute", async () => {
  const { host, batches } = liveTestHost({});
  const ran: (string | undefined)[] = [];
  const test = (testInput: object) => ({
    ...example,
    purpose: "test",
    testInput: JSON.stringify(testInput),
  });
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", { ...runAll, cases: ["every-filter"] }, "batch"),
        call("execute", test({ query: "lamp", sort: "price_high" }), "second"),
        call("execute", test({ query: "desk" }), "third"),
        call("execute", test({ query: "chair" }), "fourth"),
        call("execute", test({ query: "sofa" }), "fifth"),
        // The second input again, its keys in another order: no new input.
        call("execute", test({ sort: "price_high", query: "lamp" }), "again"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: (input, beforeDispatch) => {
        if (input.purpose === "test") ran.push(input.testInput);
        return signingIn(input, beforeDispatch);
      },
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(combined),
  });
  await f.run();
  expect(batches).toHaveLength(1);
  expect(resultOf(f.requests[7], "fifth")).toMatchObject({ status: "unsupported" });
  expect(ran.map((input) => JSON.parse(input ?? "null") as unknown)).toEqual([
    { query: "lamp", sort: "price_high" },
    { query: "desk" },
    { query: "chair" },
    { sort: "price_high", query: "lamp" },
  ]);
});

// A takeover keeps a signed-in read's count: an input that ran before it runs again without adding
// to it, and a batch that would take it past four distinct inputs stays refused.
it("keeps a signed-in read's counted inputs across a takeover", async () => {
  const { host, batches } = liveTestHost({}, undefined, { carriesPassedCases: true });
  const checkpoints: { agent: MintAgentSnapshot; harness: MintHarnessSnapshot }[] = [];
  const files = {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify({ ...combined, cases: [...combined.cases, ...overLimitCases] }),
  };
  const before = checkpointingMinter(
    (index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", { ...runAll, cases: ["every-filter", "other-sort"] }, "run"),
        call("live_tests", { ...runAll, cases: ["every-filter"] }, "carry"),
      ][index] ?? prose(),
  );
  const first = await fixture(() => prose(), {
    model: before.model,
    liveTests: host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: signingIn,
    agentRecovery: {
      save: (agent, harness) =>
        Effect.sync(() => {
          checkpoints.push({ agent, harness });
        }),
    },
  }, read);
  await writeWorkspace((first.workspace as unknown as { root: string }).root, files);
  await first.run().catch(() => undefined);
  const saved = checkpoints.find((checkpoint) => (checkpoint.harness.liveTests ?? []).length > 0);
  if (saved === undefined) throw new Error("No checkpoint with live test results");
  // The checkpoint round-trips as a stored one does.
  const stored = Schema.decodeUnknownSync(MintHarnessSnapshot)(
    JSON.parse(JSON.stringify(saved.harness)),
  );

  const after = checkpointingMinter(
    (index) =>
      [
        call("live_tests", { ...runAll, cases: ["every-filter"] }, "again"),
        call("live_tests", { ...runAll, cases: ["third", "fourth", "fifth"] }, "third"),
      ][index] ?? prose(),
  );
  const second = await fixture(() => prose(), {
    model: after.model,
    liveTests: host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: signingIn,
    agentRecovery: { initial: { agent: saved.agent, harness: stored }, save: () => Effect.void },
  }, read);
  await writeWorkspace((second.workspace as unknown as { root: string }).root, files);
  await second.run().catch(() => undefined);
  // In the attempt that ran it, a case that passed on the same source comes back carried.
  expect(resultOf(before.requests[4], "carry")).toMatchObject({ carried: ["every-filter"] });
  expect(statuses(resultOf(after.requests[1], "again"))).toEqual({ "every-filter": "pass" });
  expect(resultOf(after.requests[2], "third")).toMatchObject({ status: "limit" });
  // A takeover holds no outputs from the case that passed before it, so the case runs again.
  expect(resultOf(after.requests[1], "again")).not.toHaveProperty("carried");
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.id))).toEqual([
    ["every-filter", "other-sort"],
    ["every-filter"],
  ]);
});

// A host on the contract before signed-in batches never declares them, and would run a signed-in
// read's cases on new browsers with no session: such a read keeps proving its tool with its example.
it("runs no live tests for a signed-in read on a host that does not support signed-in batches", async () => {
  const { host, batches } = liveTestHost({}, undefined, { signedInBatches: false });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", { ...runAll, cases: ["every-filter"] }, "run"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: signingIn,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(combined),
  });
  await f.run();
  // No test plan reminder after the example, the batch is refused, and nothing ran.
  expect(resultOf(f.requests[2], "example")["testPlan"]).toBeUndefined();
  expect(resultOf(f.requests[3], "run")).toMatchObject({ status: "unavailable" });
  expect(batches).toHaveLength(0);
  expect(published.seen[0]?.liveTests).toBeUndefined();
});

it("runs no live tests for a write, signed in or not", async () => {
  const { host, batches } = liveTestHost({});
  const f = await fixture(
    (_request, index) =>
      [call("execute", signInStep, "sign_in"), call("live_tests", runAll, "run")][index] ?? prose(),
    { liveTests: host, deadline: Deadline.after(30 * 60_000), reviewAndExecute: signingIn },
    { ...read, effect: "write" },
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(combined),
  });
  await f.run();
  expect(resultOf(f.requests[2], "run")).toMatchObject({ status: "unavailable" });
  expect(batches).toHaveLength(0);
});

// A host that guides a repair's or a change's tests itself sets `noMaintenanceTestPlan`: their
// first passing example then carries no build test plan, while a build's still does.
it("gives maintenance no build test plan on a host that sets noMaintenanceTestPlan", async () => {
  const receiptIn = async (mode: "mint" | "maintenance") => {
    const { host } = liveTestHost({});
    const f = await fixture(
      (_request, index) =>
        [call("execute", example, "example"), call("finish_build", finish, "finish")][index] ??
        prose(),
      {
        liveTests: { ...host, noMaintenanceTestPlan: true },
        deadline: Deadline.after(30 * 60_000),
        reviewAndExecute: completedExample,
      },
      { ...read, mode, observations: { failure: "The results list did not load." } },
    );
    await writeWorkspace((f.workspace as unknown as { root: string }).root, {
      "src/tool.ts": toolSource,
    });
    await f.run();
    return resultOf(f.requests[1], "example");
  };
  expect((await receiptIn("maintenance"))["testPlan"]).toBeUndefined();
  expect((await receiptIn("mint"))["testPlan"]).toMatchObject({ plannedCases: 0 });
});

// Testing scope follows what the tool is now. A repair of a read that starts signed out runs its
// cases; once it signs in, it is a signed-in read held to four test inputs, and its publication
// carries only what ran signed in: here nothing, so the review judges its example.
it("holds a repair that signs in mid-build to the signed-in bound", async () => {
  const { host, batches } = liveTestHost({
    nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
  });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "before_sign_in"),
        call("execute", signInStep, "sign_in"),
        call("live_tests", runAll, "after_sign_in"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: signingIn,
      publish: published.publish,
    },
    { ...read, mode: "maintenance", observations: { failure: "The results list did not load." } },
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(withPassing(cases, 2)),
  });
  await f.run();
  expect(resultOf(f.requests[1], "before_sign_in")).toMatchObject({ status: "ran" });
  // Its cases hold five inputs, one more than a signed-in read runs.
  expect(resultOf(f.requests[3], "after_sign_in")).toMatchObject({ status: "limit" });
  expect(batches).toHaveLength(1);
  expect(published.seen).toHaveLength(1);
  expect(published.seen[0]?.liveTests).toBeUndefined();
  expect(published.seen[0]?.coverage).not.toContain("Host live tests");
});

const emptyResults = {
  status: "completed" as const,
  output: { results: [], has_next_page: false, next_cursor: null },
};
const httpFailure = {
  status: "failed" as const,
  errorClass: "OperationFailure",
  message: "Unexpected status 403",
  frame: "src/tool-http.mjs:9",
};

// An HTTP version ruled out at finish_build does not ship, so its failing batch results are
// neither recorded nor judged: the publication record lists the Playwright version alone.
it("leaves a ruled-out HTTP version's results out of the publication record", async () => {
  const { host } = liveTestHost((batch) =>
    batch === 0
      ? { nothing: emptyResults }
      : { "repeat-1": httpFailure, "sort-price": httpFailure, nothing: httpFailure, "page-2": httpFailure },
  );
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "example"),
        call("live_tests", runAll, "run_playwright"),
        call("live_tests", runHttp, "run_http"),
        call(
          "finish_build",
          {
            ...finish,
            httpVersion: {
              outcome: "ruled_out",
              signal: "bot_wall_on_page_fetch",
              note: "Every request to the results route returned a challenge page.",
            },
          },
          "finish",
        ),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "test/cases.json": JSON.stringify(cases),
  });
  const outcome = await f.run();
  expect(outcome.build).toBe("published");
  const record = published.seen[0]?.liveTests as {
    versions: { version: string }[];
    cases: { results: Record<string, { status: string }> }[];
    retired: unknown[];
  };
  expect(record.versions.map((entry) => entry.version)).toEqual(["playwright"]);
  expect(record.cases.every((testCase) => Object.keys(testCase.results).join() === "playwright")).toBe(
    true,
  );
  expect(record.cases.every((testCase) => testCase.results["playwright"]?.status === "pass")).toBe(true);
  expect(published.seen[0]?.coverage).not.toContain("HTTP version");
});

// An HTTP version the minter deleted after its batch failed does not ship either, so the record
// leaves it out as it does a ruled-out one: a version listed without its file would draw coverage
// findings no test can clear.
it("leaves a deleted HTTP version's results out of the publication record", async () => {
  const { host } = liveTestHost((batch) =>
    batch === 0
      ? { nothing: emptyResults }
      : { "repeat-1": httpFailure, "sort-price": httpFailure, nothing: httpFailure, "page-2": httpFailure },
  );
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      // The agent deletes the HTTP version after its batch failed, then publishes.
      if (index === 3) await rm(join(root, "src/tool-http.mjs"));
      return (
        [
          call("execute", example, "example"),
          call("live_tests", runAll, "run_playwright"),
          call("live_tests", runHttp, "run_http"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "test/cases.json": JSON.stringify(cases),
  });
  const outcome = await f.run();
  expect(outcome.build).toBe("published");
  const record = published.seen[0]?.liveTests as { versions: { version: string }[] };
  expect(record.versions.map((entry) => entry.version)).toEqual(["playwright"]);
  expect(published.seen[0]?.coverage).not.toContain("HTTP version");
});

// The latest HTTP batch ran a scratch file, while src/tool-http.mjs still ships: the record lists
// the HTTP version by its conventional file, whether the minter deleted the scratch file, rather
// than dropping it, or kept it, rather than naming a file that does not ship.
it.each([
  { scratch: "deleted", remove: true },
  { scratch: "kept", remove: false },
])(
  "lists a shipping HTTP version by its file when its latest batch ran a scratch file, $scratch",
  async ({ remove }) => {
    const { host } = liveTestHost((batch) =>
      batch === 0
        ? { nothing: emptyResults }
        : { "repeat-1": httpFailure, "sort-price": httpFailure, nothing: httpFailure, "page-2": httpFailure },
    );
    const published = publications();
    let root = "";
    const f = await fixture(
      async (_request, index) => {
        if (index === 3 && remove) await rm(join(root, "src/scratch-http.mjs"));
        return (
          [
            call("execute", example, "example"),
            call("live_tests", runAll, "run_playwright"),
            call("live_tests", { ...runHttp, entrypoint: "src/scratch-http.mjs" }, "run_scratch"),
            call("finish_build", finish, "finish"),
          ][index] ?? prose()
        );
      },
      {
        liveTests: host,
        deadline: Deadline.after(30 * 60_000),
        reviewAndExecute: completedExample,
        publish: published.publish,
      },
      read,
    );
    root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, {
      "src/tool.ts": toolSource,
      "src/tool-http.mjs": httpSource,
      "src/scratch-http.mjs": httpSource,
      "test/cases.json": JSON.stringify(cases),
    });
    const outcome = await f.run();
    expect(outcome.build).toBe("published");
    const record = published.seen[0]?.liveTests as {
      versions: { version: string; entrypoint?: string }[];
    };
    expect(record.versions.map((entry) => [entry.version, entry.entrypoint])).toEqual([
      ["playwright", "src/tool.ts"],
      ["http", "src/tool-http.mjs"],
    ]);
  },
);

// A sign-in counts only on the site it happened on: after an update moves the build to another
// site, the read has not signed in there, so it is a read signed out and runs its live tests.
it("runs live tests after an update moves a signed-in read to a site it has not signed in to", async () => {
  const sister = "https://shop.example.org";
  const { host, batches } = liveTestHost({ nothing: emptyResults });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call(
          "request_input",
          {
            questions: [
              {
                id: "site",
                type: "choice",
                prompt: `The catalog lives on ${sister}. Build the tool there?`,
                options: [
                  { id: "move", label: `Yes, use ${sister}` },
                  { id: "stay", label: "No, stay here" },
                ],
              },
            ],
          },
          "ask",
        ),
        call(
          "mint_update",
          {
            summary: `Build the tool on ${sister}, where the catalog lives.`,
            changes: [{ setting: "site", origin: sister }],
            confirmedBy: ["site"],
            recommend: "update",
          },
          "update",
        ),
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: signingIn,
      publish: published.publish,
      askInput: (submitted) =>
        Effect.sync(() =>
          Either.getOrThrow(
            validateAnswer(
              { ...submitted, id: "5b3f0e2a-6c1d-4f7e-9a8b-0c2d4e6f8a1b", source: "agent" },
              { site: "move" },
            ),
          ),
        ),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Scripted review.", reviewId: "review_update" }),
      applyTaskUpdate: () => Effect.succeed({ outcome: "applied" as const }),
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(cases),
  });
  await f.run();
  expect(resultOf(f.requests[3], "update")).toMatchObject({ status: "updated" });
  expect(resultOf(f.requests[4], "run")).toMatchObject({ status: "ran" });
  expect(batches).toHaveLength(1);
  expect(published.seen[0]?.liveTests).toBeDefined();
});

// A checkpoint keeps the HTTP version's results in a field of their own. A worker from an older
// release drops that field and the entrypoints when it saves again, so the next new worker
// restores only the Playwright version's results, never the HTTP version's in their place.
it("never restores the HTTP version's results as the Playwright version's after an older worker", async () => {
  const { host } = liveTestHost((batch) =>
    batch === 0 ? { nothing: emptyResults } : { nothing: httpFailure, "sort-price": emptyResults },
  );
  const checkpoints: { agent: MintAgentSnapshot; harness: MintHarnessSnapshot }[] = [];
  const files = {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "test/cases.json": JSON.stringify(cases),
  };
  const before = checkpointingMinter(
    (index) =>
      [
        call("execute", example, "example"),
        call("live_tests", runAll, "run_playwright"),
        call("live_tests", runHttp, "run_http"),
      ][index] ?? prose(),
  );
  const first = await fixture(() => prose(), {
    model: before.model,
    liveTests: host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: completedExample,
    agentRecovery: {
      save: (agent, harness) =>
        Effect.sync(() => {
          checkpoints.push({ agent, harness });
        }),
    },
  }, read);
  await writeWorkspace((first.workspace as unknown as { root: string }).root, files);
  await first.run().catch(() => undefined);
  const saved = checkpoints.find((checkpoint) => (checkpoint.harness.liveTestsHttp ?? []).length > 0);
  if (saved === undefined) throw new Error("No checkpoint with both versions' results");
  // The Playwright field holds the Playwright version's results alone.
  expect(saved.harness.liveTests?.map((record) => record.entrypoint)).toEqual(
    Array.from({ length: 4 }, () => "src/tool.ts"),
  );
  // What an older worker saves again: no HTTP field, and no entrypoints.
  const { liveTestsHttp: _http, ...kept } = saved.harness;
  const resaved = Schema.decodeUnknownSync(MintHarnessSnapshot)(
    JSON.parse(
      JSON.stringify({
        ...kept,
        liveTests: kept.liveTests?.map(({ entrypoint: _entrypoint, ...record }) => record),
      }),
    ),
  );

  const after = checkpointingMinter(
    (index) =>
      [
        call("live_tests", planOf("src/tool.ts"), "plan_playwright"),
        call("live_tests", planOf("src/tool-http.mjs"), "plan_http"),
      ][index] ?? prose(),
  );
  const second = await fixture(() => prose(), {
    model: after.model,
    liveTests: host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: completedExample,
    agentRecovery: { initial: { agent: saved.agent, harness: resaved }, save: () => Effect.void },
  }, read);
  await writeWorkspace((second.workspace as unknown as { root: string }).root, files);
  await second.run().catch(() => undefined);
  const ids = ["repeat-1", "sort-price", "nothing", "page-2"];
  expect(statuses(resultOf(after.requests[1], "plan_playwright"))).toEqual(
    Object.fromEntries(ids.map((id) => [id, "pass"])),
  );
  expect(statuses(resultOf(after.requests[2], "plan_http"))).toEqual(
    Object.fromEntries(ids.map((id) => [id, "not_run"])),
  );
});

// Guardian's review of a blocked report read only the latest publication refusals' codes. The
// earlier denials it had to check the report against lived only in its own compacted
// conversation, so it rejected a true report as not established by the evidence. What a failing
// case threw is the agent's own tool code speaking, so the ledger keeps it apart from host facts.
// The host's own refusal of a batch, such as a cap on live runs, and a passing no-match case are
// on record too, so a report that cites either is judged against them.
it("shows the blocked-explanation review the build's denials and failing cases", async () => {
  const toolMessage = "The site demands a human check on every request; automation cannot continue";
  const gateReason = "This attempt has had every live run its host allows. No live test case ran.";
  const { host: ranHost } = liveTestHost({
    "sort-price": {
      status: "failed",
      errorClass: "SiteRequiresHumanVerification",
      message: toolMessage,
      frame: "src/tool.ts:12",
    },
    "page-2": { status: "failed", errorClass: "E".repeat(400) },
    nothing: { status: "completed", output: { results: [], has_next_page: false, next_cursor: null } },
  });
  let batchesRun = 0;
  const host: LiveTestHost = {
    ...ranHost,
    run: (batch) =>
      batchesRun++ === 0
        ? ranHost.run(batch)
        : Effect.fail(
            new MintFailure({ code: "ReconciliationRequired", recoveryGate: { reason: gateReason } }),
          ),
  };
  const explore = { ...example, purpose: "explore" };
  const executionRationale = "The submitted call creates server-side session state, so it is a write.";
  const publicationRationale = "The source reads a field the captures never show.";
  const findingExplanation = "The price field is read from a selector absent from every capture.";
  const reviewed: Parameters<NonNullable<MintDependencies["reviewQuestion"]>>[1][] = [];
  let root = "";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", explore, "explore"),
        call("execute", example, "example"),
        call("live_tests", runAll, "run"),
        call("live_tests", runAll, "refused"),
        call("finish_build", finish, "finish"),
        call("report_blocked", {
          reason: "policy",
          explanation: "Guardian refused the call that creates the session state the site requires.",
        }),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: (input, beforeDispatch) =>
        input.purpose === "explore"
          ? Effect.fail(
              new MintFailure({
                code: "ReviewDenied",
                review: { outcome: "deny", reviewId: "review_explore", rationale: executionRationale },
              }),
            )
          : completedExample(input, beforeDispatch),
      publish: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: {
              outcome: "deny",
              reason: "source_correction",
              reviewId: "review_publication",
              rationale: publicationRationale,
              findings: [findingExplanation, "Second.", "Third.", "Fourth.", "Fifth."].map(
                (explanation) => ({
                  path: "src/tool.ts",
                  byteStart: 0,
                  byteEnd: 10,
                  category: "schema_mismatch" as const,
                  explanation,
                }),
              ),
            },
          }),
        ),
      reviewQuestion: (_request, options) =>
        Effect.sync(() => {
          reviewed.push(options);
          return { outcome: "allow_business" as const, rationale: "Consistent with the ledger." };
        }),
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "test/cases.json": JSON.stringify(withPassing(cases, 3)),
  });
  const outcome = await f.run();
  expect(outcome.blocked).toMatchObject({ reason: "policy" });
  expect(reviewed).toHaveLength(1);
  expect(reviewed[0]).toMatchObject({
    blockedOutcome: true,
    decisionLedger: {
      denials: [
        {
          review: "execution",
          outcome: "deny",
          reviewId: "review_explore",
          rationale: executionRationale,
        },
        {
          review: "publication",
          outcome: "deny",
          reason: "source_correction",
          reviewId: "review_publication",
          rationale: publicationRationale,
          findings: [findingExplanation, "Second.", "Third.", "Fourth."],
          omittedFindings: 1,
        },
      ],
      testCounts: { pass: 5, fail: 2, inconclusive: 0 },
      hostRefusals: [{ tool: "live_tests", code: "ReconciliationRequired", reason: gateReason }],
      noMatchCases: [{ caseId: "nothing", verdict: "pass" }],
    },
  });
  expect(reviewed[0]?.decisionLedger?.noMatchCases?.[0]?.excerpt).toBeDefined();
  const failures = reviewed[0]?.decisionLedger?.testFailures ?? [];
  // The verdict is the host's; the error class and message are only what the tool reported.
  expect(failures[0]).toEqual({
    caseId: "sort-price",
    entrypoint: "src/tool.ts",
    verdict: "fail",
    toolReported: { errorClass: "SiteRequiresHumanVerification", message: toolMessage },
  });
  expect(failures[1]?.toolReported?.errorClass?.length).toBeLessThanOrEqual(120);
});

// A read whose cases mostly fail on the source it publishes is not sent to publication review:
// the review would hold it back on those failures anyway, after minutes of review time. The bar
// is 70% of the cases with a pass or a fail on that source, not all of them, so that a case that
// is itself wrong does not hold back a working tool while it is corrected.

/**
 * `pass + fail + inconclusive` cases that each expect results, as one batch's outcomes: the first
 * `pass` return results, the next `inconclusive` meet a site block or a challenge, and the rest
 * fail with a timeout.
 */
const scoredBatch = (counts: { pass: number; fail: number; inconclusive?: number }) => {
  const inconclusive = counts.inconclusive ?? 0;
  const total = counts.pass + inconclusive + counts.fail;
  const ids = Array.from({ length: total }, (_unused, index) => `case-${index + 1}`);
  const outcomes: Record<string, LiveTestOutcome> = {};
  ids.forEach((id, index) => {
    if (index < counts.pass) return;
    outcomes[id] =
      index < counts.pass + inconclusive
        ? { status: "inconclusive", reason: index % 2 === 0 ? "site_block" : "challenge" }
        : {
            status: "failed",
            errorClass: "TimeoutError",
            message: "locator.click: Timeout 5000ms exceeded",
            frame: "src/tool.ts:12",
          };
  });
  const file = {
    cases: ids.map((id, index) => ({
      id,
      purpose: `Query ${index + 1} returns its results.`,
      input: { query: `query ${index + 1}` },
      expect: "result",
    })),
  };
  return { file, outcomes };
};

/** Runs one batch with `counts`, the example, then `finish_build`; what publication received. */
const finishAfterScoredBatch = async (counts: Parameters<typeof scoredBatch>[0]) => {
  const { file, outcomes } = scoredBatch(counts);
  const { host, batches } = liveTestHost(outcomes);
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(batches).toHaveLength(1);
  return {
    outcome,
    reviews: published.seen,
    finished: () => resultOf(f.requests[3], "finish"),
  };
};

it("does not send a read to publication review while 8 of its 23 cases pass on that source", async () => {
  const { outcome, reviews, finished } = await finishAfterScoredBatch({ pass: 8, fail: 15 });

  // No review started: publish, which runs the review, was never called.
  expect(reviews).toHaveLength(0);
  expect(outcome.build).not.toBe("published");
  expect(finished()).toMatchObject({
    status: "not_published",
    code: "PublicationUnavailable",
    reason: "live_tests_below_threshold",
    userInputRequired: false,
    instruction:
      "Publication review not started: only 8 of 23 live test cases on src/tool.ts pass on this source (34%), and review starts at 70%. Fix the code where a case fails, or the case where it is wrong, run every case again, then call finish_build.",
  });
});

it.each([
  { label: "17 of 23 (73%)", counts: { pass: 17, fail: 6 } },
  { label: "exactly 70%, 7 of 10", counts: { pass: 7, fail: 3 } },
  { label: "exactly 70%, 14 of 20", counts: { pass: 14, fail: 6 } },
  // Thirteen inconclusive cases tested nothing about the tool: 7 of the 10 counted pass.
  { label: "7 of 10 counted, beside 13 inconclusive", counts: { pass: 7, fail: 3, inconclusive: 13 } },
  // Every case inconclusive: none counts, so the review judges coverage as before.
  { label: "no counted case, 5 inconclusive", counts: { pass: 0, fail: 0, inconclusive: 5 } },
])("sends a read to publication review once its cases pass at least 70%: $label", async ({ counts }) => {
  const { outcome, reviews } = await finishAfterScoredBatch(counts);
  expect(reviews).toHaveLength(1);
  expect(outcome.build).toBe("published");
});

it.each([
  // 69.6% is below 70%, and reads 69%, never rounded up to the bar it misses.
  { label: "16 of 23 (69%)", counts: { pass: 16, fail: 7 }, passed: "16 of 23", percent: 69 },
  // Inconclusive cases leave the counted ones: 6 of 10 is 60%, never 6 of 15.
  {
    label: "6 of 10 counted, beside 5 inconclusive",
    counts: { pass: 6, fail: 4, inconclusive: 5 },
    passed: "6 of 10",
    percent: 60,
  },
])("does not send a read to publication review below 70%: $label", async ({ counts, passed, percent }) => {
  const { reviews, finished } = await finishAfterScoredBatch(counts);
  expect(reviews).toHaveLength(0);
  expect(finished()).toMatchObject({ reason: "live_tests_below_threshold" });
  expect(finished()["instruction"]).toContain(
    `only ${passed} live test cases on src/tool.ts pass on this source (${percent}%), and review starts at 70%.`,
  );
});

// A refusal for the bar is the minter's to fix through its code or its cases. It is no host check
// refusing a step the build needs, so it grants no host_refused ending, and the host's record says
// a new live observation follows it.
it("records a refusal for the bar as needing new live tests, and grants no host_refused ending", async () => {
  const { file, outcomes } = scoredBatch({ pass: 8, fail: 15 });
  const { host } = liveTestHost(outcomes);
  const published = publications();
  const recorded: PublicationDecision[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
        call(
          "report_blocked",
          { reason: "host_refused", explanation: "A Pomerado check refused publication." },
          "blocked",
        ),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
      publicationDecisions: {
        record: (decision) =>
          Effect.sync(() => {
            recorded.push(decision);
          }),
        list: Effect.sync(() => recorded),
      },
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(published.seen).toHaveLength(0);
  expect(resultOf(f.requests[3], "finish")).toMatchObject({ reason: "live_tests_below_threshold" });
  expect(recorded).toEqual([
    expect.objectContaining({
      outcome: "refused",
      code: "PublicationUnavailable",
      reason: "live_tests_below_threshold",
      executionId: "execution_one",
      failedChecks: ["live_tests_below_threshold"],
      recovery: "new_observation",
    }),
  ]);
  expect(JSON.stringify(resultOf(f.requests[4], "blocked"))).toContain("host_not_refused");
  expect(outcome.blocked?.reason).not.toBe("host_refused");
});

/** `host` as a host that caps its batches leaves it once one ran: no case fits in what is left. */
const cappedAfterOneBatch = (host: LiveTestHost, batches: readonly LiveTestBatch[]): LiveTestHost => ({
  ...host,
  get caseTimeoutMs() {
    return batches.length === 0 ? 60_000 : Number.POSITIVE_INFINITY;
  },
});

// Once the attempt ran out of time for live tests, no case can run again, so a refusal that asks
// for that could never be met: the review decides on the record as it is, as before the bar.
it.each([
  { label: "a later batch the host refused as no_time", way: "no_time" },
  { label: "a case the attempt's deadline stopped", way: "deadline" },
] as const)("sends a read below the bar to review once time ran out for tests: $label", async ({ way }) => {
  const { file, outcomes } = scoredBatch({ pass: 2, fail: 5 });
  // Stopped by the attempt's end: inconclusive, so 2 of the 6 counted pass.
  const scored =
    way === "deadline"
      ? { ...outcomes, "case-3": { status: "inconclusive" as const, reason: "deadline" as const } }
      : outcomes;
  const { host, batches } = liveTestHost(scored);
  const capped = way === "no_time" ? cappedAfterOneBatch(host, batches) : host;
  const steps =
    way === "no_time"
      ? [call("live_tests", runAll, "run"), call("live_tests", runAll, "again")]
      : [call("live_tests", runAll, "run")];
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [...steps, call("execute", example, "example"), call("finish_build", finish, "finish")][index] ??
      prose(),
    {
      liveTests: capped,
      deadline: Deadline.after(way === "deadline" ? 5 * 60_000 : 30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(batches).toHaveLength(1);
  if (way === "no_time") expect(resultOf(f.requests[2], "again")).toMatchObject({ status: "no_time" });
  expect(published.seen).toHaveLength(1);
  expect(published.seen[0]?.liveTests).toMatchObject({ outOfTime: true });
  expect(published.seen[0]?.coverage).toContain(way === "deadline" ? "2 pass, 4 fail" : "2 pass, 5 fail");
  expect(outcome.build).toBe("published");
});

// A host that caps its batches says nothing as its last batch ends: no further batch fits from
// then on. A finish_build right after it cannot be asked to run the cases again either, or a fix
// it asks for would reach the review untested.
it("sends a read below the bar to review when no further batch fits after its last one", async () => {
  const { file, outcomes } = scoredBatch({ pass: 8, fail: 15 });
  const { host, batches } = liveTestHost(outcomes);
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: cappedAfterOneBatch(host, batches),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(batches).toHaveLength(1);
  expect(published.seen).toHaveLength(1);
  expect(published.seen[0]?.coverage).toContain("8 pass, 15 fail");
  expect(outcome.build).toBe("published");
});

/**
 * A host that caps its batches at `regular` and keeps one more in reserve past the cap, each case
 * in it allowed `reservedMs`, until a batch runs on it.
 */
const cappedWithReserve = (
  host: LiveTestHost,
  batches: readonly LiveTestBatch[],
  { regular, caseMs = 60_000, reservedMs = 60_000 }: { regular: number; caseMs?: number; reservedMs?: number },
): LiveTestHost => ({
  ...host,
  get caseTimeoutMs() {
    return batches.length < regular ? caseMs : Number.POSITIVE_INFINITY;
  },
  get reservedCaseTimeoutMs() {
    return batches.length === regular ? reservedMs : undefined;
  },
});
const pageCases = (id: string) =>
  JSON.stringify({
    cases: [
      { id: "repeat-1", purpose: "The example on a fresh browser.", input: { query: "lamp" }, expect: "result" },
      { id, purpose: "Page two of thirty results.", input: { query: "lamp 30" }, expect: "result", next_page: true },
    ],
  });
const pageTimeout = {
  status: "failed" as const,
  errorClass: "TimeoutError",
  message: "locator.click: Timeout 5000ms exceeded",
  frame: "src/tool.ts:3",
};
const runCases = (ids: readonly string[]) => ({ ...runAll, cases: ids });

/**
 * A read whose next-page case failed and was rebuilt under a new id with the same input, which
 * passed on fixed source; then the source changed again, all within a host's cap of two batches.
 * Then each of `calls` and a publication. Each batch's cases run through `outcomes`.
 */
const pastTheCap = async (
  outcomes: (batch: number) => Readonly<Record<string, LiveTestOutcome>>,
  calls: readonly ModelResponse[],
  reserve: { readonly reservedMs?: number; readonly caseMs?: number; readonly attemptMs?: number } = {},
) => {
  const { host, batches } = liveTestHost(outcomes);
  const published = publications();
  let root = "";
  const edits: Readonly<Record<number, Readonly<Record<string, string>>>> = {
    1: { "src/tool.ts": `${toolSource}void "pages fixed";\n`, "test/cases.json": pageCases("page-30") },
    2: { "src/tool.ts": `${toolSource}void "pages fixed";\nvoid "filters fixed";\n` },
  };
  const steps = [
    call("live_tests", runAll, "first"),
    call("live_tests", runAll, "rebuilt"),
    ...calls,
    call("execute", example, "example"),
    call("finish_build", finish, "finish"),
  ];
  const f = await fixture(
    async (_request, index) => {
      const edit = edits[index];
      if (edit !== undefined) await writeWorkspace(root, edit);
      return steps[index] ?? prose();
    },
    {
      liveTests: cappedWithReserve(host, batches, { regular: 2, ...reserve }),
      deadline: Deadline.after(reserve.attemptMs ?? 30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": pageCases("page-and-next") });
  const outcome = await f.run();
  const record = published.seen[0]?.liveTests as {
    readonly outOfTime?: boolean;
    readonly cases: readonly { readonly id: string }[];
    readonly retired: readonly Record<string, unknown>[];
  };
  const stepOf = new Map(steps.map((step, index) => [(step.output[0] as { callId?: string }).callId, index]));
  /** What the call `callId` returned, as the model request after it carries it. */
  const answer = (callId: string) => resultOf(f.requests[(stepOf.get(callId) ?? -1) + 1], callId);
  return { outcome, batches, record, answer };
};
const failsFirst = (batch: number) => (batch === 0 ? { "page-and-next": pageTimeout } : {});

// Past a host's batch cap, the review still needs a case of a retired failure's exact input to pass
// on the source it publishes, or it holds publication back on that failure. The host's reserved
// batch runs that case, and only cases a failure is pending on, once.
it("runs the cases a failure is pending on in the host's reserved batch past its cap", async () => {
  const { outcome, batches, record, answer } = await pastTheCap(failsFirst, [
    call("live_tests", runAll, "all"),
    call("live_tests", runCases(["page-30"]), "reserved"),
    call("live_tests", runCases(["page-30"]), "again"),
  ]);
  // Every case at once is no reserved batch: the refusal names the case a failure is pending on.
  expect(answer("all")).toMatchObject({ status: "no_time", reservedFor: ["page-30"] });
  expect(answer("reserved")).toMatchObject({ status: "ran" });
  // The reserve is spent: the host offers none again.
  expect(answer("again")).toMatchObject({ status: "no_time" });
  expect(answer("again")).not.toHaveProperty("reservedFor");
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.id))).toEqual([
    ["repeat-1", "page-and-next"],
    ["repeat-1", "page-30"],
    ["page-30"],
  ]);
  // The exact input passed on the published source, so the retired failure no longer counts.
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "page-and-next", lastVerdict: "fail", excusedBy: "page-30" }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("clearedBy");
  expect(outcome.build).toBe("published");
});

it("keeps a failure counting when its case still fails in the reserved batch", async () => {
  const { batches, record, answer } = await pastTheCap(
    (batch) => (batch === 0 ? { "page-and-next": pageTimeout } : batch === 2 ? { "page-30": pageTimeout } : {}),
    [call("live_tests", runCases(["page-30"]), "reserved"), call("live_tests", runCases(["page-30"]), "again")],
  );
  expect(answer("reserved")).toMatchObject({ status: "ran" });
  expect(answer("again")).toMatchObject({ status: "no_time" });
  expect(answer("again")).not.toHaveProperty("reservedFor");
  expect(batches).toHaveLength(3);
  // The review reads the case failing on the source it publishes, and the retired failure still
  // counting.
  expect(record.cases).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "page-30", results: { playwright: expect.objectContaining({ status: "fail" }) } }),
    ]),
  );
  expect(record.retired).toEqual([
    expect.objectContaining({ id: "page-and-next", clearedBy: expect.anything() }),
  ]);
  expect(record.retired[0]).not.toHaveProperty("excusedBy");
});

// A run on the source a case failed on clears nothing: a pass there is flaky, and the failure keeps
// counting. So the reserve waits for an edit after the failure.
it("keeps the reserve while a case's failure is on the current source, and runs it after an edit", async () => {
  const { host, batches } = liveTestHost((batch) => (batch === 0 ? { "page-30": pageTimeout } : {}));
  const published = publications();
  let root = "";
  const steps = [
    call("live_tests", runAll, "first"),
    call("live_tests", runCases(["page-30"]), "unchanged"),
    call("live_tests", runCases(["page-30"]), "edited"),
    call("execute", example, "example"),
    call("finish_build", finish, "finish"),
  ];
  const f = await fixture(
    async (_request, index) => {
      if (index === 2) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "pages fixed";\n` });
      return steps[index] ?? prose();
    },
    {
      liveTests: cappedWithReserve(host, batches, { regular: 1 }),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": pageCases("page-30") });
  await f.run();
  const unchanged = resultOf(f.requests[2], "unchanged");
  expect(unchanged).toMatchObject({ status: "no_time" });
  expect(unchanged).not.toHaveProperty("reservedFor");
  expect(resultOf(f.requests[3], "edited")).toMatchObject({ status: "ran" });
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.id))).toEqual([
    ["repeat-1", "page-30"],
    ["page-30"],
  ]);
});

// No regular batch fits once the reserve runs, so the record says time ran out even when no batch
// was refused first, and the review notes the untested gaps in its rationale only.
it("records that time ran out when the reserved batch runs before any refusal", async () => {
  const { answer, record } = await pastTheCap(failsFirst, [
    call("live_tests", runCases(["page-30"]), "reserved"),
  ]);
  expect(answer("reserved")).toMatchObject({ status: "ran" });
  expect(record.outOfTime).toBe(true);
});

it("refuses a reserved batch that names a case no failure is pending on, or that the attempt has no time for", async () => {
  const mixed = await pastTheCap(failsFirst, [
    call("live_tests", runCases(["repeat-1"]), "passing"),
    call("live_tests", runCases(["page-30", "repeat-1"]), "mixed"),
  ]);
  expect(mixed.answer("passing")).toMatchObject({ status: "no_time", reservedFor: ["page-30"] });
  expect(mixed.answer("mixed")).toMatchObject({ status: "no_time", reservedFor: ["page-30"] });
  expect(mixed.batches).toHaveLength(2);
  expect(mixed.record.outOfTime).toBe(true);
  // The attempt keeps two minutes after a batch: three minutes leave room for a 30 s case, not
  // for the reserve's two-minute one.
  const late = await pastTheCap(failsFirst, [call("live_tests", runCases(["page-30"]), "reserved")], {
    caseMs: 30_000,
    reservedMs: 120_000,
    attemptMs: 3 * 60_000,
  });
  expect(late.answer("reserved")).toMatchObject({ status: "no_time" });
  expect(late.answer("reserved")).not.toHaveProperty("reservedFor");
  expect(late.batches).toHaveLength(2);
});

/**
 * Publication that Guardian denies every time, as when a retired failure only a new batch on the
 * published source could clear keeps counting; `seen` counts the reviews.
 */
const deniedForRetiredFailure = () => {
  let seen = 0;
  const publish: MintDependencies["publish"] = () =>
    Effect.suspend(() => {
      seen += 1;
      return Effect.fail(
        new MintFailure({
          code: "ReviewDenied",
          review: {
            outcome: "deny",
            reason: "source_correction",
            reviewId: `review_publication_${seen}`,
            rationale: "A retired failure has no passing case of its input on the source being published.",
            findings: [
              {
                path: "publication/tests.json",
                byteStart: 0,
                byteEnd: 10,
                category: "schema_mismatch" as const,
                explanation: "A retired failure still counts.",
              },
            ],
          },
        }),
      );
    });
  return { publish, reviews: () => seen };
};
const spentExplanation =
  "The host ran every live test batch it allows, and the publication review still needs a retired failure to pass again on the final code.";
const reportSpent = (callId: string) =>
  call("report_blocked", { reason: "host_refused", explanation: spentExplanation }, callId);
const allowExplanation: MintDependencies["reviewQuestion"] = () =>
  Effect.succeed({ outcome: "allow_business" as const, rationale: "Consistent with the record." });
const parsedDiagnostics = (outcome: { readonly diagnostics: readonly string[] }) =>
  outcome.diagnostics.flatMap((entry) => {
    try {
      return [JSON.parse(entry) as Record<string, unknown>];
    } catch {
      return [];
    }
  });

// Past the host's last batch, a publication denial that only a new batch could clear can never be
// met in the attempt. The minter's honest stop on it ends the build blocked as the host's refusal,
// at once, instead of the attempt running on until it stops answering with a tool.
it("ends the build host_refused once the host refused live tests and a publication denial stands", async () => {
  const { file, outcomes } = scoredBatch({ pass: 6, fail: 1 });
  const { host, batches } = liveTestHost(outcomes);
  const guardian = deniedForRetiredFailure();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("live_tests", runAll, "again"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
        reportSpent("blocked"),
      ][index] ?? prose(),
    {
      liveTests: cappedAfterOneBatch(host, batches),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
      reviewQuestion: allowExplanation,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(batches).toHaveLength(1);
  // With no reserve, the answer prefers the honest stop after a denial that needs a new batch.
  expect(resultOf(f.requests[2], "again")).toMatchObject({ status: "no_time" });
  expect(String(resultOf(f.requests[2], "again")["instruction"])).toContain(
    "prefer report_blocked with reason host_refused",
  );
  expect(resultOf(f.requests[4], "finish")).toMatchObject({ code: "ReviewDenied" });
  // The build ends on the report: no turn after it, and the caller reads the explanation.
  expect(f.requests).toHaveLength(5);
  expect(outcome.build).toBe("incomplete");
  expect(outcome.blocked).toEqual({ reason: "host_refused", explanation: spentExplanation });
  expect(outcome.stopReason).toBe("host_refused");
  // The standing review finding stays on the outcome, and the record names what the report stood on.
  expect(outcome.publicationDenial).toEqual({ reason: "source_correction", category: "schema_mismatch" });
  expect(parsedDiagnostics(outcome)).toContainEqual(
    expect.objectContaining({ phase: "blocked", reason: "host_refused", basis: "live_tests_spent" }),
  );
  expect(outcome.summary).toContain("live test");
});

// host_refused stays strict: a no_time answer alone, with no denial standing, is no refusal of a
// step the build needs, and neither is a denial while the host would still run a batch.
it.each([
  { label: "no_time with no publication denial standing", way: "no_denial" },
  { label: "a publication denial while a batch still fits", way: "batch_fits" },
] as const)("refuses host_refused on $label", async ({ way }) => {
  const { file, outcomes } = scoredBatch({ pass: 6, fail: 1 });
  const { host, batches } = liveTestHost(outcomes);
  const guardian = deniedForRetiredFailure();
  const steps =
    way === "no_denial"
      ? [call("live_tests", runAll, "run"), call("live_tests", runAll, "again"), reportSpent("blocked")]
      : [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
          reportSpent("blocked"),
        ];
  const f = await fixture((_request, index) => steps[index] ?? prose(), {
    liveTests: way === "no_denial" ? cappedAfterOneBatch(host, batches) : host,
    deadline: Deadline.after(30 * 60_000),
    reviewAndExecute: completedExample,
    publish: guardian.publish,
    reviewQuestion: allowExplanation,
  }, read);
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  if (way === "no_denial") {
    expect(resultOf(f.requests[2], "again")).toMatchObject({ status: "no_time" });
    expect(guardian.reviews()).toBe(0);
  } else expect(guardian.reviews()).toBe(1);
  expect(resultOf(f.requests[steps.length], "blocked")).toMatchObject({
    status: "blocked_refused",
    reason: "host_not_refused",
  });
  expect(outcome.blocked?.reason).not.toBe("host_refused");
});

// The reserve past a host's cap is a re-test the host would still run, so the report waits for it:
// the minter runs the cases a failure is pending on first, and only a denial that still stands
// after them ends the build.
it("refuses host_refused while the host's reserved batch would still run, and ends the build after it", async () => {
  const { host, batches } = liveTestHost((batch) => (batch === 0 ? { "page-30": pageTimeout } : {}));
  const guardian = deniedForRetiredFailure();
  let root = "";
  const steps = [
    call("live_tests", runAll, "first"),
    call("live_tests", runAll, "all"),
    call("execute", example, "example"),
    call("finish_build", finish, "finish"),
    reportSpent("early"),
    call("live_tests", runCases(["page-30"]), "reserved"),
    call("execute", example, "again"),
    call("finish_build", finish, "refinish"),
    reportSpent("spent"),
  ];
  const f = await fixture(
    async (_request, index) => {
      // The fix after the failure, so its case is one a failure is pending on.
      if (index === 1) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "pages fixed";\n` });
      return steps[index] ?? prose();
    },
    {
      liveTests: cappedWithReserve(host, batches, { regular: 1 }),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
      reviewQuestion: allowExplanation,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": pageCases("page-30") });
  const outcome = await f.run();
  expect(resultOf(f.requests[2], "all")).toMatchObject({ status: "no_time", reservedFor: ["page-30"] });
  expect(resultOf(f.requests[5], "early")).toMatchObject({
    status: "blocked_refused",
    reason: "live_tests_reserved",
    reservedFor: ["page-30"],
  });
  expect(resultOf(f.requests[6], "reserved")).toMatchObject({ status: "ran" });
  expect(batches.map((batch) => batch.cases.map((testCase) => testCase.id))).toEqual([
    ["repeat-1", "page-30"],
    ["page-30"],
  ]);
  expect(guardian.reviews()).toBe(2);
  // The build ends on the second report: no turn after it.
  expect(f.requests).toHaveLength(steps.length);
  expect(outcome.blocked).toEqual({ reason: "host_refused", explanation: spentExplanation });
});

// A case that failed on the current source is pending only once the code changes, so the reserve
// names no case yet, but it is still open: the report waits for it, and the no_time answer never
// prefers the stop while it is. After the fix, the reserve re-tests the case, and only a denial
// that still stands then ends the build.
it("refuses host_refused while the reserve is open with its case failing on the current source", async () => {
  const { host, batches } = liveTestHost((batch) => (batch === 0 ? { "page-30": pageTimeout } : {}));
  const guardian = deniedForRetiredFailure();
  const capped = cappedWithReserve(host, batches, { regular: 1 });
  let root = "";
  const steps = [
    call("live_tests", runAll, "first"),
    call("live_tests", runAll, "all"),
    call("execute", example, "example"),
    call("finish_build", finish, "finish"),
    reportSpent("early"),
    call("live_tests", runCases(["page-30"]), "reserved"),
    call("execute", example, "again"),
    call("finish_build", finish, "refinish"),
    reportSpent("spent"),
  ];
  const f = await fixture(
    async (_request, index) => {
      // The fix comes only after the refused report.
      if (index === 5) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "pages fixed";\n` });
      return steps[index] ?? prose();
    },
    {
      liveTests: capped,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
      reviewQuestion: allowExplanation,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": pageCases("page-30") });
  const outcome = await f.run();
  const all = resultOf(f.requests[2], "all");
  expect(all).toMatchObject({ status: "no_time" });
  expect(all).not.toHaveProperty("reservedFor");
  expect(String(all["instruction"])).toContain("joins it once you change the code: page-30");
  expect(String(all["instruction"])).not.toContain("report_blocked");
  expect(resultOf(f.requests[5], "early")).toMatchObject({
    status: "blocked_refused",
    reason: "live_tests_reserved",
    reservedFor: [],
    failedOnSource: ["page-30"],
  });
  expect(String(resultOf(f.requests[5], "early")["instruction"])).not.toContain("rests on something else");
  expect(resultOf(f.requests[6], "reserved")).toMatchObject({ status: "ran" });
  expect(batches).toHaveLength(2);
  expect(capped.reservedCaseTimeoutMs).toBeUndefined();
  expect(guardian.reviews()).toBe(2);
  expect(f.requests).toHaveLength(steps.length);
  expect(outcome.blocked).toEqual({ reason: "host_refused", explanation: spentExplanation });
});

// A reserve batch keeps its own small limit: a longer one a batch asks for would not fit the
// reserve's time, so the host's maximum never applies to it.
it("runs a reserve batch at the reserve's own limit, whatever longer limit it asks for", async () => {
  const { host, batches } = liveTestHost((batch) => (batch === 0 ? { "page-30": pageTimeout } : {}));
  const capped = cappedWithReserve({ ...host, maxCaseTimeoutMs: 180_000 }, batches, { regular: 1 });
  let root = "";
  const steps = [
    call("live_tests", runAll, "first"),
    call("live_tests", { ...runCases(["page-30"]), caseSeconds: 160 }, "reserved"),
    call("execute", example, "example"),
    call("finish_build", finish, "finish"),
  ];
  const f = await fixture(
    async (_request, index) => {
      if (index === 1) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "pages fixed";\n` });
      return steps[index] ?? prose();
    },
    {
      liveTests: capped,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: publications().publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": pageCases("page-30") });
  await f.run();
  expect(resultOf(f.requests[2], "reserved")).toMatchObject({ status: "ran", caseSeconds: 60 });
  expect(batches).toHaveLength(2);
  expect(batches[1]?.caseTimeoutMs).toBeUndefined();
});

// The reserve being open decides the report alone, so a cases file that cannot be read when the
// minter reports never lets it stand: the minter fixes the file and runs the reserve first.
it("refuses host_refused while the reserve is open and the cases file cannot be read", async () => {
  const { host, batches } = liveTestHost((batch) => (batch === 0 ? { "page-30": pageTimeout } : {}));
  const guardian = deniedForRetiredFailure();
  const capped = cappedWithReserve(host, batches, { regular: 1 });
  let root = "";
  const steps = [
    call("live_tests", runAll, "first"),
    call("live_tests", runAll, "all"),
    call("execute", example, "example"),
    call("finish_build", finish, "finish"),
    reportSpent("early"),
  ];
  const f = await fixture(
    async (_request, index) => {
      if (index === 1) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "pages fixed";\n` });
      if (index === 4) await writeWorkspace(root, { "test/cases.json": "{ not json" });
      return steps[index] ?? prose();
    },
    {
      liveTests: capped,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
      reviewQuestion: allowExplanation,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": pageCases("page-30") });
  const outcome = await f.run();
  expect(resultOf(f.requests[2], "all")).toMatchObject({ status: "no_time", reservedFor: ["page-30"] });
  expect(String(resultOf(f.requests[2], "all")["instruction"])).not.toContain("report_blocked");
  expect(resultOf(f.requests[5], "early")).toMatchObject({
    status: "blocked_refused",
    reason: "live_tests_reserved",
    reservedFor: [],
    failedOnSource: [],
  });
  expect(batches).toHaveLength(1);
  expect(capped.reservedCaseTimeoutMs).toBe(60_000);
  expect(outcome.blocked?.reason).not.toBe("host_refused");
});

// With the reserve open and no case failing, the refusal names no case to fix. A denial that still
// stands then rests on something other than a live test, so the minter fixes what it names.
it("refuses host_refused while the reserve is open with no case failing, and points at the denial", async () => {
  const { host, batches } = liveTestHost(() => ({}));
  const guardian = deniedForRetiredFailure();
  const steps = [
    call("live_tests", runAll, "first"),
    call("live_tests", runAll, "all"),
    call("execute", example, "example"),
    call("finish_build", finish, "finish"),
    reportSpent("early"),
  ];
  const f = await fixture(
    (_request, index) => steps[index] ?? prose(),
    {
      liveTests: cappedWithReserve(host, batches, { regular: 1 }),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
      reviewQuestion: allowExplanation,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": pageCases("page-30") });
  const outcome = await f.run();
  expect(resultOf(f.requests[2], "all")).toMatchObject({ status: "no_time" });
  expect(guardian.reviews()).toBe(1);
  const early = resultOf(f.requests[5], "early");
  expect(early).toMatchObject({
    status: "blocked_refused",
    reason: "live_tests_reserved",
    reservedFor: [],
    failedOnSource: [],
  });
  expect(String(early["instruction"])).toContain(
    "If publication/tests.json names no failure that still counts, the denial rests on something else, so prefer to fix what the denial names, then call finish_build again.",
  );
  expect(batches).toHaveLength(1);
  expect(outcome.blocked?.reason).not.toBe("host_refused");
});

// A signed-in read is held to the bar on the cases it ran signed in, the only ones its record
// holds: its combined case failing beside the one other case it ran is 1 of 2.
it("holds a signed-in read to the bar on the cases it ran signed in", async () => {
  const { host, batches } = liveTestHost({ "every-filter": filterIgnored });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", runAll, "run"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: signingIn,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(combined),
  });
  await f.run();
  expect(batches).toHaveLength(1);
  expect(batches[0]?.signedIn).toBe(true);
  expect(published.seen).toHaveLength(0);
  expect(resultOf(f.requests[4], "finish")).toMatchObject({
    reason: "live_tests_below_threshold",
    instruction:
      "Publication review not started: only 1 of 2 live test cases on src/tool.ts pass on this source (50%), and review starts at 70%. Fix the code where a case fails, or the case where it is wrong, run every case again, then call finish_build.",
  });
});

// A signed-in read runs no input past its few, so no case it runs, a refusal it expects included,
// runs a refusal's closest choice again.
it("marks no case of a signed-in read to run a refusal's closest choice again", async () => {
  const { host, batches } = liveTestHost({});
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", signInStep, "sign_in"),
        call("execute", example, "example"),
        call("live_tests", runAll, "run"),
      ][index] ?? prose(),
    { liveTests: host, deadline: Deadline.after(30 * 60_000), reviewAndExecute: signingIn },
    read,
  );
  const refusal = {
    id: "no-sort",
    purpose: "A sort the site lacks.",
    input: { query: "lamp", sort: "rating" },
    expect: "invalid_input",
  };
  await writeWorkspace((f.workspace as unknown as { root: string }).root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify({ ...combined, cases: [...combined.cases, refusal] }),
  });
  await f.run();
  expect(batches[0]?.signedIn).toBe(true);
  expect(batches[0]?.cases.map((testCase) => [testCase.id, testCase.picks])).toEqual([
    ["every-filter", undefined],
    ["other-sort", undefined],
    ["no-sort", undefined],
  ]);
});

// Only the version finish_build publishes is held to the bar. An HTTP version beside a published
// Playwright version is judged by the publication review from its own results, as before, so its
// failures never keep the Playwright version from review.
it.each([
  { published: "src/tool.ts", reviewed: true },
  { published: "src/tool-http.mjs", reviewed: false },
])(
  "holds the version it publishes to the bar, never an HTTP version beside it: $published",
  async ({ published: entrypoint, reviewed }) => {
    const { host, batches } = liveTestHost((batch) =>
      batch === 0
        ? { nothing: emptyResults }
        : { "repeat-1": httpFailure, "sort-price": httpFailure, nothing: httpFailure, "page-2": httpFailure },
    );
    const published = publications();
    const f = await fixture(
      (_request, index) =>
        [
          call("live_tests", runAll, "run_playwright"),
          call("live_tests", runHttp, "run_http"),
          call("execute", { ...example, entrypoint }, "example"),
          call("finish_build", { ...finish, entrypoint }, "finish"),
        ][index] ?? prose(),
      {
        liveTests: host,
        deadline: Deadline.after(30 * 60_000),
        reviewAndExecute: completedExample,
        publish: published.publish,
      },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, {
      "src/tool.ts": toolSource,
      "src/tool-http.mjs": httpSource,
      "test/cases.json": JSON.stringify(cases),
    });
    await f.run();
    expect(batches).toHaveLength(2);
    if (reviewed) {
      expect(published.seen).toHaveLength(1);
      expect(published.seen[0]?.coverage).toContain("HTTP version (src/tool-http.mjs): 0 pass, 4 fail");
    } else {
      expect(published.seen).toHaveLength(0);
      expect(resultOf(f.requests[4], "finish")["instruction"]).toContain(
        "only 0 of 4 live test cases on src/tool-http.mjs pass on this source (0%)",
      );
    }
  },
);

// A host whose runs try another version first, here the HTTP version with the Playwright version
// as its fallback, names it (`LiveTestHost.firstTriedVersion`): the bar judges that version's
// cases, and the host's reruns before the review run only its cases. The fallback's cases, which a
// run reaches only once the first version fails, never hold the review back by themselves.
it.each([
  { http: "passing", reviewed: true },
  { http: "failing", reviewed: false },
] as const)(
  "holds the version a host's runs try first to the bar, and reruns only its cases: $http",
  async ({ http, reviewed }) => {
    const playwrightFailure = { ...httpFailure, frame: "src/tool.ts:9" };
    const { host, batches } = liveTestHost((batch) =>
      batch > 0
        ? {
            "repeat-1": playwrightFailure,
            "sort-price": playwrightFailure,
            nothing: playwrightFailure,
            "page-2": playwrightFailure,
          }
        : http === "passing"
          ? { nothing: emptyResults }
          : { "repeat-1": httpFailure, "sort-price": httpFailure, nothing: httpFailure, "page-2": httpFailure },
    );
    const published = publications();
    const f = await fixture(
      (_request, index) =>
        [
          call("live_tests", runHttp, "run_http"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose(),
      {
        liveTests: { ...host, firstTriedVersion: () => Effect.succeed("http" as const) },
        deadline: Deadline.after(30 * 60_000),
        reviewAndExecute: completedExample,
        publish: published.publish,
      },
      read,
    );
    const root = (f.workspace as unknown as { root: string }).root;
    await writeWorkspace(root, {
      "src/tool.ts": toolSource,
      "src/tool-http.mjs": httpSource,
      "test/cases.json": JSON.stringify(cases),
    });
    await f.run();
    expect(batches.map(({ entrypoint }) => entrypoint)).toEqual(["src/tool-http.mjs"]);
    if (reviewed) expect(published.seen).toHaveLength(1);
    else {
      expect(published.seen).toHaveLength(0);
      expect(resultOf(f.requests[3], "finish")["instruction"]).toContain(
        "only 0 of 4 live test cases on src/tool-http.mjs pass on this source (0%)",
      );
    }
  },
);

// Only results on the source being published count. A result from earlier code, or a case that
// never ran, tests nothing there, so before the review the host runs every such case again on the
// source being published, while a batch fits: publication never rests on stale results.
it("runs every stale or unrun case again on the published source before the review", async () => {
  const { file, outcomes } = scoredBatch({ pass: 8, fail: 15 });
  // The first batch fails 15 cases; the agent's fix makes every case pass on the edited source.
  const { host, batches } = liveTestHost((batch) => (batch === 0 ? outcomes : {}));
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      // The agent edits the source after the batch and adds a case, then runs the example again.
      if (index === 1)
        await writeWorkspace(root, {
          "src/tool.ts": `${toolSource}void "edited";\n`,
          "test/cases.json": JSON.stringify({
            cases: [
              ...file.cases,
              { id: "added", purpose: "Another query.", input: { query: "added" }, expect: "result" },
            ],
          }),
        });
      return (
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  // The reruns, in as many batches as the time each case may take allows, run every case.
  const reruns = batches.slice(1);
  expect(reruns.flatMap((batch) => batch.cases.map(({ id }) => id))).toEqual([
    ...file.cases.map(({ id }) => id),
    "added",
  ]);
  expect(reruns.every((batch) => batch.sourceDigest !== batches[0]?.sourceDigest)).toBe(true);
  // Marked as the host's own, so a host gating the minter's batches can tell them apart.
  expect(reruns.every((batch) => batch.hostRerun === true)).toBe(true);
  expect(batches[0]?.hostRerun).toBeUndefined();
  expect(published.seen).toHaveLength(1);
  expect(published.seen[0]?.coverage).toContain("24 pass, 0 fail, 0 inconclusive;");
  expect(outcome.build).toBe("published");
});

// A stale case that fails once it runs on the published source holds the review back like any
// failing case, before Guardian starts.
it("holds the review on a stale case that fails when it runs again", async () => {
  const { file } = scoredBatch({ pass: 7, fail: 0 });
  const { host, batches } = liveTestHost((batch) =>
    batch === 0
      ? {}
      : {
          "case-3": {
            status: "failed",
            errorClass: "TimeoutError",
            message: "locator.click: Timeout 5000ms exceeded",
            frame: "src/tool.ts:12",
          },
        },
  );
  const guardian = guardianPublication();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 1) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      return (
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: holdingReview(host),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(batches).toHaveLength(2);
  expect(guardian.events).toEqual([]);
  expect(outcome.build).not.toBe("published");
  expect(resultOf(f.requests[3], "finish")).toMatchObject({
    status: "not_published",
    reason: "live_test_cases_failing",
  });
});

// The host's reruns run as batches of at most 50 cases, with the host's parallelism.
it("splits the host's reruns into batches of at most 50 cases", async () => {
  const { file } = scoredBatch({ pass: 60, fail: 0 });
  const inner = liveTestHost({});
  const batches = inner.batches;
  // A short limit, so the reruns' time fits every case and only the batch size splits them.
  const host: LiveTestHost = { ...inner.host, caseTimeoutMs: 5_000 };
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [call("execute", example, "example"), call("finish_build", finish, "finish")][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(60 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();
  expect(batches.map((batch) => batch.cases.length)).toEqual([50, 10]);
  expect(batches.every((batch) => batch.workers === host.maxWorkers)).toBe(true);
  expect(published.seen[0]?.coverage).toContain("60 pass, 0 fail, 0 inconclusive;");
});

// The reruns never take the time the publication review and a round of fixes need: with less
// than that and one case left before the attempt ends, the review judges the record as it is.
it("leaves stale cases as they are when a rerun would eat the review's time", async () => {
  const { file } = scoredBatch({ pass: 4, fail: 0 });
  const { host, batches } = liveTestHost({});
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 1) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      return (
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      // A batch still fits, but not beside the review's reserve.
      deadline: Deadline.after(publicationReviewReserveMs + 30_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();
  expect(batches).toHaveLength(1);
  expect(published.seen[0]?.coverage).toContain("0 pass, 0 fail, 0 inconclusive, 4 stale");
});

// A denial holds a case back from the host's reruns only until a batch Guardian allows runs it.
it("reruns a stale case Guardian denied once and allowed when run again unchanged", async () => {
  const { file } = scoredBatch({ pass: 4, fail: 0 });
  const inner = liveTestHost({});
  let calls = 0;
  const host: LiveTestHost = {
    ...inner.host,
    run: (batch) => {
      calls += 1;
      return calls === 1
        ? Effect.succeed({ status: "review_denied" as const, rationale: "Guardian denied this once." })
        : inner.host.run(batch);
    },
  };
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 2) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      return (
        [
          call("live_tests", runAll, "denied"),
          call("live_tests", runAll, "allowed"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(60 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();
  // The allowed batch, then the host's rerun of all four on the edited source.
  expect(inner.batches.map((batch) => batch.cases.length)).toEqual([4, 4]);
  expect(published.seen[0]?.coverage).toContain("4 pass, 0 fail, 0 inconclusive;");
});

// A signed-in batch carries no country, so a denied signed-in case whose country alone changed
// would reach Guardian exactly as it was denied.
it("keeps a denied signed-in case from the host's reruns when only its country changed", async () => {
  const inner = liveTestHost({});
  const sent: string[][] = [];
  const host: LiveTestHost = {
    ...inner.host,
    run: (batch) => {
      sent.push(batch.cases.map(({ id }) => id));
      return sent.length === 1
        ? inner.host.run(batch)
        : Effect.succeed({ status: "review_denied" as const, rationale: "Denied." });
    },
  };
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 3) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      if (index === 4)
        await writeWorkspace(root, {
          "test/cases.json": JSON.stringify({
            ...combined,
            cases: combined.cases.map((testCase) => ({ ...testCase, country: "MX" })),
          }),
        });
      return (
        [
          call("execute", signInStep, "sign_in"),
          call("execute", example, "example"),
          call("live_tests", runAll, "allowed"),
          call("live_tests", runAll, "denied"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(60 * 60_000),
      reviewAndExecute: signingIn,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/sign-in.ts": toolSource,
    "test/cases.json": JSON.stringify(combined),
  });
  await f.run();
  // The allowed batch and the denied one; the host's reruns send neither case again.
  expect(sent).toEqual([
    ["every-filter", "other-sort"],
    ["every-filter", "other-sort"],
  ]);
});

/**
 * Two cases that last ran with a longer limit, two with the host's own, all stale after an edit,
 * reran by the host before the review: `deny` lists the rerun batches Guardian denies, by their
 * limit, and `leftMs` is the attempt's time past the review's reserve.
 */
const rerunWithLimits = async (options: { readonly deny?: "long"; readonly leftMs: number }) => {
  const { file } = scoredBatch({ pass: 4, fail: 0 });
  const inner = liveTestHost({});
  let calls = 0;
  const host: LiveTestHost = {
    ...inner.host,
    maxCaseTimeoutMs: 300_000,
    run: (batch) => {
      calls += 1;
      return calls > 2 && options.deny === "long" && batch.caseTimeoutMs !== undefined
        ? Effect.succeed({ status: "review_denied" as const, rationale: "Denied." })
        : inner.host.run(batch);
    },
  };
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 2) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      return (
        [
          call("live_tests", { ...runAll, cases: ["case-1", "case-2"], caseSeconds: 120 }, "slow"),
          call("live_tests", { ...runAll, cases: ["case-3", "case-4"] }, "fast"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(publicationReviewReserveMs + options.leftMs),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();
  return {
    reruns: inner.batches.slice(2).map((batch) => ({
      cases: batch.cases.map(({ id }) => id),
      caseTimeoutMs: batch.caseTimeoutMs,
    })),
    coverage: published.seen[0]?.coverage,
  };
};

it("reruns each case with the longer limit it last ran with, in a batch of its own", async () => {
  const { reruns, coverage } = await rerunWithLimits({ leftMs: 30 * 60_000 });
  expect(reruns).toEqual([
    { cases: ["case-1", "case-2"], caseTimeoutMs: 120_000 },
    { cases: ["case-3", "case-4"], caseTimeoutMs: undefined },
  ]);
  expect(coverage).toContain("4 pass, 0 fail, 0 inconclusive;");
});

it("goes on to the next rerun batch when Guardian denies one", async () => {
  const { reruns, coverage } = await rerunWithLimits({ deny: "long", leftMs: 30 * 60_000 });
  expect(reruns).toEqual([{ cases: ["case-3", "case-4"], caseTimeoutMs: undefined }]);
  expect(coverage).toContain("2 pass, 0 fail, 0 inconclusive, 2 stale");
});

// With time for the host's own limit but not the longer one, those cases stay stale rather than
// run short and fail on the limit.
it("leaves a case whose longer limit no longer fits as it is", async () => {
  const { reruns, coverage } = await rerunWithLimits({ leftMs: 90_000 });
  expect(reruns).toEqual([{ cases: ["case-3", "case-4"], caseTimeoutMs: undefined }]);
  expect(coverage).toContain("2 pass, 0 fail, 0 inconclusive, 2 stale");
});

/** A clock the test moves, for the harness and the attempt's deadline alike. */
const manualClock = () => {
  const base = Clock.make();
  const time = { now: 1_000_000 };
  const clock: Clock.Clock = {
    [Clock.ClockTypeId]: Clock.ClockTypeId,
    unsafeCurrentTimeMillis: () => time.now,
    unsafeCurrentTimeNanos: () => BigInt(time.now) * 1_000_000n,
    currentTimeMillis: Effect.sync(() => time.now),
    currentTimeNanos: Effect.sync(() => BigInt(time.now) * 1_000_000n),
    sleep: (duration) => base.sleep(duration),
  };
  return { time, clock };
};

// A host with one browser runs a batch's cases one at a time, starting each only while a full
// case limit is left before the batch's deadline, as the local host does, and each case takes
// that whole limit here. With 2.5 minutes for the reruns and a 60 s limit, two of five stale cases
// can run: the host sends only those, and the other three stay stale for a later rerun, rather
// than ending inconclusive on the reruns' own deadline and never running again.
it("sends a one-browser host only the stale cases that can start before the reruns end", async () => {
  const caseTimeoutMs = 60_000;
  const { time, clock } = manualClock();
  const batches: LiveTestBatch[] = [];
  const host: LiveTestHost = {
    maxWorkers: 1,
    caseTimeoutMs,
    schemas: () => Effect.succeed(schemas),
    run: (batch) =>
      Effect.sync(() => {
        batches.push(batch);
        return {
          status: "ran" as const,
          reviewId: "review_batch",
          lanes: 1,
          cases: batch.cases.map((testCase) => {
            if (time.now + caseTimeoutMs > batch.deadlineAt)
              return {
                id: testCase.id,
                outcome: { status: "inconclusive" as const, reason: "deadline" as const },
                durationMs: 0,
              };
            time.now += caseTimeoutMs;
            return {
              id: testCase.id,
              outcome: {
                status: "completed" as const,
                output: { results: [{ name: "Lamp" }], has_next_page: true, next_cursor: "c2" },
              },
              durationMs: caseTimeoutMs,
              lane: 0,
              start: "warm" as const,
            };
          }),
        };
      }),
  };
  const { file } = scoredBatch({ pass: 5, fail: 0 });
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 1) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      return (
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      // The minter's batch takes five minutes, which leaves 2.5 minutes past the review's reserve.
      deadline: Deadline.after(5 * caseTimeoutMs + publicationReviewReserveMs + 150_000, () => time.now),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run(undefined, clock);
  expect(batches.slice(1).map((batch) => batch.cases.map(({ id }) => id))).toEqual([
    ["case-1", "case-2"],
  ]);
  expect(batches[1]?.latestDeadlineAt).toBe(batches[0]?.latestDeadlineAt);
  const record = published.seen[0]?.liveTests as {
    cases: { id: string; results: { playwright: { status: string } } }[];
  };
  expect(record.cases.map((testCase) => testCase.results.playwright.status)).toEqual([
    "pass",
    "pass",
    "stale",
    "stale",
    "stale",
  ]);
});

/**
 * A host that runs every case of a batch one at a time on one browser, as a host may on a site
 * that must see one session at a time: its review takes `reviewMs`, then each case takes its whole
 * limit, and a case starts only while that limit is left before the end it gives the batch,
 * `endOf`: by default its latest end (`latestDeadlineAt`), or its deadline when the harness offers
 * none.
 */
const oneAtATimeHost = (
  time: { now: number },
  reviewMs: number,
  endOf = (batch: LiveTestBatch) => batch.latestDeadlineAt ?? batch.deadlineAt,
) => {
  const caseTimeoutMs = 60_000;
  const batches: LiveTestBatch[] = [];
  const host: LiveTestHost = {
    maxWorkers: 1,
    caseTimeoutMs,
    schemas: () => Effect.succeed(schemas),
    run: (batch) =>
      Effect.sync(() => {
        batches.push(batch);
        time.now += reviewMs;
        const endAt = endOf(batch);
        return {
          status: "ran" as const,
          reviewId: "review_batch",
          lanes: 1,
          cases: batch.cases.map((testCase) => {
            if (time.now + caseTimeoutMs > endAt)
              return {
                id: testCase.id,
                outcome: { status: "inconclusive" as const, reason: "deadline" as const },
                durationMs: 0,
              };
            time.now += caseTimeoutMs;
            return {
              id: testCase.id,
              outcome: {
                status: "completed" as const,
                output: { results: [{ name: "Lamp" }], has_next_page: true, next_cursor: "c2" },
              },
              durationMs: caseTimeoutMs,
              lane: 0,
              start: "warm" as const,
            };
          }),
        };
      }),
  };
  return { host, batches };
};

it("lets a host finish a one-at-a-time rerun before publication past the rerun deadline", async () => {
  const { time, clock } = manualClock();
  const { host } = oneAtATimeHost(time, 2 * 60_000);
  const { file } = scoredBatch({ pass: 13, fail: 0 });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: { ...host, maxWorkers: 6 },
      deadline: Deadline.after(20 * 60_000, () => time.now),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run(undefined, clock);
  const record = published.seen[0]?.liveTests as {
    cases: { results: { playwright: { status: string } } }[];
  };
  expect(record.cases.map((testCase) => testCase.results.playwright.status)).toEqual(
    Array.from({ length: 13 }, () => "pass"),
  );
});

/** One batch of `count` cases on `oneAtATimeHost` in an attempt with `attemptMs` left. */
const oneAtATimeBatch = async (
  count: number,
  attemptMs: number,
  reviewMs = 0,
  endOf?: (batch: LiveTestBatch) => number,
) => {
  const { time, clock } = manualClock();
  const startedAt = time.now;
  const { host, batches } = oneAtATimeHost(time, reviewMs, endOf);
  const { file } = scoredBatch({ pass: count, fail: 0 });
  const published = publications();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(attemptMs, () => time.now),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run(undefined, clock);
  const record = published.seen[0]?.liveTests as {
    outOfTime?: boolean;
    cases: { results: { playwright: { status: string } } }[];
  };
  return {
    batch: batches[0],
    startedAt,
    reruns: batches.length - 1,
    outOfTime: record.outOfTime,
    statuses: record.cases.map((testCase) => testCase.results.playwright.status),
  };
};

// A host that must run a batch's cases one after another, its review first, could fit no more
// than about nine one-minute cases in the batch's ten minutes, so a batch of twelve left cases
// unrun for another batch to pick up. Such a host may end the batch as late as two minutes before
// the attempt's end, so every case runs in the one batch.
it("lets a host that runs cases one at a time end a batch by the attempt's end, not ten minutes", async () => {
  const ran = await oneAtATimeBatch(12, 30 * 60_000, 2 * 60_000);
  expect(ran.batch?.deadlineAt).toBe(ran.startedAt + 10 * 60_000);
  expect(ran.batch?.latestDeadlineAt).toBe(ran.startedAt + 28 * 60_000);
  expect(ran.statuses).toEqual(Array.from({ length: 12 }, () => "pass"));
  expect(ran.outOfTime).toBeUndefined();
  // With less than ten minutes left, the attempt's end is the batch's deadline already.
  const short = await oneAtATimeBatch(3, 8 * 60_000);
  expect(short.batch?.deadlineAt).toBe(short.startedAt + 6 * 60_000);
  expect(short.batch?.latestDeadlineAt).toBeUndefined();
});

// A case the attempt's own end stopped, in a batch its host ran past its ten minutes, means the
// attempt ran out of time for live tests, as when the attempt's end set the batch's deadline.
it("says time ran out when a batch run one case at a time reached the attempt's end", async () => {
  const ran = await oneAtATimeBatch(12, 13 * 60_000);
  expect(ran.batch?.latestDeadlineAt).toBe(ran.startedAt + 11 * 60_000);
  expect(ran.statuses.filter((status) => status === "pass")).toHaveLength(11);
  expect(ran.outOfTime).toBe(true);
  expect(ran.reruns).toBe(0);
  // A case its host's own end stopped, with time left in the attempt for more, spent nothing.
  const own = await oneAtATimeBatch(12, 30 * 60_000, 0, (batch) => batch.deadlineAt + 60_000);
  expect(own.statuses.filter((status) => status === "pass")).toHaveLength(11);
  expect(own.outOfTime).toBeUndefined();
});

// A host with several browsers may still stop a case at the reruns' deadline, such as one whose
// lane started late. That case tested nothing on the published source: it stays stale, its last
// result kept, rather than becoming inconclusive and dropping out of later reruns.
it("keeps a case the reruns' own deadline stopped as stale", async () => {
  const { file } = scoredBatch({ pass: 4, fail: 0 });
  const { host, batches } = liveTestHost((batch) =>
    batch === 1 ? { "case-4": { status: "inconclusive", reason: "deadline" } } : {},
  );
  const published = publications();
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      if (index === 1) await writeWorkspace(root, { "src/tool.ts": `${toolSource}void "edited";\n` });
      return (
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: published.publish,
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();
  expect(batches).toHaveLength(2);
  const record = published.seen[0]?.liveTests as {
    cases: { id: string; results: { playwright: { status: string; lastVerdict?: string } } }[];
  };
  expect(record.cases.find((testCase) => testCase.id === "case-4")?.results.playwright).toMatchObject({
    status: "stale",
    lastVerdict: "pass",
  });
  expect(published.seen[0]?.coverage).toContain("3 pass, 0 fail, 0 inconclusive, 1 stale");
});

// A rerun that fails partway reports the batches and cases that ran before it failed.
it("reports the reruns that ran before one failed", async () => {
  const { file } = scoredBatch({ pass: 60, fail: 0 });
  const inner = liveTestHost({});
  const host: LiveTestHost = {
    ...inner.host,
    // A short limit, so the reruns' time fits every case and only the batch size splits them.
    caseTimeoutMs: 5_000,
    run: (batch) =>
      inner.batches.length === 1
        ? Effect.fail(new MintFailure({ code: "Unavailable" }))
        : inner.host.run(batch),
  };
  const events: { name: string; details: unknown }[] = [];
  const emit = (name: string, details: unknown) =>
    Effect.sync(() => {
      events.push({ name, details });
    });
  const f = await fixture(
    (_request, index) =>
      [call("execute", example, "example"), call("finish_build", finish, "finish")][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(60 * 60_000),
      reviewAndExecute: completedExample,
      publish: publications().publish,
      diagnostics: { emit, retainModelTranscript: emit },
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();
  expect(inner.batches.map((batch) => batch.cases.length)).toEqual([50]);
  expect(events.find((event) => event.name === "mint.live_tests_rerun")?.details).toMatchObject({
    batches: 1,
    cases: 50,
    stopped: "failed",
  });
});

// A host can hold publication review while a counted case fails on the source being published
// (`LiveTestHost.holdReviewOnFailingCases`). The review would deny such a build on that case
// anyway, as a schema mismatch at the line it threw from, after minutes of review time. So
// finish_build names the failing cases and starts no review, and the minter fixes the code or
// retires the case. Once no case can run again, the review decides on the record as before.

/** `host` as a host that holds publication review while a counted case fails. */
const holdingReview = (host: LiveTestHost): LiveTestHost => ({
  ...host,
  holdReviewOnFailingCases: true,
});

/**
 * Publication through a scripted Guardian review, as a host runs it: Guardian starts, then holds
 * publication back on each case that fails on the published Playwright source, as a schema
 * mismatch at the line it threw from, and allows it otherwise. `events` lists what each review
 * emitted.
 */
const guardianPublication = () => {
  const events: string[] = [];
  const publish: MintDependencies["publish"] = (_request, _evidence, hostEvidence) =>
    Effect.suspend(() => {
      events.push("guardian.started");
      const record = hostEvidence?.liveTests as
        | { readonly cases: readonly { readonly id: string; readonly results: Record<string, { readonly status: string }> }[] }
        | undefined;
      const failing = (record?.cases ?? []).filter(
        (testCase) => testCase.results["playwright"]?.status === "fail",
      );
      if (failing.length === 0) {
        events.push("guardian.completed:allow");
        return Effect.succeed({ publicationRef: "published_revision", diagnostics: [] });
      }
      events.push("guardian.completed:deny");
      return Effect.fail(
        new MintFailure({
          code: "ReviewDenied",
          review: {
            outcome: "deny",
            reason: "source_correction",
            reviewId: "review_publication",
            rationale: "A live test case fails on the source being published.",
            findings: failing.map((testCase) => ({
              path: "src/tool.ts",
              byteStart: 0,
              byteEnd: 10,
              category: "schema_mismatch" as const,
              explanation: `Case ${testCase.id} fails on this source.`,
            })),
          },
        }),
      );
    });
  return { events, publish };
};

/** Runs one batch with `counts`, the example, then `finish_build`, through `guardianPublication`. */
const finishThroughGuardian = async (
  counts: Parameters<typeof scoredBatch>[0],
  holdReview: boolean,
) => {
  const { file, outcomes } = scoredBatch(counts);
  const { host, batches } = liveTestHost(outcomes);
  const guardian = guardianPublication();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: holdReview ? holdingReview(host) : host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(batches).toHaveLength(1);
  return { outcome, events: guardian.events, finished: () => resultOf(f.requests[3], "finish") };
};

/** What the refusal tells the minter after it names the failing cases. */
const failingCasesGuidance =
  "and the review holds publication back on a failing case. Prefer fixing the code where a case fails; retire a case, by changing or deleting it in test/cases.json, only where the case itself is wrong. After a code fix, run every case again; then call finish_build.";

it("names a case that fails on the published source instead of starting publication review", async () => {
  // Six of seven cases pass, 85%, which clears the 70% bar.
  const { outcome, events, finished } = await finishThroughGuardian({ pass: 6, fail: 1 }, true);

  // No review started, so no Guardian event: finish_build answered at once, naming the case.
  expect(events).toEqual([]);
  expect(outcome.build).not.toBe("published");
  expect(finished()).toMatchObject({
    status: "not_published",
    code: "PublicationUnavailable",
    reason: "live_test_cases_failing",
    userInputRequired: false,
    instruction: `Publication review not started: live test case case-7 on src/tool.ts fails on this source, ${failingCasesGuidance}`,
  });
});

it("names every failing case of the published version", async () => {
  const { events, finished } = await finishThroughGuardian({ pass: 8, fail: 2 }, true);
  expect(events).toEqual([]);
  expect(finished()).toMatchObject({
    reason: "live_test_cases_failing",
    instruction: `Publication review not started: live test cases case-9 and case-10 on src/tool.ts fail on this source, ${failingCasesGuidance}`,
  });
});

// A case whose output misses the tool's own output schema fails on every host with the runtime's
// InvalidOutput, whose message names each place. finish_build lists every such mismatch of every
// case together, before any review, on a host that holds the review for failing cases or not.
it.each([
  { label: "a host that holds the review", hold: true },
  { label: "a host that does not", hold: false },
])("lists every output schema mismatch of every case at once before the review: $label", async ({ hold }) => {
  const cityMismatch = "The output does not match the tool's output schema at results[].city (invalid).";
  const otherMismatch =
    "The output does not match the tool's output schema at results[].founded (missing), total (invalid).";
  const invalidOutput = (message: string) => ({
    status: "failed" as const,
    errorClass: "InvalidOutput",
    message,
  });
  const { file } = scoredBatch({ pass: 10, fail: 0 });
  const { host } = liveTestHost({
    "case-2": invalidOutput(cityMismatch),
    "case-5": invalidOutput(otherMismatch),
    "case-9": invalidOutput(cityMismatch),
  });
  const guardian = guardianPublication();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: hold ? holdingReview(host) : host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(guardian.events).toEqual([]);
  expect(outcome.build).not.toBe("published");
  const finished = resultOf(f.requests[3], "finish");
  expect(finished).toMatchObject({
    status: "not_published",
    code: "PublicationUnavailable",
    reason: "output_schema_mismatch",
    userInputRequired: false,
  });
  // One answer names every case and every place, each group with its own cases.
  const instruction = String(finished["instruction"]);
  expect(instruction).toContain("3 live test cases");
  expect(instruction).toContain(`${cityMismatch} (case-2 and case-9)`);
  expect(instruction).toContain(`${otherMismatch} (case-5)`);
});

// A host that does not hold the review sends the same build to it, as before: the review starts
// and holds publication back on the failing case as a schema mismatch.
it("sends a read with a failing case to publication review on a host that does not hold it", async () => {
  const { outcome, events, finished } = await finishThroughGuardian({ pass: 6, fail: 1 }, false);
  expect(events).toEqual(["guardian.started", "guardian.completed:deny"]);
  expect(outcome.build).not.toBe("published");
  expect(finished()).toMatchObject({ status: "not_published", code: "ReviewDenied" });
  expect(JSON.stringify(finished())).toContain("schema_mismatch");
});

it.each([
  { label: "every case passes", counts: { pass: 7, fail: 0 } },
  // Inconclusive cases tested nothing about the tool, so they hold nothing back.
  { label: "the rest are inconclusive", counts: { pass: 5, fail: 0, inconclusive: 2 } },
])("starts publication review as before when no counted case fails: $label", async ({ counts }) => {
  const { outcome, events } = await finishThroughGuardian(counts, true);
  expect(events).toEqual(["guardian.started", "guardian.completed:allow"]);
  expect(outcome.build).toBe("published");
});

// Below 70% the bar's own refusal stands, worded as before.
it("keeps the bar's refusal for a read whose cases pass below 70%", async () => {
  const { events, finished } = await finishThroughGuardian({ pass: 2, fail: 5 }, true);
  expect(events).toEqual([]);
  expect(finished()).toMatchObject({ reason: "live_tests_below_threshold" });
});

// Retiring the case releases the hold: the review then judges the retired failure from the
// record, as it does any retired case.
it("starts publication review once the minter retires the failing case", async () => {
  const { file, outcomes } = scoredBatch({ pass: 6, fail: 1 });
  const { host } = liveTestHost(outcomes);
  const guardian = guardianPublication();
  const recorded: PublicationDecision[] = [];
  let root = "";
  const f = await fixture(
    async (_request, index) => {
      // After the refusal, the minter deletes the case it judged wrong.
      if (index === 3)
        await writeWorkspace(root, {
          "test/cases.json": JSON.stringify({ cases: file.cases.filter(({ id }) => id !== "case-7") }),
        });
      return (
        [
          call("live_tests", runAll, "run"),
          call("execute", example, "example"),
          call("finish_build", finish, "finish"),
          call("finish_build", finish, "again"),
        ][index] ?? prose()
      );
    },
    {
      liveTests: holdingReview(host),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
      publicationDecisions: {
        record: (decision) =>
          Effect.sync(() => {
            recorded.push(decision);
          }),
        list: Effect.sync(() => recorded),
      },
    },
    read,
  );
  root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(resultOf(f.requests[3], "finish")).toMatchObject({ reason: "live_test_cases_failing" });
  // The refusal is the minter's to fix and needs a new live observation, like the bar's.
  expect(recorded[0]).toMatchObject({
    outcome: "refused",
    code: "PublicationUnavailable",
    reason: "live_test_cases_failing",
    failedChecks: ["live_test_cases_failing"],
    recovery: "new_observation",
  });
  expect(guardian.events).toEqual(["guardian.started", "guardian.completed:allow"]);
  expect(outcome.build).toBe("published");
});

// A refusal that names failing cases is the minter's to fix, so it grants no host_refused ending.
it("grants no host_refused ending after naming a failing case", async () => {
  const { file, outcomes } = scoredBatch({ pass: 6, fail: 1 });
  const { host } = liveTestHost(outcomes);
  const guardian = guardianPublication();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
        call(
          "report_blocked",
          { reason: "host_refused", explanation: "A Pomerado check refused publication." },
          "blocked",
        ),
      ][index] ?? prose(),
    {
      liveTests: holdingReview(host),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(guardian.events).toEqual([]);
  expect(JSON.stringify(resultOf(f.requests[4], "blocked"))).toContain("host_not_refused");
  expect(outcome.blocked?.reason).not.toBe("host_refused");
});

// Once no case can run again, a refusal that asks for that could never be met: the review decides
// on the record as it is, as for the bar.
it.each([
  { label: "no further batch fits after the last one", way: "capped" },
  { label: "a later batch the host refused as no_time", way: "no_time" },
  { label: "a case the attempt's deadline stopped", way: "deadline" },
] as const)("starts publication review with a failing case once no case can run again: $label", async ({ way }) => {
  const { file, outcomes } = scoredBatch({ pass: 6, fail: 1 });
  const scored =
    way === "deadline"
      ? { ...outcomes, "case-3": { status: "inconclusive" as const, reason: "deadline" as const } }
      : outcomes;
  const { host, batches } = liveTestHost(scored);
  // Hold first, then cap: the cap reads the batches each time it is asked.
  const holding = holdingReview(host);
  const liveTests = way === "deadline" ? holding : cappedAfterOneBatch(holding, batches);
  const steps =
    way === "no_time"
      ? [call("live_tests", runAll, "run"), call("live_tests", runAll, "again")]
      : [call("live_tests", runAll, "run")];
  const guardian = guardianPublication();
  const f = await fixture(
    (_request, index) =>
      [...steps, call("execute", example, "example"), call("finish_build", finish, "finish")][index] ??
      prose(),
    {
      liveTests,
      deadline: Deadline.after(way === "deadline" ? 5 * 60_000 : 30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  await f.run();
  expect(batches).toHaveLength(1);
  if (way === "no_time") expect(resultOf(f.requests[2], "again")).toMatchObject({ status: "no_time" });
  expect(guardian.events).toEqual(["guardian.started", "guardian.completed:deny"]);
});

// Only the version finish_build publishes is held: an HTTP version's failures beside a published
// Playwright version go to the review from its own results, as before.
it("never holds a published Playwright version back on an HTTP version's failing cases", async () => {
  const { host } = liveTestHost((batch) =>
    batch === 0
      ? { nothing: emptyResults }
      : { "repeat-1": httpFailure, "sort-price": httpFailure, nothing: httpFailure, "page-2": httpFailure },
  );
  const guardian = guardianPublication();
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run_playwright"),
        call("live_tests", runHttp, "run_http"),
        call("execute", example, "example"),
        call("finish_build", finish, "finish"),
      ][index] ?? prose(),
    {
      liveTests: holdingReview(host),
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: guardian.publish,
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, {
    "src/tool.ts": toolSource,
    "src/tool-http.mjs": httpSource,
    "test/cases.json": JSON.stringify(cases),
  });
  const outcome = await f.run();
  expect(guardian.events).toEqual(["guardian.started", "guardian.completed:allow"]);
  expect(outcome.build).toBe("published");
});

// A live test batch since the host refused a submission is new evidence, so the same submission
// sent again after a later finish_build got past that refusal is a new refusal, which a
// host_refused report stands on.
it("counts a host refusal of a resent submission after a live test batch since as a new refusal", async () => {
  const { file, outcomes } = scoredBatch({ pass: 7, fail: 0 });
  const { host, batches } = liveTestHost(outcomes);
  const refusals = [
    new MintFailure({ code: "PublicationUnavailable", reason: "autofill_recipe_not_verified" }),
    new MintFailure({
      code: "ReviewDenied",
      review: {
        outcome: "deny",
        reason: "source_correction",
        reviewId: "review_correction",
        rationale: "Read the price from the result row.",
        findings: [],
      },
    }),
    new MintFailure({ code: "PublicationUnavailable", reason: "autofill_recipe_not_verified" }),
  ];
  let published = 0;
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("live_tests", runAll, "run"),
        call("execute", example, "example"),
        call("finish_build", finish, "refused"),
        call("finish_build", { ...finish, coverage: "Reviewed again." }, "denied"),
        call("live_tests", runAll, "again"),
        call("finish_build", finish, "resent"),
        call("report_blocked", { reason: "host_refused", explanation }, "blocked"),
      ][index] ?? prose(),
    {
      liveTests: host,
      deadline: Deadline.after(30 * 60_000),
      reviewAndExecute: completedExample,
      publish: () => Effect.fail(refusals[published++] ?? refusals[0]!),
    },
    read,
  );
  const root = (f.workspace as unknown as { root: string }).root;
  await writeWorkspace(root, { "src/tool.ts": toolSource, "test/cases.json": JSON.stringify(file) });
  const outcome = await f.run();
  expect(batches).toHaveLength(2);
  expect(published).toBe(3);
  expect(resultOf(f.requests[6], "resent")).toMatchObject({ reason: "autofill_recipe_not_verified" });
  expect(outcome.blocked).toEqual({ reason: "host_refused", explanation });
});
