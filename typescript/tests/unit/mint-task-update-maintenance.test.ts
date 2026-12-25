import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";
import {
  MintFailure,
  type MintDependencies,
  type TaskUpdateApplication,
  type TaskUpdateCandidate,
} from "../../src/mint/contracts.js";
import { makeMintHarnessFixture, portableJobSession } from "../support/mint-fixtures.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanup.splice(0)) await clean();
});
const site = "https://notes.example.test";
const repair = {
  mode: "maintenance",
  intent: "Read the saved notes with each note's color",
  businessInput: { day: "2026-11-01" },
  observations: [],
  siteOrigin: site,
};
const fixture = makeMintHarnessFixture(cleanup, repair, portableJobSession);

const colorQuestion = {
  questions: [
    {
      id: "color",
      type: "choice" as const,
      prompt: "The notes page no longer shows a note's color. May the tool stop returning it?",
      options: [
        { id: "drop", label: "Yes, return notes without a color" },
        { id: "keep", label: "No, keep the color" },
      ],
    },
  ],
};
/** Loosening one output field of the registered contract, as a repair proposes it. */
const dropColor = {
  summary: "Return each note without its color, which the notes page no longer shows.",
  changes: [
    {
      setting: "output",
      field: "notes[].color",
      change: "remove",
      text: "The notes page no longer shows a color for any note.",
      reason: "Every note on the notes page, its detail view included, shows no color any more.",
    },
  ],
  confirmedBy: ["color"],
  recommend: "update",
};

/** A Guardian that allows every update, and a host that applies it, recording both. */
const updateHost = () => {
  const reviews: TaskUpdateCandidate[] = [];
  const applied: TaskUpdateApplication[] = [];
  const dependencies: Partial<MintDependencies> = {
    reviewTaskUpdate: (candidate) =>
      Effect.sync(() => {
        reviews.push(candidate);
        return { outcome: "allow" as const, rationale: "Confirmed.", reviewId: "review" };
      }),
    applyTaskUpdate: (application) =>
      Effect.sync(() => {
        applied.push(application);
        return { outcome: "applied" as const };
      }),
    askInput: () => Effect.succeed({ color: { type: "choice", value: "drop" } }),
  };
  return { reviews, applied, dependencies };
};

/** Runs a repair that asks the owner, then proposes `update`, and returns the update's result. */
const propose = async (
  update: object,
  dependencies: Partial<MintDependencies>,
  request: object = repair,
  question: object = colorQuestion,
) => {
  const results: Record<string, unknown>[] = [];
  const f = await fixture(
    (turn) =>
      Effect.gen(function* () {
        yield* turn.actions.requestInput(question);
        results.push(JSON.parse(yield* turn.actions.updateTask!(update)));
      }),
    dependencies,
  );
  await f.run(request);
  return results[0];
};

it("applies an output change to a repaired tool's contract once its owner confirms it", async () => {
  const host = updateHost();
  const result = await propose(dropColor, {
    ...host.dependencies,
    taskUpdateConfirmer: () => Effect.succeed("owner"),
  });
  expect(result).toMatchObject({ status: "updated", task: { revision: 1 } });
  // Guardian reviewed it knowing the owner answered, then the host applied the same change.
  expect(host.reviews[0]?.update).toMatchObject({
    changes: [{ setting: "output", field: "notes[].color", change: "remove" }],
    maintenance: { confirmer: "owner" },
  });
  expect(host.applied[0]?.update.changes).toEqual(dropColor.changes);
});

it.each([
  { case: "nobody who owns the tool", confirmer: () => Effect.succeed("none" as const) },
  {
    case: "a confirmer that fails",
    confirmer: () => Effect.fail(new MintFailure({ code: "Unavailable" })),
  },
  { case: "a host without a confirmer", confirmer: undefined },
])("keeps the registered contract with $case, before any review", async ({ confirmer }) => {
  const host = updateHost();
  const result = await propose(dropColor, {
    ...host.dependencies,
    ...(confirmer === undefined ? {} : { taskUpdateConfirmer: confirmer }),
  });
  expect(result).toMatchObject({ status: "update_refused", reason: "owner_unavailable" });
  expect(host.reviews).toEqual([]);
  expect(host.applied).toEqual([]);
});

