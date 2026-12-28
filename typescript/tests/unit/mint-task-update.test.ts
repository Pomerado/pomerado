import { Usage } from "@openai/agents";
import type { ModelRequest, ModelResponse } from "@openai/agents";
import { Effect, Either } from "effect";
import { afterEach, expect, it } from "vitest";
import type {
  AgentInputRequest,
  MintDependencies,
  TaskUpdateApplication,
  TaskUpdateCandidate,
} from "../../src/mint/contracts.js";
import { MintFailure } from "../../src/mint/contracts.js";
import type { TaskUpdateDecision } from "../../src/guardian/task-update.js";
import type {
  OutcomeReviewHost,
  OutcomeReviewSnapshot,
} from "../../src/mint/outcome-review-contracts.js";
import { makeOpenAIMinter } from "../../src/mint/openai.js";
import { memoryPublicationDecisions } from "../../src/standalone/publication-decisions.js";
import { validateAnswer } from "../../src/runtime/input-request.js";
import { makeMintContinuationFixture, readAllow } from "../support/mint-fixtures.js";
import { portableJobSession } from "../support/portable-mint.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const fixture = makeMintContinuationFixture(cleanups, portableJobSession, makeOpenAIMinter);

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
/** The parsed result the harness returned for a call, from the request after it. */
const resultOf = (requests: readonly ModelRequest[], callId: string) => {
  for (const request of requests) {
    const input = request.input;
    if (!Array.isArray(input)) continue;
    const item = input.find(
      (entry) => entry.type === "function_call_result" && entry.callId === callId,
    );
    if (item === undefined || item.type !== "function_call_result") continue;
    const output = item.output;
    const text =
      typeof output === "string"
        ? output
        : Array.isArray(output)
          ? output.map((part) => ("text" in part ? part.text : "")).join("")
          : "text" in output
            ? output.text
            : "";
    return JSON.parse(text) as Record<string, unknown>;
  }
  return undefined;
};
const example = {
  purpose: "example",
  target: "pureFiles",
  entrypoint: "src/tool.ts",
  fixtureRefs: [],
  caseFilter: [],
  maxWorkers: 1,
  timeoutSeconds: 30,
};
const publication = {
  entrypoint: "src/tool.ts",
  executionId: "execution_one",
  metadata: { name: "notes", description: "Read the saved notes" },
  coverage: "One example ran.",
};
const site = "https://notes.example.test";

/** The caller answers each request in turn, as the wire would give it. */
const answering = (wire: readonly Readonly<Record<string, unknown>>[]) => {
  let index = 0;
  return (submitted: AgentInputRequest) =>
    Effect.sync(() =>
      Either.getOrThrow(
        validateAnswer(
          { ...submitted, id: "5b3f0e2a-6c1d-4f7e-9a8b-0c2d4e6f8a1b", source: "agent" },
          wire[index++] ?? {},
        ),
      ),
    );
};

/**
 * A scripted Guardian and host for task updates: Guardian decides each review in turn, and the
 * host applies what it is given, unless `host` answers instead.
 */
const updateHost = (
  decisions: readonly TaskUpdateDecision["outcome"][],
  host?: (
    application: TaskUpdateApplication,
  ) => ReturnType<NonNullable<MintDependencies["applyTaskUpdate"]>>,
) => {
  const reviews: TaskUpdateCandidate[] = [];
  const applied: TaskUpdateApplication[] = [];
  const overrides: Partial<MintDependencies> = {
    reviewTaskUpdate: (candidate) =>
      Effect.sync(() => {
        reviews.push(candidate);
        return {
          outcome: decisions[reviews.length - 1] ?? "reword",
          rationale: "Scripted review.",
          reviewId: `review_${reviews.length}`,
        };
      }),
    applyTaskUpdate: (application) =>
      host?.(application) ??
      Effect.sync(() => {
        applied.push(application);
        return { outcome: "applied" as const };
      }),
  };
  return { reviews, applied, overrides };
};

const saveQuestion = {
  questions: [
    {
      id: "save",
      type: "choice",
      prompt: "The notes page only saves a note when you submit it. May this build save it?",
      options: [
        { id: "save", label: "Yes, save the note on the site" },
        { id: "look", label: "No, only look at the notes" },
      ],
    },
  ],
};
const toWrite = {
  summary: "Save the note on the site instead of only reading the notes.",
  changes: [{ setting: "effect", effect: "write" }],
  confirmedBy: ["save"],
  recommend: "update",
};

it("turns a read build into a write build once the caller picks the option the minter wrote", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [call("request_input", saveQuestion, "ask"), call("mint_update", toWrite, "update")][index] ??
      prose(),
    { ...updates.overrides, askInput: answering([{ save: "save" }]), repeatableRead: true },
    { effect: "read", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "updated",
    task: { revision: 1, effect: "write", siteOrigin: site },
    repeatableRead: false,
  });
  // Guardian read the caller's pick as the option's own words, and the host applied a write.
  expect(updates.reviews[0]?.update.confirmation).toEqual([
    {
      id: "save",
      question: saveQuestion.questions[0]?.prompt,
      answer: "Yes, save the note on the site",
    },
  ]);
  expect(updates.reviews[0]?.current).toMatchObject({ revision: 0, effect: "read" });
  expect(updates.applied[0]?.next).toMatchObject({ revision: 1, effect: "write" });
});

// A write build that confirms a page default before its first act step is still a write build:
// the host, not the minter, gives the review the build's effect, so the review never reads the
// update as a read build's.
it("gives a write build's update review the write effect before its first act step", async () => {
  const updates = updateHost(["allow"]);
  const deliveryQuestion = {
    questions: [
      {
        id: "delivery",
        type: "choice",
        prompt: "The order form preselects standard delivery. Keep standard delivery?",
        options: [
          { id: "standard", label: "Yes, keep standard delivery" },
          { id: "stop", label: "No, stop" },
        ],
      },
    ],
  };
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", deliveryQuestion, "ask"),
        call(
          "mint_update",
          {
            summary: "Keep the form's standard delivery, as the caller confirmed.",
            changes: [{ setting: "input", values: { delivery: "standard" } }],
            confirmedBy: ["delivery"],
            recommend: "update",
          },
          "update",
        ),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ delivery: "standard" }]) },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "updated",
    task: { revision: 1, effect: "write" },
  });
  expect(updates.reviews).toHaveLength(1);
  expect(updates.reviews[0]?.update.effect).toBe("write");
  expect(updates.reviews[0]?.current).toMatchObject({ revision: 0, effect: "write" });
  expect(updates.applied[0]?.next).toMatchObject({ revision: 1, effect: "write" });
  // The minter reads the same rule: a confirmed answer settles a decision that held a step for
  // the caller's input, authority or confirmation, never one made because a step weakens security.
  const mintUpdate = f.requests[0]?.tools.find((tool) => tool.name === "mint_update");
  expect(JSON.stringify(mintUpdate ?? null)).toContain(
    JSON.stringify(
      "No update removes the requested action itself or allows repeating a write that may have committed. The one exception to the first: a write build that has sent no write may become a read of the same task when the caller confirms that change. The caller's confirmed answer settles a Guardian decision that held a step for their input, authority or confirmation, a scope decision included, but never one made because a step weakens security or safety.",
    ).slice(1, -1),
  );
});