// A host whose answering person may settle what the task requires, while its callers keep every
// output the registered contract declares, names `owner_requirements`. Fails while the harness
// reads that value as nobody, which refuses the requirement change too.
const colorRequirement = {
  setting: "requirement",
  change: "add",
  text: "Read only the notes saved on the requested day.",
};
it.each([
  {
    case: "a requirement change its answer confirms",
    update: { ...dropColor, changes: [colorRequirement] },
    result: { status: "updated", task: { revision: 1 } },
    reviewed: true,
  },
  {
    case: "a requirement change that cites no answer",
    update: { ...dropColor, changes: [colorRequirement], confirmedBy: [] },
    result: { status: "clarification_required", reason: "confirmation_required" },
    reviewed: false,
  },
  {
    case: "an output it loosens",
    update: dropColor,
    result: { status: "update_refused", reason: "owner_unavailable" },
    reviewed: false,
  },
  {
    case: "a requirement change beside an output it loosens",
    update: { ...dropColor, changes: [colorRequirement, dropColor.changes[0]] },
    result: { status: "update_refused", reason: "owner_unavailable" },
    reviewed: false,
  },
])(
  "settles $case under owner_requirements as the owner path does, but no loosened output",
  async ({ update, result, reviewed }) => {
    const host = updateHost();
    const answer = await propose(update, {
      ...host.dependencies,
      taskUpdateConfirmer: () => Effect.succeed("owner_requirements"),
    });
    expect(answer).toMatchObject(result);
    // Guardian reviews what reaches it as the owner path's, which is all that may.
    expect(host.reviews.map(({ update }) => update.maintenance)).toEqual(
      reviewed ? [{ confirmer: "owner" }] : [],
    );
    // The refusal names only the output it can't confirm, not the requirement it can.
    if (answer?.["reason"] === "owner_unavailable")
      expect(String(answer["instruction"])).not.toContain("requirement");
  },
);

it("asks for the owner's confirmation before reviewing a contract change that cites none", async () => {
  const host = updateHost();
  const result = await propose(
    { ...dropColor, confirmedBy: [] },
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("owner") },
  );
  expect(result).toMatchObject({
    status: "clarification_required",
    source: "host",
    reason: "confirmation_required",
  });
  expect(host.reviews).toEqual([]);
});

// Fails when the host asks for an answer the owner's own request already gives: the owner
// asked for the change, so a question confirming it is redundant and nothing could apply it.
it("sends an output change the owner requested to Guardian without asking them again", async () => {
  const host = updateHost();
  const colorFormats = {
    summary: "Return each note's color as a name or as a hex code, as the owner asked.",
    changes: [
      {
        setting: "output",
        field: "notes[].color",
        change: "widen",
        text: "A note's color may be a name or a hex code.",
      },
    ],
    confirmedBy: [],
    recommend: "update",
  };
  const result = await propose(
    colorFormats,
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("owner_request") },
    {
      ...repair,
      intent: "Change the notes tool as its owner asks: return each color as a name or a hex code.",
    },
  );
  expect(result).toMatchObject({ status: "updated", task: { revision: 1 } });
  // Guardian judges the request as the confirmation, knowing the owner asked for the change.
  expect(host.reviews[0]?.update).toMatchObject({
    changes: [{ field: "notes[].color", change: "widen" }],
    confirmation: [],
    maintenance: { confirmer: "owner_request" },
  });
  expect(host.applied[0]?.update.changes).toEqual(colorFormats.changes);
});

it.each([
  { setting: "input", change: { setting: "input", values: { day: "2026-11-02" } } },
  { setting: "effect", change: { setting: "effect", effect: "write" } },
  { setting: "site", change: { setting: "site", origin: "https://notes.example.org" } },
  { setting: "login", change: { setting: "login", change: "sign_in" } },
])("refuses changing the $setting in maintenance before any review", async ({ change }) => {
  const host = updateHost();
  const result = await propose(
    { ...dropColor, changes: [dropColor.changes[0], change] },
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("owner") },
  );
  expect(result).toMatchObject({ status: "update_refused", reason: "maintenance_setting" });
  expect(host.reviews).toEqual([]);
});