it("drops a prerequisite the caller said the site does not offer", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call(
          "request_input",
          {
            questions: [
              {
                id: "check",
                type: "text",
                prompt:
                  "The site shows no way to check a note's history before saving. How should the build go on?",
              },
            ],
          },
          "ask",
        ),
        call(
          "mint_update",
          {
            summary: "Save the note without checking its history first.",
            changes: [
              { setting: "requirement", change: "drop", text: "Check the note's history first." },
            ],
            confirmedBy: ["check"],
            recommend: "update",
          },
          "update",
        ),
        call("execute", example, "example"),
        call("finish_build", publication, "publish"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ check: "Skip the history check and just save it" }]),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({ status: "updated" });
  expect(updates.applied[0]?.next.updates).toEqual([
    {
      revision: 1,
      summary: "Save the note without checking its history first.",
      changes: [
        { setting: "requirement", change: "drop", text: "Check the note's history first." },
      ],
      confirmation: [
        {
          id: "check",
          question:
            "The site shows no way to check a note's history before saving. How should the build go on?",
          answer: "Skip the history check and just save it",
        },
      ],
      reviewId: "review_1",
      requestDigest: expect.any(String),
    },
  ]);
  expect(outcome.build).toBe("published");
});

it("moves the build to another site of the same product, with the host rebinding it", async () => {
  const sister = "https://notes.example.org";
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call(
          "request_input",
          {
            questions: [
              {
                id: "site",
                type: "choice",
                prompt: `Your notes live on ${sister}, not on this site. Build the tool there?`,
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
            summary: `Build the tool on ${sister}, where the caller's notes live.`,
            changes: [{ setting: "site", origin: sister }],
            confirmedBy: ["site"],
            recommend: "update",
          },
          "update",
        ),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ site: "move" }]) },
    { siteOrigin: site },
  );
  await f.run();
  expect(updates.applied[0]).toMatchObject({
    current: { siteOrigin: site },
    next: { siteOrigin: sister, revision: 1 },
  });
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "updated",
    task: { siteOrigin: sister, siteDomain: "example.org" },
  });
});

it("asks the caller first when the host needs a login for the new site", async () => {
  const sister = "https://notes.example.org";
  const updates = updateHost(["allow"], () =>
    Effect.succeed({
      outcome: "clarification_required" as const,
      reason: "login_required",
      notice: "The account has no saved login for the new site. Ask the caller to add one.",
    }),
  );
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "site", type: "text", prompt: "Where?" }] }),
        call(
          "mint_update",
          {
            summary: `Build the tool on ${sister}.`,
            changes: [{ setting: "site", origin: sister }],
            confirmedBy: ["site"],
            recommend: "update",
          },
          "update",
        ),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ site: sister }]) },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "clarification_required",
    source: "host",
    reason: "login_required",
  });
  expect(outcome).not.toHaveProperty("blocked");
});

it("ends the build blocked with the recommendation when the change is a different task", async () => {
  const updates = updateHost(["allow"]);
  const suggestedRequest = "Book a table at the restaurant the caller picks on the booking site.";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "task", type: "text", prompt: "What next?" }] }),
        call(
          "mint_update",
          {
            summary: "The caller now wants to book a table, not list restaurant hours.",
            changes: [{ setting: "purpose", text: "Book a table at a restaurant." }],
            confirmedBy: ["task"],
            recommend: "new_mint",
            suggestedRequest,
          },
          "update",
        ),
        call("execute", example, "after"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([
        { task: "Actually book me a table" },
        { start_over: { confirmed: true } },
      ]),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: {
      reason: "new_mint_recommended",
      explanation: "The caller now wants to book a table, not list restaurant hours.",
      suggestedRequest,
    },
  });
  // The build ends with the update: nothing runs after it, and the host applied nothing.
  expect(f.counts().executed).toBe(0);
  expect(updates.applied).toEqual([]);
});

it("ends the build blocked when Guardian agrees the change belongs in a new build", async () => {
  const updates = updateHost(["new_mint"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "task", type: "text", prompt: "What next?" }] }),
        call(
          "mint_update",
          {
            summary: "Order supplies on another vendor's store instead.",
            changes: [{ setting: "site", origin: "https://store.vendor.test" }],
            confirmedBy: ["task"],
            recommend: "new_mint",
            suggestedRequest: "Order the listed supplies on the other vendor's store.",
          },
          "update",
        ),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ task: "Use the other vendor" }, { start_over: { confirmed: true } }]),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(outcome.blocked).toEqual({
    reason: "new_mint_recommended",
    explanation: "Order supplies on another vendor's store instead.",
    suggestedRequest: "Order the listed supplies on the other vendor's store.",
  });
  expect(updates.applied).toEqual([]);
});

// A test-only note in an answer ("don't place a real order") read as a new task ended a long
// write build, and an aside about a return date ended a read build, with nobody asked.
it.each([
  ["a no", { start_over: { confirmed: false } }],
  ["no answer", undefined],
] as const)(
  "asks the caller once whether to start over before a new build ends this one, and goes on after %s",
  async (_case, wire) => {
    const updates = updateHost(["allow"]);
    const recommendation = {
      summary: "The caller now wants the order review, not a purchase.",
      changes: [{ setting: "purpose", text: "Show the order review." }],
      confirmedBy: ["task"],
      recommend: "new_mint",
      suggestedRequest:
        "Show the guest checkout's order review and total without placing the order.",
    };
    const asked: AgentInputRequest[] = [];
    const answer = answering([
      { task: "Use my billing address. Don't place a real order." },
      wire ?? {},
    ]);
    const f = await fixture(
      (_request, index) =>
        [
          call("request_input", { questions: [{ id: "task", type: "text", prompt: "Where to?" }] }),
          call("mint_update", recommendation, "first"),
          call("mint_update", recommendation, "again"),
        ][index] ?? prose(),
      {
        ...updates.overrides,
        askInput: (request) => {
          asked.push(request);
          const unanswered = new MintFailure({
            code: "Unavailable",
            noResponse: { possibleCommit: false },
          });
          return asked.length === 2 && wire === undefined
            ? Effect.fail(unanswered)
            : answer(request);
        },
      },
      { siteOrigin: site },
    );
    const outcome = await f.run();
    expect(asked[1]?.questions).toEqual([
      {
        id: "start_over",
        type: "confirm",
        prompt:
          "This build read your answer as a different task: The caller now wants the order review, not a purchase. Start over with a new build, yes or no? Yes ends this build and suggests this request for the new one: Show the guest checkout's order review and total without placing the order. No keeps this build on the task you asked for, with your answer as a note on it.",
      },
    ]);
    const kept = {
      status: "update_refused",
      reason: "owner_kept_build",
      instruction:
        "The caller didn't say yes to starting over, so nothing changed and this build goes on under the current task. Take their answer as a note on this task, and don't recommend a new build again.",
    };
    expect(resultOf(f.requests, "first")).toMatchObject(kept);
    // Asked once: the same recommendation again is refused before review, asking nobody.
    expect(resultOf(f.requests, "again")).toMatchObject(kept);
    expect(asked).toHaveLength(2);
    expect(updates.reviews).toHaveLength(1);
    expect(outcome).not.toHaveProperty("blocked");
  },
);

// Guardian called the minter's revised requirement a new task, and the host ended the build with
// that call: the owner was told to start over, with no request to send, for the task they asked for.
const revisedRequirement = {
  summary: "Convert the uploaded PDF and return its text, without a preview step.",
  changes: [{ setting: "requirement", change: "drop", text: "Show a preview before converting." }],
  confirmedBy: ["task"],
  recommend: "update",
};

it("asks the caller to confirm when Guardian finds the minter's same-task update a new build", async () => {
  const updates = updateHost(["new_mint"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "task", type: "text", prompt: "What next?" }] }),
        call("mint_update", revisedRequirement, "update"),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ task: "Skip the preview" }]) },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "update")).toEqual({
    status: "clarification_required",
    userInputRequired: false,
    source: "guardian",
    rationale: "Scripted review.",
    instruction:
      "Nothing changed. Ask the caller with request_input about what the rationale says is unconfirmed, naming the change plainly, then call mint_update again naming the questions they answered in confirmedBy.",
  });
  expect(outcome).not.toHaveProperty("blocked");
  expect(updates.applied).toEqual([]);
});

it.each(["allow", "clarify", "reword", "new_mint"] as const)(
  "never ends a build as a new-build recommendation without a suggested request (Guardian %s)",
  async (decision) => {
    const updates = updateHost([decision]);
    const f = await fixture(
      (_request, index) =>
        [
          call("request_input", { questions: [{ id: "task", type: "text", prompt: "What next?" }] }),
          call("mint_update", revisedRequirement, "update"),
        ][index] ?? prose(),
      { ...updates.overrides, askInput: answering([{ task: "Skip the preview" }]) },
      { siteOrigin: site },
    );
    const outcome = await f.run();
    if (outcome.blocked?.reason === "new_mint_recommended")
      expect(outcome.blocked).toHaveProperty("suggestedRequest");
    expect(resultOf(f.requests, "update")?.["status"]).not.toBe("new_mint_recommended");
  },
);

// The owner said the change is the same task, and Guardian still called it a new build: asking the
// owner again would only repeat the loop until the build ran out of turns.
it("asks the minter to reword, not the owner again, when Guardian calls the same change a new build twice", async () => {
  const updates = updateHost(["new_mint", "new_mint"]);
  const sameTask = {
    questions: [
      {
        id: "same",
        type: "choice",
        prompt: "Is converting the PDF without a preview still the task you asked for?",
        options: [
          { id: "same", label: "Yes, the same task" },
          { id: "other", label: "No, a different task" },
        ],
      },
    ],
  };
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "task", type: "text", prompt: "What next?" }] }),
        call("mint_update", revisedRequirement, "first"),
        call("request_input", sameTask, "confirm"),
        // The retry rewords the summary and cites the owner's yes: still the same change.
        call(
          "mint_update",
          {
            ...revisedRequirement,
            summary: "Skip the preview and return the PDF's text, which the owner confirmed.",
            confirmedBy: ["task", "same"],
          },
          "second",
        ),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ task: "Skip the preview" }, { same: "same" }]),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "first")).toMatchObject({
    status: "clarification_required",
    source: "guardian",
  });
  expect(resultOf(f.requests, "second")).toEqual({
    status: "reword",
    userInputRequired: false,
    rationale: "Scripted review.",
    instruction:
      "Nothing changed, and the build continues under the current task. Revise the update using the rationale and call mint_update again, or continue without it.",
  });
  // Guardian still decided both, the second with the owner's yes before it.
  expect(updates.reviews).toHaveLength(2);
  expect(updates.reviews[1]?.update.confirmation.map(({ id }) => id)).toEqual(["task", "same"]);
  expect(outcome).not.toHaveProperty("blocked");
  expect(updates.applied).toEqual([]);
});

it("asks the owner again when Guardian calls a change a new build after an update applied", async () => {
  const updates = updateHost(["new_mint", "allow", "new_mint"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "task", type: "text", prompt: "What next?" }] }),
        call("mint_update", revisedRequirement, "first"),
        call(
          "mint_update",
          {
            summary: "Convert the PDF the caller named.",
            changes: [{ setting: "input", values: { file: "notes.pdf" } }],
            confirmedBy: ["task"],
            recommend: "update",
          },
          "applied",
        ),
        call("mint_update", revisedRequirement, "later"),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ task: "Skip the preview" }]) },
    { siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "first")).toMatchObject({
    status: "clarification_required",
    source: "guardian",
  });
  expect(resultOf(f.requests, "applied")).toMatchObject({ status: "updated" });
  expect(resultOf(f.requests, "later")).toMatchObject({
    status: "clarification_required",
    source: "guardian",
  });
});