// The owner's own requested change runs on the example they sent. When the site finds that value
// unclear, the owner may pick another in an answer, and the change goes on with it. Fails while
// maintenance refuses every input change as `maintenance_setting`, so the owner's pick changes
// nothing and the change can only end blocked.
const changeRequest = {
  ...repair,
  intent: "Change the notes tool as its owner asks: also return each note's title.",
};
const dayQuestion = {
  questions: [
    {
      id: "day",
      type: "choice" as const,
      prompt: "The notes page lists no notes for 2026-11-01. Which day should the example read?",
      options: [
        { id: "next", label: "2026-11-02" },
        { id: "none", label: "None of these" },
      ],
    },
  ],
};
const pickedDay = {
  summary: "Read the example's notes for 2026-11-02, the day the owner picked.",
  changes: [{ setting: "input", values: { day: "2026-11-02" } }],
  confirmedBy: ["day"],
  recommend: "update",
};
const answersNextDay = () => Effect.succeed({ day: { type: "choice" as const, value: "next" } });

it("applies an example input change the owner confirmed in their own requested change", async () => {
  const host = updateHost();
  const result = await propose(
    pickedDay,
    {
      ...host.dependencies,
      askInput: answersNextDay,
      taskUpdateConfirmer: () => Effect.succeed("owner_request"),
    },
    changeRequest,
    dayQuestion,
  );
  expect(result).toMatchObject({ status: "updated", task: { revision: 1 } });
  // Guardian judged the owner's answer as its confirmation, then the host bound the picked day.
  expect(host.reviews[0]?.update).toMatchObject({
    changes: [{ setting: "input", values: { day: "2026-11-02" } }],
    confirmation: [{ id: "day" }],
    maintenance: { confirmer: "owner_request" },
  });
  expect(host.applied[0]?.next.businessInput).toEqual({ day: "2026-11-02" });
});

it("asks the owner before reviewing an example input change their requested change cites no answer for", async () => {
  const host = updateHost();
  const result = await propose(
    { ...pickedDay, confirmedBy: [] },
    {
      ...host.dependencies,
      askInput: answersNextDay,
      taskUpdateConfirmer: () => Effect.succeed("owner_request"),
    },
    changeRequest,
    dayQuestion,
  );
  expect(result).toMatchObject({
    status: "clarification_required",
    source: "host",
    reason: "confirmation_required",
  });
  expect(host.reviews).toEqual([]);
  expect(host.applied).toEqual([]);
});

// A change only the owner's answer confirms reaches the agent's next question review as the host's
// own record, so the review can tell that question from one the request or a test value settles.
// Fails while the gate records only a site, login or effect change, so the review reworded the
// owner's question as already authorized and the change never applied.
it.each([
  {
    case: "an example input change in their requested change",
    confirmer: "owner_request" as const,
    request: changeRequest,
    question: dayQuestion,
    update: pickedDay,
    held: { changes: [{ setting: "input", fields: ["day"] }] },
  },
  {
    case: "a change to the tool's contract",
    confirmer: "owner" as const,
    request: repair,
    question: colorQuestion,
    update: dropColor,
    held: { changes: [{ setting: "contract" }] },
  },
])(
  "tells the question review the owner must confirm $case, until it applies",
  async ({ confirmer, request, question, update, held }) => {
    const host = updateHost();
    const reviewed: unknown[] = [];
    const later = { questions: [{ id: "later", type: "text" as const, prompt: "Anything else?" }] };
    const f = await fixture(
      (turn) =>
        Effect.gen(function* () {
          yield* turn.actions.updateTask!({ ...update, confirmedBy: [] });
          yield* turn.actions.requestInput(question);
          yield* turn.actions.updateTask!(update);
          yield* turn.actions.requestInput(later);
        }),
      {
        ...host.dependencies,
        askInput: () =>
          Effect.succeed({
            day: { type: "choice" as const, value: "next" },
            color: { type: "choice" as const, value: "drop" },
            later: { type: "text" as const, value: "No" },
          }),
        taskUpdateConfirmer: () => Effect.succeed(confirmer),
        reviewQuestion: (_request, facts) =>
          Effect.sync(() => {
            reviewed.push(facts?.hostConfirmation);
            return { outcome: "allow_business" as const, rationale: "The owner decides." };
          }),
      },
    );
    await f.run(request);
    expect(reviewed).toEqual([held, undefined]);
    expect(host.applied).toHaveLength(1);
  },
);