// Screening swaps a private value for a longer marker, so a suggested request under the limit as
// written can end past it. The ending used to drop it, and the caller got nothing to send.
it("asks the minter to shorten a suggested request that screening pushed past the limit", async () => {
  const updates = updateHost(["allow"]);
  const marker = "[a private value the host withheld from the caller]";
  const written =
    `Order the listed supplies on the other vendor's store for account ACCT-4471. ${"Keep the current quantities. ".repeat(14)}`.trim();
  expect(written.length).toBeLessThanOrEqual(500);
  expect(written.replaceAll("ACCT-4471", marker).length).toBeGreaterThan(500);
  const shorter = "Order the listed supplies on the other vendor's store.";
  const recommendation = {
    summary: "The caller now wants to order from another vendor's store.",
    changes: [{ setting: "purpose", text: "Order supplies on another vendor's store." }],
    confirmedBy: ["task"],
    recommend: "new_mint",
  };
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "task", type: "text", prompt: "What next?" }] }),
        call("mint_update", { ...recommendation, suggestedRequest: written }, "long"),
        call("mint_update", { ...recommendation, suggestedRequest: shorter }, "short"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ task: "Use the other vendor" }, { start_over: { confirmed: true } }]),
      redactCallerText: (text) => text.replaceAll("ACCT-4471", marker),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(outcome.blocked).toEqual({
    reason: "new_mint_recommended",
    explanation: recommendation.summary,
    suggestedRequest: shorter,
  });
  expect(resultOf(f.requests, "long")).toEqual({
    status: "update_invalid",
    userInputRequired: false,
    reason: "suggested_request_too_long",
    instruction:
      "Private values in suggestedRequest made it longer than 500 characters once screened. Shorten it, leave private values out, and call mint_update again.",
  });
  // The long one never reached Guardian.
  expect(updates.reviews).toHaveLength(1);
  expect(updates.reviews[0]?.update.suggestedRequest).toBe(shorter);
});

it("keeps building after Guardian asks to reword an update", async () => {
  const updates = updateHost(["reword", "allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "date", type: "text", prompt: "Which day?" }] }),
        call(
          "mint_update",
          {
            summary: "Change the day.",
            changes: [{ setting: "input", values: { day: "2026-11-02" } }],
            confirmedBy: ["date"],
            recommend: "update",
          },
          "first",
        ),
        call(
          "mint_update",
          {
            summary: "Look up notes for November 2 instead of November 1, as the caller asked.",
            changes: [{ setting: "input", values: { day: "2026-11-02" } }],
            confirmedBy: ["date"],
            recommend: "update",
          },
          "second",
        ),
        call("execute", example, "example"),
        call("finish_build", publication, "publish"),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ date: "November 2 instead" }]) },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "first")).toMatchObject({
    status: "reword",
    rationale: "Scripted review.",
  });
  expect(resultOf(f.requests, "second")).toMatchObject({ status: "updated" });
  expect(updates.applied).toHaveLength(1);
  expect(updates.applied[0]?.next.businessInput).toEqual({ day: "2026-11-02" });
  expect(outcome.build).toBe("published");
});

it("asks the minter to confirm an update that cites no answered question", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [call("mint_update", { ...toWrite, confirmedBy: ["save"] }, "update")][index] ?? prose(),
    { ...updates.overrides, repeatableRead: true },
    { effect: "read", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "clarification_required",
    source: "host",
    unanswered: ["save"],
  });
  expect(updates.reviews).toEqual([]);
});

/** Execution receipts numbered in order, each completed with a protected result. */
const numberedExecutions = () => {
  let count = 0;
  const reviewAndExecute: MintDependencies["reviewAndExecute"] = (_input, beforeDispatch) =>
    (beforeDispatch?.(readAllow) ?? Effect.void).pipe(
      Effect.zipRight(
        Effect.sync(() => {
          count++;
          return {
            executionId: `execution_${count}`,
            status: "completed" as const,
            effect: "verified" as const,
            resultRef: `protected_${count}`,
            observations: { value: "public" },
          };
        }),
      ),
    );
  return reviewAndExecute;
};
const sister = "https://notes.example.org";
const siteQuestion = {
  questions: [
    {
      id: "site",
      type: "choice",
      prompt: `Your notes live on ${sister}. Build the tool there?`,
      options: [
        { id: "move", label: `Yes, use ${sister}` },
        { id: "stay", label: "No, stay here" },
      ],
    },
  ],
};
const toSister = {
  summary: `Build the tool on ${sister}, where the caller's notes live.`,
  changes: [{ setting: "site", origin: sister }],
  confirmedBy: ["site"],
  recommend: "update",
};

// Guardian judges a proposed change against the host's own record of the refusal that led to it,
// not only the minter's account of it.
it("shows the update review the host's publication refusal", async () => {
  const updates = updateHost(["allow"]);
  const decisions = memoryPublicationDecisions();
  const dateQuestion = {
    questions: [
      {
        id: "date",
        type: "choice",
        prompt: "The site does not take notes dated on a weekend. Use Monday instead?",
        options: [
          { id: "monday", label: "Yes, use Monday" },
          { id: "stop", label: "No, stop" },
        ],
      },
    ],
  };
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...example, purpose: "act", target: "liveBrowser" }, "act"),
        call("finish_build", { ...publication, executionId: "execution_1" }, "refused"),
        call("request_input", dateQuestion, "ask"),
        call(
          "mint_update",
          {
            summary: "Date the note Monday, since the site refuses weekend dates.",
            changes: [{ setting: "input", values: { date: "monday" } }],
            confirmedBy: ["date"],
            recommend: "update",
          },
          "update",
        ),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ date: "monday" }]),
      reviewAndExecute: numberedExecutions(),
      publicationDecisions: decisions,
      publish: () =>
        Effect.fail(
          new MintFailure({ code: "PublicationUnavailable", reason: "write_not_submitted" }),
        ),
    },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "refused")).toMatchObject({ reason: "write_not_submitted" });
  const held = await Effect.runPromise(decisions.list);
  expect(held).toEqual([
    expect.objectContaining({ reason: "write_not_submitted", recovery: "write_completion" }),
  ]);
  expect(updates.reviews).toHaveLength(1);
  expect(updates.reviews[0]?.update.publicationDecisions).toEqual(held);
});

it("publishes after a site change only an example that ran on the new site", async () => {
  const updates = updateHost(["allow"]);
  const decisions = memoryPublicationDecisions();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "before"),
        call("request_input", siteQuestion, "ask"),
        call("mint_update", toSister, "update"),
        call("finish_build", { ...publication, executionId: "execution_1" }, "stale"),
        call("execute", example, "after"),
        call("finish_build", { ...publication, executionId: "execution_2" }, "publish"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ site: "move" }]),
      repeatableRead: true,
      reviewAndExecute: numberedExecutions(),
      publicationDecisions: decisions,
    },
    { effect: "read", siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({ status: "updated" });
  expect(resultOf(f.requests, "stale")).toMatchObject({
    status: "not_published",
    reason: "example_before_site_change",
  });
  expect(outcome.build).toBe("published");
  // The stale refusal is host evidence: a fresh example on the current site recovers it.
  expect(await Effect.runPromise(decisions.list)).toEqual([
    expect.objectContaining({
      outcome: "refused",
      reason: "example_before_site_change",
      executionId: "execution_1",
      recovery: "new_observation",
    }),
    expect.objectContaining({ outcome: "published", executionId: "execution_2" }),
  ]);
  expect(f.counts().published).toBe(1);
});

it("lets a read build that ran its live example become a write, and publishes only the write", async () => {
  const updates = updateHost(["allow"]);
  const decisions = memoryPublicationDecisions();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "read"),
        call("request_input", saveQuestion, "ask"),
        call("mint_update", toWrite, "update"),
        call("finish_build", { ...publication, executionId: "execution_1" }, "stale"),
        call("execute", { ...example, purpose: "act", target: "liveBrowser" }, "act"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ save: "save" }]),
      repeatableRead: false,
      reviewAndExecute: numberedExecutions(),
      publicationDecisions: decisions,
    },
    { effect: "read", siteOrigin: site },
  );
  await f.run();
  // The read's receipt is refused as host evidence: the write itself is still to do.
  expect(await Effect.runPromise(decisions.list)).toEqual([
    expect.objectContaining({
      outcome: "refused",
      reason: "example_before_effect_change",
      executionId: "execution_1",
      recovery: "write_completion",
    }),
  ]);
  expect(resultOf(f.requests, "read")).toMatchObject({ status: "completed" });
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "updated",
    task: { revision: 1, effect: "write" },
  });
  expect(resultOf(f.requests, "stale")).toMatchObject({
    status: "not_published",
    reason: "example_before_effect_change",
  });
  expect(resultOf(f.requests, "act")).toMatchObject({ status: "completed" });
});

it("refuses a site change once the build cannot run another live example", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "example"),
        call("request_input", siteQuestion, "ask"),
        call("mint_update", toSister, "update"),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ site: "move" }]), repeatableRead: false },
    { effect: "read", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "no_live_example_left",
  });
  expect(String(resultOf(f.requests, "update")?.["instruction"])).toContain("new_mint");
  expect(updates.reviews).toEqual([]);
});

it("refuses a site change while the write session is open", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...example, purpose: "act", target: "liveBrowser" }, "act"),
        call("request_input", siteQuestion, "ask"),
        call("mint_update", toSister, "update"),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ site: "move" }]) },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "act")).toMatchObject({ status: "completed" });
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "write_session_open",
  });
  expect(updates.reviews).toEqual([]);
});