// A repair of a failed run, a change nobody who owns the tool asked for, and a host whose answering
// person only settles requirements all keep the run's input.
it.each(["owner", "owner_requirements", "none"] as const)(
  "keeps refusing an example input change under %s, though an answer confirms it",
  async (confirmer) => {
    const host = updateHost();
    const result = await propose(
      pickedDay,
      {
        ...host.dependencies,
        askInput: answersNextDay,
        taskUpdateConfirmer: () => Effect.succeed(confirmer),
      },
      changeRequest,
      dayQuestion,
    );
    expect(result).toMatchObject({ status: "update_refused", reason: "maintenance_setting" });
    expect(host.reviews).toEqual([]);
  },
);

// The owner's own change keeps its task: only the example input may change beside its contract.
it.each([
  { setting: "effect", change: { setting: "effect", effect: "write" } },
  { setting: "site", change: { setting: "site", origin: "https://notes.example.org" } },
  { setting: "login", change: { setting: "login", change: "sign_in" } },
])(
  "still refuses changing the $setting beside the example in the owner's requested change",
  async ({ change }) => {
    const host = updateHost();
    const result = await propose(
      { ...pickedDay, changes: [...pickedDay.changes, change] },
      {
        ...host.dependencies,
        askInput: answersNextDay,
        taskUpdateConfirmer: () => Effect.succeed("owner_request"),
      },
      changeRequest,
      dayQuestion,
    );
    expect(result).toMatchObject({ status: "update_refused", reason: "maintenance_setting" });
    expect(host.reviews).toEqual([]);
  },
);

// A blocked report's review reads the host's refusals in the decision ledger, the task updates the
// host refused or held before any review included. Fails while those reach only the minter, so the
// review reads no refused update and may call a true report false.
it("gives a blocked report's review the task updates the host refused before review", async () => {
  const host = updateHost();
  const ledgers: unknown[] = [];
  const f = await fixture(
    (turn) =>
      Effect.gen(function* () {
        yield* turn.actions.requestInput(dayQuestion);
        yield* turn.actions.updateTask!({
          ...dropColor,
          changes: [colorRequirement],
          confirmedBy: ["unasked"],
        });
        yield* turn.actions.updateTask!(pickedDay);
        yield* turn.actions.reportBlocked!({
          reason: "site_lacks_capability",
          explanation: "The notes page lists no notes for the example's day.",
        });
      }),
    {
      ...host.dependencies,
      askInput: answersNextDay,
      taskUpdateConfirmer: () => Effect.succeed("owner"),
      reviewQuestion: (_request, options) =>
        Effect.sync(() => {
          if (options?.blockedOutcome === true) ledgers.push(options.decisionLedger);
          return { outcome: "allow_business" as const, rationale: "Consistent." };
        }),
    },
  );
  await f.run();
  expect(ledgers).toEqual([
    expect.objectContaining({
      hostRefusals: [
        {
          tool: "mint_update",
          code: "confirmation_unanswered",
          reason: JSON.stringify({ status: "clarification_required", unanswered: 1 }),
          atUtc: expect.any(String),
        },
        {
          tool: "mint_update",
          code: "maintenance_setting",
          reason: JSON.stringify({ status: "update_refused", settings: ["input"] }),
          atUtc: expect.any(String),
        },
      ],
    }),
  ]);
});

it("refuses a recommended new build in maintenance before any review", async () => {
  const host = updateHost();
  const result = await propose(
    {
      ...dropColor,
      recommend: "new_mint",
      suggestedRequest: "Read the saved notes without their colors.",
    },
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("owner") },
  );
  expect(result).toMatchObject({ status: "update_refused", reason: "maintenance_setting" });
  expect(host.reviews).toEqual([]);
});

it("refuses an output change outside maintenance, where the build sets its own schema", async () => {
  const host = updateHost();
  const result = await propose(
    dropColor,
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("owner") },
    { ...repair, mode: "mint" },
  );
  expect(result).toMatchObject({ status: "update_refused", reason: "output_outside_maintenance" });
  expect(host.reviews).toEqual([]);
});

// A repair may add an output field or tighten one without anyone's confirmation: callers keep
// everything they already receive. Guardian still reviews the change before the host applies it.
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
  metadata: { name: "notes", description: "Read the saved notes with each note's color" },
  coverage: "One example ran.",
};

/** Runs a repair that proposes `update` without asking anyone, then publishes its example. */
const repairAndPublish = async (update: object, dependencies: Partial<MintDependencies>) => {
  const results: Record<string, unknown>[] = [];
  let asked = 0;
  const f = await fixture(
    (turn) =>
      Effect.gen(function* () {
        yield* turn.actions.execute(example);
        results.push(JSON.parse(yield* turn.actions.updateTask!(update)));
        yield* turn.actions.finish(publication);
      }),
    {
      ...dependencies,
      askInput: () =>
        Effect.sync(() => {
          asked++;
          return {};
        }),
    },
  );
  const outcome = await f.run();
  return { result: results[0], outcome, asked };
};

it.each([
  {
    case: "adds an optional field",
    change: {
      setting: "output",
      field: "notes[].label",
      change: "add",
      text: "Each note's label as the notes page shows it, or null when the note has none.",
    },
  },
  {
    case: "tightens a nullable field to required",
    change: {
      setting: "output",
      field: "notes[].color",
      change: "tighten",
      text: "Each note's color is always returned; the notes page shows one on every note.",
    },
  },
])("publishes a repair that $case with no confirmation", async ({ change }) => {
  const host = updateHost();
  const { result, outcome, asked } = await repairAndPublish(
    { summary: change.text, changes: [change], confirmedBy: [], recommend: "update" },
    // Nobody can confirm: an addition or a tightening needs no one.
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("none") },
  );
  expect(result).toMatchObject({ status: "updated", task: { revision: 1 } });
  expect(asked).toBe(0);
  expect(host.reviews[0]?.update).toMatchObject({
    changes: [change],
    maintenance: { confirmer: "none" },
  });
  expect(host.applied[0]?.update.changes).toEqual([change]);
  expect(outcome).toMatchObject({ build: "published", publicationRef: "published-revision" });
});

// A widened output under `owner_requirements` is refused, yet the repair still publishes: a root
// branch that only refuses, such as the site declining the account, rides in the source's own
// output schema, which the harness never holds to the registered contract, so the host's own
// publication check judges it, not this gate.
it("refuses a widened output under owner_requirements and still publishes the repair", async () => {
  const host = updateHost();
  const { result, outcome, asked } = await repairAndPublish(
    {
      summary: "Return the site's refusal when it declines this account.",
      changes: [
        {
          setting: "output",
          field: "status",
          change: "widen",
          text: "The tool may return the site's refusal in place of the notes.",
        },
      ],
      confirmedBy: [],
      recommend: "update",
    },
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("owner_requirements") },
  );
  expect(result).toMatchObject({ status: "update_refused", reason: "owner_unavailable" });
  expect(asked).toBe(0);
  expect(host.reviews).toEqual([]);
  expect(host.applied).toEqual([]);
  expect(outcome).toMatchObject({ build: "published", publicationRef: "published-revision" });
});

it("refuses removing an output field without a reason, before any review", async () => {
  const host = updateHost();
  const { reason: _, ...unexplained } = dropColor.changes[0]!;
  const result = await propose({ ...dropColor, changes: [unexplained] }, {
    ...host.dependencies,
    taskUpdateConfirmer: () => Effect.succeed("owner"),
  });
  expect(result).toMatchObject({ status: "update_refused", reason: "output_removal_reason" });
  expect(host.reviews).toEqual([]);
  expect(host.applied).toEqual([]);
});

it("sends a removal with its reason to Guardian, which may refuse it", async () => {
  const reason = dropColor.changes[0]!.reason;
  const reviews: TaskUpdateCandidate[] = [];
  const applied: TaskUpdateApplication[] = [];
  const result = await propose(dropColor, {
    reviewTaskUpdate: (candidate) =>
      Effect.sync(() => {
        reviews.push(candidate);
        return {
          outcome: "reword" as const,
          rationale: "The captures still show a color on each note.",
          reviewId: "review",
        };
      }),
    applyTaskUpdate: (application) =>
      Effect.sync(() => {
        applied.push(application);
        return { outcome: "applied" as const };
      }),
    askInput: () => Effect.succeed({ color: { type: "choice", value: "drop" } }),
    taskUpdateConfirmer: () => Effect.succeed("owner"),
  });
  expect(reviews[0]?.update).toMatchObject({
    changes: [{ setting: "output", field: "notes[].color", change: "remove", reason }],
    maintenance: { confirmer: "owner" },
  });
  expect(result).toMatchObject({ status: "reword" });
  expect(applied).toEqual([]);
});