// A build that started on one site, such as a sign-in host, and needs another can't move on a host
// that can't move builds. Asking the caller to confirm a move the host then refuses wastes the
// build, so the host refuses the move when the minter proposes it, and the new build the minter
// recommends next shows Guardian the host's report.
it("refuses a site move when proposed on a host that can't move builds, and shows Guardian why", async () => {
  const updates = updateHost(["allow"]);
  const suggestedRequest = `Read the saved notes on ${sister}.`;
  const asked: AgentInputRequest[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("mint_update", { ...toSister, confirmedBy: [] }, "move"),
        call("mint_update", toSister, "confirmed"),
        call(
          "mint_update",
          { ...toSister, confirmedBy: [], recommend: "new_mint", suggestedRequest },
          "new_build",
        ),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      siteMoveUnsupported: true,
      askInput: (request) =>
        Effect.sync(() => {
          asked.push(request);
          return {};
        }),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  for (const id of ["move", "confirmed"]) {
    expect(resultOf(f.requests, id), id).toMatchObject({
      status: "update_refused",
      reason: "site_move_unsupported",
    });
    expect(String(resultOf(f.requests, id)?.["instruction"]), id).toContain("new_mint");
  }
  expect(asked).toEqual([]);
  expect(updates.reviews).toHaveLength(1);
  expect(updates.reviews[0]?.update).toMatchObject({
    recommend: "new_mint",
    siteMoveUnsupported: true,
  });
  expect(outcome.blocked).toMatchObject({ reason: "new_mint_recommended", suggestedRequest });
  expect(updates.applied).toEqual([]);
});

// A host that moves some builds says why it can't make this move when the minter proposes it, so
// the caller is never asked to confirm a move the host would refuse, and the build goes on.
it("refuses a proposed site move the host says it can't make, before anyone is asked", async () => {
  const updates = updateHost(["allow"]);
  const asked: AgentInputRequest[] = [];
  const named: string[] = [];
  const why = "The browser never landed on that site.";
  const f = await fixture(
    (_request, index) =>
      [call("mint_update", { ...toSister, confirmedBy: [] }, "move")][index] ?? prose(),
    {
      ...updates.overrides,
      siteMoveRefusal: (origin) => {
        named.push(origin);
        return why;
      },
      askInput: (request) =>
        Effect.sync(() => {
          asked.push(request);
          return {};
        }),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "move")).toMatchObject({
    status: "update_refused",
    reason: "site_move_refused",
  });
  expect(String(resultOf(f.requests, "move")?.["instruction"])).toContain(why);
  expect(named).toEqual([sister]);
  expect(asked).toEqual([]);
  expect(updates.reviews).toEqual([]);
  expect(outcome.blocked).toBeUndefined();
});

// The owner said yes to sending a form over http, and the minter took that for a change of site,
// which the host refused, so the build ended asking for a new one the host would refuse too.
const httpBuild = async (
  form: string,
  overrides: Partial<MintDependencies>,
  options: {
    readonly confirmed?: boolean;
    readonly signIn?: true;
    readonly refuse?: true;
    readonly siteOrigin?: string;
  } = {},
) => {
  const updates = updateHost(
    ["allow", "allow"],
    options.refuse === undefined
      ? undefined
      : () =>
          Effect.succeed({
            outcome: "refused" as const,
            reason: "change_unsupported",
            notice: "This host can't move the build there.",
          }),
  );
  const toForm = {
    summary: "Send the form on its own address.",
    changes: [{ setting: "site", origin: form }],
    confirmedBy: ["unencrypted"],
    recommend: "update",
  };
  const suggestedRequest = "Build a tool that sends the form.";
  const prompt = `${form} is not encrypted, so others could read what is sent to it. Send your details there anyway?`;
  const turns = [
    ...(options.signIn === undefined
      ? []
      : [call("execute", { ...example, purpose: "authenticate", target: "liveBrowser" }, "in")]),
    call("request_input", { questions: [{ id: "unencrypted", type: "confirm", prompt }] }),
    call("mint_update", toForm, "move"),
    call("mint_update", { ...toForm, recommend: "new_mint", suggestedRequest }, "new_build"),
  ];
  const f = await fixture(
    (_request, index) => turns[index] ?? prose(),
    {
      ...updates.overrides,
      ...overrides,
      askInput: answering([{ unencrypted: { confirmed: options.confirmed ?? true } }]),
    },
    { siteOrigin: options.siteOrigin ?? site },
  );
  const outcome = await f.run();
  return { outcome, updates, answer: (id: string) => resultOf(f.requests, id) };
};
const httpForm = "http://forms.example.net:8080";
const cannotMove = { siteMoveUnsupported: true as const };

it("keeps a build on its site for an http address the owner said yes to, once the host can't move it", async () => {
  const kept = { status: "update_refused", reason: "http_site_named" };
  const known = await httpBuild(httpForm, cannotMove);
  expect(known.answer("move")).toMatchObject(kept);
  expect(known.answer("new_build")).toMatchObject(kept);
  expect(known.outcome.blocked).toBeUndefined();
  expect(known.updates.reviews).toEqual([]);
  // A host that says why it can't move this build there.
  const barred = await httpBuild(httpForm, { siteMoveRefusal: () => "It never landed there." });
  expect(barred.answer("move")).toMatchObject(kept);
  expect(barred.answer("new_build")).toMatchObject(kept);
  expect(barred.outcome.blocked).toBeUndefined();
  // A host that says so only by refusing the move itself.
  const refused = await httpBuild(httpForm, {}, { refuse: true });
  expect(refused.answer("move")).toMatchObject({ reason: "change_unsupported" });
  expect(refused.answer("new_build")).toMatchObject(kept);
  expect(refused.outcome.blocked).toBeUndefined();
});

it("leaves a move to an http address to a host that can make it, a no and a signed-in site's own", async () => {
  const moved = await httpBuild(httpForm, {});
  expect(moved.answer("move")).toMatchObject({ status: "updated" });
  const declined = await httpBuild(httpForm, cannotMove, { confirmed: false });
  expect(declined.answer("move")).toMatchObject({ reason: "site_move_unsupported" });
  // The site's own http address is worked on signed out only: a session's cookies could go there.
  const signingIn: MintDependencies["reviewAndExecute"] = (_input, beforeDispatch) =>
    (beforeDispatch?.(readAllow) ?? Effect.void).pipe(
      Effect.as({
        executionId: "signed_in",
        status: "completed" as const,
        effect: "verified" as const,
        authentication: { state: "authenticated" as const, effect: "verified" as const },
        observations: {},
      }),
    );
  const ownSite = { siteOrigin: "https://www.example.com" };
  const own = "http://www.example.com";
  const signedOut = await httpBuild(own, cannotMove, ownSite);
  expect(signedOut.answer("move")).toMatchObject({ reason: "http_site_named" });
  const signedIn = await httpBuild(
    own,
    { ...cannotMove, reviewAndExecute: signingIn },
    { ...ownSite, signIn: true },
  );
  expect(signedIn.answer("in")).toBeDefined();
  expect(signedIn.answer("move")).toMatchObject({ reason: "site_move_unsupported" });
});

// The host refused to switch a signed-in build to the login the owner chose, and Guardian, not
// told, sent back the new build the minter recommended next as the same task.
it("shows Guardian the host's refusal of an update when the minter recommends a new build", async () => {
  const notice = "This build already signs in with a login and cannot switch to another.";
  const updates = updateHost(["allow", "allow"], () =>
    Effect.succeed({ outcome: "refused" as const, reason: "change_unsupported", notice }),
  );
  const toLogin = {
    summary: "Sign in with the other login the owner chose.",
    changes: [{ setting: "login", change: "different_login" }],
    confirmedBy: ["login"],
    recommend: "update",
  };
  const suggestedRequest = "Create the catalog with the login that can create catalogs.";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "login", type: "text", prompt: "Which?" }] }),
        call("mint_update", toLogin, "update"),
        call("mint_update", { ...toLogin, recommend: "new_mint", suggestedRequest }, "new_build"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ login: "the other login" }, { start_over: { confirmed: true } }]),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "change_unsupported",
  });
  expect(updates.reviews[0]?.update).not.toHaveProperty("refusedUpdate");
  expect(updates.reviews[1]?.update).toMatchObject({
    recommend: "new_mint",
    refusedUpdate: { changes: toLogin.changes, reason: "change_unsupported" },
  });
  expect(outcome.blocked).toMatchObject({ reason: "new_mint_recommended", suggestedRequest });
});

// A host that can't switch a held login tells Guardian up front, so the minter's first new build for
// the owner's other login reaches review with that fact.
it("shows Guardian that the host can't switch the build's login", async () => {
  const updates = updateHost(["allow"]);
  const suggestedRequest = "Create the catalog with the login that can create catalogs.";
  const toLogin = {
    summary: "Start a new build with the other login the owner chose.",
    changes: [{ setting: "login", change: "different_login" }],
    confirmedBy: ["login"],
    recommend: "new_mint",
    suggestedRequest,
  };
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", { questions: [{ id: "login", type: "text", prompt: "Which?" }] }),
        call("mint_update", toLogin, "new_build"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      loginSwitchUnsupported: true,
      askInput: answering([
        { login: "a new build with the other login" },
        { start_over: { confirmed: true } },
      ]),
    },
    { siteOrigin: site },
  );
  const outcome = await f.run();
  expect(updates.reviews[0]?.update).toMatchObject({
    recommend: "new_mint",
    loginSwitchUnsupported: true,
  });
  expect(outcome.blocked).toMatchObject({ reason: "new_mint_recommended", suggestedRequest });
  expect(updates.applied).toEqual([]);
});

// The same login signing in another way, or the build going on signed out, trades no login, so
// Guardian doesn't read the host's refusal to switch logins as a reason for a new build.
it("shows Guardian that the host can't switch the login only for an update to another login", async () => {
  const updates = updateHost(["allow", "allow"]);
  const login = (change: "sign_in" | "signed_out", summary: string) => ({
    summary,
    changes: [{ setting: "login", change }],
    confirmedBy: ["how"],
    recommend: "update",
  });
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", {
          questions: [{ id: "how", type: "text", prompt: "How should this build sign in?" }],
        }),
        call("mint_update", login("sign_in", "Sign the same login in on its username tab."), "tab"),
        call("mint_update", login("signed_out", "Read the public view signed out."), "out"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      loginSwitchUnsupported: true,
      askInput: answering([{ how: "the username tab, or the public view" }]),
    },
    { siteOrigin: site },
  );
  await f.run();
  expect(updates.reviews.map((review) => review.update.changes)).toEqual([
    [{ setting: "login", change: "sign_in" }],
    [{ setting: "login", change: "signed_out" }],
  ]);
  for (const review of updates.reviews)
    expect(review.update).not.toHaveProperty("loginSwitchUnsupported");
});