it("tells Guardian who can confirm an addition, though it needs no confirmation", async () => {
  const host = updateHost();
  const { result } = await repairAndPublish(
    {
      summary: "Add each note's label.",
      changes: [
        {
          setting: "output",
          field: "notes[].label",
          change: "add",
          text: "Each note's label as the notes page shows it.",
        },
      ],
      confirmedBy: [],
      recommend: "update",
    },
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("owner_request") },
  );
  expect(result).toMatchObject({ status: "updated" });
  expect(host.reviews[0]?.update).toMatchObject({ maintenance: { confirmer: "owner_request" } });
});

it.each(["Owner", "", undefined, null, 7])(
  "refuses a contract change as owner_unavailable when the confirmer returns %j",
  async (value) => {
    const host = updateHost();
    const result = await propose(dropColor, {
      ...host.dependencies,
      taskUpdateConfirmer: () => Effect.succeed(value as never),
    });
    expect(result).toMatchObject({ status: "update_refused", reason: "owner_unavailable" });
    expect(host.reviews).toEqual([]);
    expect(host.applied).toEqual([]);
  },
);

it("asks the host who can confirm once per update", async () => {
  const host = updateHost();
  let asked = 0;
  const result = await propose(dropColor, {
    ...host.dependencies,
    taskUpdateConfirmer: () =>
      Effect.sync(() => {
        asked += 1;
        return asked === 1 ? ("owner" as const) : ("none" as const);
      }),
  });
  expect(result).toMatchObject({ status: "updated" });
  expect(asked).toBe(1);
  expect(host.reviews[0]?.update).toMatchObject({ maintenance: { confirmer: "owner" } });
});

// A change nobody can confirm may still leave out a part of its request it can't meet, and the
// field it added for that part goes with it: the registered contract never had the field. Fails
// while the host refuses removing that field as `owner_unavailable`, which leaves the build an
// added field it must keep returning, or ending blocked.
it("lets a repair nobody can confirm remove the output field it added, and nothing registered", async () => {
  const host = updateHost();
  const label = {
    setting: "output",
    field: "notes[].label",
    change: "add",
    text: "Each note's label as the notes page shows it, or null when the note has none.",
  };
  const results: Record<string, unknown>[] = [];
  const f = await fixture(
    (turn) =>
      Effect.gen(function* () {
        for (const update of [
          { summary: label.text, changes: [label], confirmedBy: [], recommend: "update" },
          {
            summary: "Leave out the label this build added; the rest of the request is published.",
            changes: [
              {
                setting: "output",
                field: "notes[].label",
                change: "remove",
                text: "Notes come back without the label this build added.",
                reason: "Added only for the part of the request this build leaves out.",
              },
            ],
            confirmedBy: [],
            recommend: "update",
          },
          { ...dropColor, confirmedBy: [] },
        ])
          results.push(JSON.parse(yield* turn.actions.updateTask!(update)));
      }),
    { ...host.dependencies, taskUpdateConfirmer: () => Effect.succeed("none") },
  );
  await f.run();
  expect(results).toMatchObject([
    { status: "updated", task: { revision: 1 } },
    { status: "updated", task: { revision: 2 } },
    { status: "update_refused", reason: "owner_unavailable" },
  ]);
  // Guardian reviewed the removal knowing nobody can confirm, and the host applied it.
  expect(host.reviews[1]?.update).toMatchObject({
    changes: [{ field: "notes[].label", change: "remove" }],
    maintenance: { confirmer: "none" },
  });
  expect(host.applied).toHaveLength(2);
  // The refusal of a registered field points at leaving that part of the request out.
  expect(String(results[2]?.["instruction"])).toContain("publish the rest");
});

// A repair of its caller's own run keeps that run's input, so an example that can't reach the part
// it needs is no ending there: the tool answers the input as the site shows it. The owner's own
// requested change, which may take another example, ends on it.
it.each([
  { confirmer: "owner" as const, status: "blocked_refused" },
  { confirmer: "owner_request" as const, status: "blocked" },
])(
  "takes example_unreachable in maintenance only off a repair that keeps its input: $confirmer",
  async ({ confirmer, status }) => {
    const results: unknown[] = [];
    const f = await fixture(
      (turn) =>
        Effect.gen(function* () {
          const explanation = "The page shows no such control for this example.";
          const reply = yield* turn.actions.reportBlocked!({
            reason: "example_unreachable",
            explanation,
          });
          results.push(JSON.parse(reply));
        }),
      { taskUpdateConfirmer: () => Effect.succeed(confirmer) },
    );
    await f.run(repair);
    expect(results[0]).toMatchObject({ status });
  },
);