it("asks for the caller's confirmation before a change that widens what the build may do", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("mint_update", { ...toSister, confirmedBy: [] }, "site"),
        call("mint_update", { ...toWrite, confirmedBy: [] }, "write"),
      ][index] ?? prose(),
    { ...updates.overrides, repeatableRead: true },
    { effect: "read", siteOrigin: site },
  );
  await f.run();
  for (const id of ["site", "write"])
    expect(resultOf(f.requests, id), id).toMatchObject({
      status: "clarification_required",
      source: "host",
      reason: "confirmation_required",
    });
  expect(updates.reviews).toEqual([]);
});

/** The site's own app, on another registrable domain, which the request names. */
const app = "https://app.notes-cloud.test";
const namesApp = `Sign in and list the notes on the account, read only. After sign-in the session may move to the site's app at ${app}; read the notes there if it does.`;
const toApp = {
  summary: `Build the tool on ${app}, where the sign-in landed.`,
  changes: [{ setting: "site", origin: app }],
  confirmedBy: ["move_site"],
  recommend: "update",
};
const moveQuestion = {
  questions: [
    {
      id: "move_site",
      type: "confirm",
      prompt: `The sign-in landed on ${app}, the site's app. Build the tool there instead of on ${site}?`,
    },
  ],
};
type QuestionFacts = Parameters<NonNullable<MintDependencies["reviewQuestion"]>>[1];

/**
 * Guardian's question review as its policy reads: a question asking leave to do what trusted
 * intent already names is reworded as already authorized, unless the host's own record says it
 * refused that very change until the caller confirms it. It keeps each question's facts, not a
 * blocked report's.
 */
const policyFaithfulQuestionReview = (reviewed: QuestionFacts[]) => ({
  reviewQuestion: (_request: AgentInputRequest, facts?: QuestionFacts) =>
    Effect.sync(() => {
      if (facts?.blockedOutcome !== true) reviewed.push(facts);
      return facts?.hostConfirmation?.changes.some(
        (change) => change.setting === "site" && change.origin === app,
      ) === true
        ? { outcome: "allow_business" as const, rationale: "The host needs this yes." }
        : {
            outcome: "reword" as const,
            label: "already_authorized" as const,
            rationale: "No question is needed: the request already names the app.",
          };
    }),
});

// A read build whose sign-in lands on the site's app at another address, which the request names:
// the host refuses the move until the caller confirms it, and the confirm question that follows
// must reach the caller. Fails when the question review never hears the host's demand, since it
// then rewords the question as already authorized and the move never applies.
it("tells the question review the host is waiting for the caller's yes to a site change, until it applies", async () => {
  const updates = updateHost(["allow"]);
  const reviewed: QuestionFacts[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("mint_update", { ...toApp, confirmedBy: [] }, "unconfirmed"),
        call("request_input", moveQuestion, "ask"),
        call("mint_update", toApp, "confirmed"),
        call("request_input", { questions: [{ id: "list", type: "text", prompt: "Which list?" }] }),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      ...policyFaithfulQuestionReview(reviewed),
      askInput: answering([{ move_site: { confirmed: true } }]),
    },
    { effect: "read", siteOrigin: site, intent: namesApp },
  );
  await f.run();
  expect(resultOf(f.requests, "unconfirmed")).toMatchObject({
    status: "clarification_required",
    source: "host",
    reason: "confirmation_required",
  });
  expect(reviewed[0]?.hostConfirmation).toEqual({ changes: [{ setting: "site", origin: app }] });
  expect(resultOf(f.requests, "ask")).not.toMatchObject({ status: "question_rejected" });
  expect(resultOf(f.requests, "confirmed")).toMatchObject({
    status: "updated",
    task: { revision: 1, siteOrigin: app },
  });
  expect(updates.applied[0]?.next).toMatchObject({ siteOrigin: app });
  // The confirmed move applied, so the host waits for nothing and a later question hears nothing.
  expect(reviewed).toHaveLength(2);
  expect(reviewed[1]).not.toHaveProperty("hostConfirmation");
});

// Control: with no refusal by the host on record, a question asking leave for a change the request
// already settles reaches the question review as before, and is reworded as before.
it("tells the question review nothing when the host refused no change", async () => {
  const updates = updateHost(["allow"]);
  const reviewed: QuestionFacts[] = [];
  const f = await fixture(
    (_request, index) => [call("request_input", moveQuestion, "ask")][index] ?? prose(),
    { ...updates.overrides, ...policyFaithfulQuestionReview(reviewed) },
    { effect: "read", siteOrigin: site, intent: namesApp },
  );
  await f.run();
  expect(reviewed).toHaveLength(1);
  expect(reviewed[0]).not.toHaveProperty("hostConfirmation");
  expect(resultOf(f.requests, "ask")).toMatchObject({
    status: "question_rejected",
    questionNeeded: false,
  });
});

// Fails when an applied update leaves the outcome reviewer unaware that the remaining work changed,
// or when a refused one tells it the work changed.
it("tells the outcome reviewer about an applied update, never a refused one", async () => {
  const updates = updateHost(["reword", "allow"]);
  const saved: OutcomeReviewSnapshot[] = [];
  const review: OutcomeReviewHost = {
    // A reviewer that takes its turns and never assesses, so the write stays unresolved.
    model: { turn: () => Effect.void },
    save: (snapshot) =>
      Effect.sync(() => {
        saved.push(snapshot);
      }),
    recordAssessment: () => Effect.void,
  };
  const dropCheck = {
    summary: "Save the note without checking its history first.",
    changes: [{ setting: "requirement", change: "drop", text: "Check the note's history first." }],
    confirmedBy: [],
    recommend: "update",
  };
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...example, purpose: "act", target: "liveBrowser" }, "save"),
        call("mint_update", dropCheck, "refused"),
        call("mint_update", dropCheck, "applied"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      outcomeReview: review,
      reviewAndExecute: (_input, beforeDispatch) =>
        (beforeDispatch?.({ reviewId: "review_save", action: "write" }) ?? Effect.void).pipe(
          Effect.as({
            executionId: "save_1",
            status: "completed" as const,
            effect: "possible" as const,
            resultRef: "save_result",
            observations: { page: "Saved." },
            review: {
              reviewId: "review_save",
              outcome: "allow" as const,
              rationale: "Scripted review.",
              action: "write" as const,
            },
          }),
        ),
    },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "refused")).toMatchObject({ status: "reword" });
  expect(resultOf(f.requests, "applied")).toMatchObject({ status: "updated" });
  const events = saved.at(-1)?.events ?? [];
  expect(events.filter((event) => event.kind === "task_updated")).toEqual([
    expect.objectContaining({ change: expect.stringContaining(dropCheck.summary) as unknown }),
  ]);
});

const readQuestion = {
  questions: [
    {
      id: "effect",
      type: "choice",
      prompt: "The request says save a note, but its example only reads the notes. Which do you mean?",
      options: [
        { id: "read", label: "Only read the notes" },
        { id: "write", label: "Save the note on the site" },
      ],
    },
  ],
};
const toRead = {
  summary: "Only read the notes; never save one.",
  changes: [{ setting: "effect", effect: "read" }],
  confirmedBy: ["effect"],
  recommend: "update",
};

it("lets a write build that sent nothing become a read once Guardian allows it, and runs its live example", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", readQuestion, "ask"),
        call("mint_update", toRead, "update"),
        call("execute", { ...example, target: "liveBrowser" }, "example"),
        call("finish_build", { ...publication, executionId: "execution_1" }, "finish"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ effect: "read" }]),
      reviewAndExecute: numberedExecutions(),
      lowersEffect: true,
    },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "updated",
    task: { revision: 1, effect: "read" },
  });
  // Guardian adjudicated the narrowing, with the build still a write as it reviewed it.
  expect(updates.reviews[0]?.update).toMatchObject({
    effect: "write",
    changes: [{ setting: "effect", effect: "read" }],
  });
  expect(updates.applied[0]?.next).toMatchObject({ revision: 1, effect: "read" });
  expect(resultOf(f.requests, "example")).toMatchObject({ status: "completed" });
  expect(f.counts().published).toBe(1);
});

it("keeps a write build a write once its write session started, and says why", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...example, purpose: "act", target: "liveBrowser" }, "act"),
        call("request_input", readQuestion, "ask"),
        call("mint_update", toRead, "update"),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ effect: "read" }]), lowersEffect: true },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "act")).toMatchObject({ status: "completed" });
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "write_sent",
  });
  expect(updates.reviews).toEqual([]);
});

it("refuses to lower a write build on a host that doesn't apply it", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [call("request_input", readQuestion, "ask"), call("mint_update", toRead, "update")][index] ??
      prose(),
    { ...updates.overrides, askInput: answering([{ effect: "read" }]) },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "effect_lowering_unsupported",
  });
  expect(updates.reviews).toEqual([]);
});

it("refuses an update that changes the effect both ways", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", saveQuestion, "ask"),
        call(
          "mint_update",
          {
            ...toWrite,
            changes: [
              { setting: "effect", effect: "write" },
              { setting: "effect", effect: "read" },
            ],
          },
          "update",
        ),
      ][index] ?? prose(),
    { ...updates.overrides, askInput: answering([{ save: "save" }]) },
    { effect: "read", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "effect_conflict",
  });
  expect(updates.reviews).toEqual([]);
  expect(updates.applied).toEqual([]);
});

it("keeps a write build a write once a step Guardian labelled a write may have reached the site", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...example, purpose: "explore", target: "liveBrowser" }, "explore"),
        call("request_input", readQuestion, "ask"),
        call("mint_update", toRead, "update"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ effect: "read" }]),
      lowersEffect: true,
      outcomeReview: {
        model: { turn: () => Effect.void },
        save: () => Effect.void,
        recordAssessment: () => Effect.void,
      },
      reviewAndExecute: (_input, beforeDispatch) =>
        (beforeDispatch?.({ reviewId: "review_cart", action: "write" }) ?? Effect.void).pipe(
          Effect.as({
            executionId: "explore_1",
            status: "completed" as const,
            effect: "possible" as const,
            resultRef: "explore_result",
            observations: { page: "Menu" },
            review: {
              reviewId: "review_cart",
              outcome: "allow" as const,
              rationale: "Scripted review.",
              action: "write" as const,
            },
          }),
        ),
    },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "write_sent",
  });
  expect(updates.reviews).toEqual([]);
});

it("lets a lowered build run its example again on a host that binds repeatable reads", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", readQuestion, "ask"),
        call("mint_update", toRead, "update"),
        call("execute", { ...example, target: "liveBrowser" }, "first"),
        call("execute", { ...example, target: "liveBrowser" }, "again"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ effect: "read" }]),
      reviewAndExecute: numberedExecutions(),
      lowersEffect: true,
      repeatableRead: true,
    },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({ status: "updated", repeatableRead: true });
  expect(resultOf(f.requests, "again")).toMatchObject({ status: "completed" });
});

it("keeps a write build a write once a host reports its write claimed", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [call("request_input", readQuestion, "ask"), call("mint_update", toRead, "update")][index] ??
      prose(),
    {
      ...updates.overrides,
      askInput: answering([{ effect: "read" }]),
      lowersEffect: true,
      exampleClaimed: true,
    },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({
    status: "update_refused",
    reason: "write_sent",
  });
  expect(updates.reviews).toEqual([]);
});

it("publishes a lowered build only from an example that ran as a read", async () => {
  const updates = updateHost(["allow"]);
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", example, "offline"),
        call("request_input", readQuestion, "ask"),
        call("mint_update", toRead, "update"),
        call("finish_build", { ...publication, executionId: "execution_1" }, "stale"),
        call("execute", { ...example, target: "liveBrowser" }, "fresh"),
      ][index] ?? prose(),
    {
      ...updates.overrides,
      askInput: answering([{ effect: "read" }]),
      reviewAndExecute: numberedExecutions(),
      lowersEffect: true,
    },
    { effect: "write", siteOrigin: site },
  );
  await f.run();
  expect(resultOf(f.requests, "update")).toMatchObject({ status: "updated" });
  expect(resultOf(f.requests, "stale")).toMatchObject({
    status: "not_published",
    reason: "example_before_effect_change",
  });
  expect(String(resultOf(f.requests, "stale")?.["instruction"])).toContain("fresh live example");
  expect(resultOf(f.requests, "fresh")).toMatchObject({ status: "completed" });
});
