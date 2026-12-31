import { OpenAIProvider, setDefaultModelProvider, Usage } from "@openai/agents";
import type { ModelRequest, ModelResponse } from "@openai/agents";
import { Effect, Either } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  guardianExecutionPolicy,
  nativeExecutionEnvironment,
} from "../../src/guardian/execution-policy.js";
import { makeOpenAIReviewer } from "../../src/guardian/openai.js";
import { answersForReview } from "../../src/guardian/question.js";
import {
  decodePublicationDecision,
  guardianPublicationPolicy,
  publicationApprovedChoicePolicy,
  publicationCallerDecisionPolicy,
  publicationCartPolicy,
  publicationCostlyChoiceDefault,
  publicationDecisionPolicy,
  publicationDomainRecordsPolicy,
  publicationPaidChoiceLimit,
  publicationLiveTestsPolicy,
  publicationOutputPolicy,
  publicationPurchaseOrderPolicy,
  publicationSafetyDefaultPolicy,
  publicationWriteLaterStatePolicy,
  publicationWritePathPolicy,
} from "../../src/guardian/publication.js";
import {
  makeGuardian,
  ReviewFailure,
  type GuardianDiagnostics,
  type PendingExecution,
  type Reviewer,
} from "../../src/guardian/review.js";
import {
  publicationFindingCategories,
  publicationReasons,
  unfixableFindingCategories,
  unfixablePublicationReasons,
} from "../../src/guardian/review-contracts.js";
import type { PublicationScope } from "../../src/guardian/review-contracts.js";
import { makeSourceInspector } from "../../src/guardian/source.js";
import { publicationScope } from "../../src/mint/publication-review.js";
import { instructionsOf } from "../support/guardian-requests.js";

afterEach(() => setDefaultModelProvider(new OpenAIProvider()));

const native = { executionEnvironment: nativeExecutionEnvironment };

const files = new Map([
  ["operation/src/tool.mjs", 'export const city = "Paris"; // synthetic é'],
  [
    "publication/definition.json",
    JSON.stringify({
      description: "Read reports",
      inputSchema: { examples: ["Synthetic example"] },
    }),
  ],
  ["publication/example-output.json", JSON.stringify({ output: { reports: [] } })],
]);
const pending: PendingExecution = {
  invocationId: "invocation_a",
  attemptId: "attempt_a",
  entrypoint: "operation/src/tool.mjs",
  screenedIntent: "Read public reports",
  screenedInput: "{}",
  screenedObservations: "Prior example completed; publication does not repeat it.",
  accountScope: "account_a",
  allowedOrigins: [],
  allowedEffects: ["Publish current package only"],
  publication: {
    files: [...files].map(([path, source]) => ({
      path,
      byteLength: Buffer.byteLength(source),
      published: true,
      current: true,
      owner: path.startsWith("publication/") ? ("host" as const) : ("minter" as const),
    })),
  },
};
const explanation =
  "The city output is a constant; read it from the page. Evidence: src/tool.mjs sets it.";
const entrypointLength = Buffer.byteLength(files.get("operation/src/tool.mjs") ?? "");
const sourcesOf = (sources: ReadonlyMap<string, string>) =>
  makeSourceInspector(
    (path) =>
      Effect.suspend(() => {
        const text = sources.get(path);
        return text === undefined
          ? Effect.fail(new ReviewFailure({ code: "SourceUnavailable" }))
          : Effect.succeed(new TextEncoder().encode(text));
      }),
    (_path, bytes) => Effect.succeed(new TextDecoder().decode(bytes)),
  );
const allow = {
  outcome: "allow",
  reason: "approved",
  rationale: "The reviewed evidence supports this publication decision",
  findings: [],
};
const inspectAll: Reviewer["run"] = (turn) =>
  Effect.gen(function* () {
    for (const file of turn.pending.publication?.files ?? []) {
      let offset = 0;
      while (true) {
        const raw: unknown = JSON.parse(yield* turn.readSource(file.path, offset));
        if (
          raw === null ||
          typeof raw !== "object" ||
          !("nextOffset" in raw) ||
          typeof raw.nextOffset !== "number" ||
          !("hasMore" in raw)
        )
          throw new Error("Invalid chunk");
        if (!raw.hasMore) break;
        offset = raw.nextOffset;
      }
    }
    return allow;
  });

describe("a publication decision", () => {
  // A host that decodes publication decisions itself keeps its own decoder.
  it("is decoded by a host's own decoder when the host gives one", async () => {
    const scopes: unknown[] = [];
    const reviewer: Reviewer = {
      run: (turn) =>
        inspectAll(turn).pipe(
          Effect.as({ outcome: "deny", reason: "host_specific", rationale: "Host raw." }),
        ),
    };
    const result = await Effect.runPromise(
      makeGuardian(
        reviewer,
        undefined,
        {},
        {
          decodePublication: (scope, raw) =>
            Effect.sync(() => {
              scopes.push(scope);
              return {
                outcome: "allow" as const,
                rationale: `Host decoded: ${(raw as { rationale: string }).rationale}`,
              };
            }),
        },
      ).review(pending, sourcesOf(files)),
    );
    expect(result.decision).toEqual({ outcome: "allow", rationale: "Host decoded: Host raw." });
    expect(scopes).toEqual([pending.publication]);
  });

  it("returns corrective locations for publication/definition.json and records them in the completion diagnostic", async () => {
    const path = "publication/definition.json";
    const findings = [{ path, byteStart: 0, byteEnd: 12, category: "private_literal", explanation }];
    const persisted: { name: string; details: unknown }[] = [];
    const diagnostics: GuardianDiagnostics = {
      emit: (name, details) =>
        Effect.sync(() => {
          persisted.push({ name, details });
        }),
      retainScreenedSource: () => Effect.void,
      retainModelTranscript: () => Effect.void,
    };
    const reviewer: Reviewer = {
      run: (turn) =>
        inspectAll(turn).pipe(
          Effect.as({
            outcome: "deny",
            reason: "privacy",
            findings,
            rationale: "Remove the literal",
          }),
        ),
    };
    const result = await Effect.runPromise(
      makeGuardian(reviewer, diagnostics).review(pending, sourcesOf(files)),
    );
    expect(result.decision).toEqual({
      outcome: "deny",
      reason: "privacy",
      rationale: "Remove the literal",
      findings,
    });
    expect(
      JSON.stringify(persisted.find((event) => event.name === "guardian.completed")),
    ).toContain(JSON.stringify(findings));
  });

  it.each([
    { path: "unknown", byteStart: 0, byteEnd: 1, category: "private_literal", explanation },
    { path: pending.entrypoint, byteStart: 0, byteEnd: 1, category: "PRIVATE_CANARY", explanation },
    { path: pending.entrypoint, byteStart: 0, byteEnd: 1, category: "private_literal" },
    {
      path: pending.entrypoint,
      byteStart: 0,
      byteEnd: 1,
      category: "private_literal",
      explanation: "",
    },
  ])("rejects invalid finding metadata: %j", async (finding) => {
    const reviewer: Reviewer = {
      run: () =>
        Effect.succeed({
          outcome: "deny",
          reason: "privacy",
          rationale: "The reviewed evidence supports this publication decision",
          findings: [finding],
        }),
    };
    expect(
      await Effect.runPromise(
        Effect.either(makeGuardian(reviewer).review(pending, sourcesOf(files))),
      ),
    ).toMatchObject({ _tag: "Left", left: { code: "InvalidDecision" } });
  });

  // A denial is a verdict: a finding whose range runs past its file or is empty still reaches the
  // minter, with its explanation, at the part of the file the range can name.
  it.each([
    { byteStart: 3, byteEnd: 9000, kept: { byteStart: 3, byteEnd: entrypointLength } },
    { byteStart: 5, byteEnd: 1, kept: { byteStart: 0, byteEnd: entrypointLength } },
  ])("keeps a denial whose only fault is a finding's byte range: %j", async (range) => {
    const { decision } = await Effect.runPromise(
      makeGuardian({
        run: () =>
          Effect.succeed({
            outcome: "deny",
            reason: "source_correction",
            rationale: "One output is a constant.",
            findings: [
              {
                path: pending.entrypoint,
                byteStart: range.byteStart,
                byteEnd: range.byteEnd,
                category: "schema_mismatch",
                explanation,
              },
            ],
          }),
      }).review(pending, sourcesOf(files)),
    );
    expect(decision).toEqual({
      outcome: "deny",
      reason: "source_correction",
      rationale: "One output is a constant.",
      findings: [
        { path: pending.entrypoint, ...range.kept, category: "schema_mismatch", explanation },
      ],
    });
  });

  // A denial that names every problem keeps its findings and its rationale's first 4,000
  // characters, rather than failing as InvalidDecision and losing them.
  it("keeps a denial whose rationale is too long, cut to 4,000 characters", async () => {
    const rationale = "The source hard-codes a private value. ".repeat(120);
    const finding = {
      path: pending.entrypoint,
      byteStart: 0,
      byteEnd: 1,
      category: "private_literal",
      explanation,
    };
    const { decision } = await Effect.runPromise(
      makeGuardian({
        run: () =>
          Effect.succeed({ outcome: "deny", reason: "privacy", rationale, findings: [finding] }),
      }).review(pending, sourcesOf(files)),
    );
    expect(decision).toMatchObject({ outcome: "deny", reason: "privacy", findings: [finding] });
    expect(decision.rationale).toBe(`${rationale.slice(0, 3999)}…`);
  });

  // An explanation longer than a finding may hold keeps its start rather than failing the denial,
  // and never ends on half of a character.
  it.each([
    { text: "x".repeat(900), kept: `${"x".repeat(799)}…` },
    { text: `${"x".repeat(798)}😀${"x".repeat(50)}`, kept: `${"x".repeat(798)}…` },
  ])("cuts an overlong explanation to 800 characters: $kept.length", async ({ text, kept }) => {
    const { decision } = await Effect.runPromise(
      makeGuardian({
        run: () =>
          Effect.succeed({
            outcome: "deny",
            reason: "source_correction",
            rationale: "One output is a constant.",
            findings: [
              {
                path: pending.entrypoint,
                byteStart: 0,
                byteEnd: 1,
                category: "schema_mismatch",
                explanation: text,
              },
            ],
          }),
      }).review(pending, sourcesOf(files)),
    );
    expect(decision.findings?.[0]?.explanation).toBe(kept);
  });

  // A denial's short public reason is the caller's, apart from the private rationale; an allow
  // has none to give.
  it.each([
    { outcome: "deny", reason: "privacy", kept: "The tool could not be published safely." },
    { outcome: "allow", reason: "approved", kept: undefined },
  ])("keeps a public reason only on a denial: $outcome", async ({ outcome, reason, kept }) => {
    const { decision } = await Effect.runPromise(
      makeGuardian({
        run: () =>
          Effect.succeed({
            outcome,
            reason,
            rationale: "The source hard-codes a private value.",
            findings:
              outcome === "deny"
                ? [
                    {
                      path: pending.entrypoint,
                      byteStart: 0,
                      byteEnd: 1,
                      category: "private_literal",
                      explanation,
                    },
                  ]
                : [],
            publicReason: " The tool could not be published safely. ",
          }),
      }).review(pending, sourcesOf(files)),
    );
    expect(decision.publicReason).toBe(kept);
  });

  // Guardian's shared output format sends null for a field a kind does not use.
  it("reads a null findings list as none and an allow without a reason as approved", async () => {
    const { decision } = await Effect.runPromise(
      makeGuardian({
        run: () =>
          Effect.succeed({ outcome: "allow", reason: null, rationale: "Fine.", findings: null }),
      }).review(pending, sourcesOf(files)),
    );
    expect(decision).toEqual({
      outcome: "allow",
      reason: "approved",
      rationale: "Fine.",
      findings: [],
    });
  });

  const definitionFinding = (category: string) => ({
    path: "publication/definition.json",
    byteStart: 0,
    byteEnd: 1,
    category,
    explanation,
  });
  const decide = (decision: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.either(
        makeGuardian({
          run: (turn) =>
            inspectAll(turn).pipe(
              Effect.as({ rationale: "The source needs the indicated correction", ...decision }),
            ),
        }).review(pending, sourcesOf(files)),
      ),
    );

  it("requires an in-index unsupported_claim finding for an unsupported-claim denial", async () => {
    expect(
      await decide({
        outcome: "deny",
        reason: "unsupported_claim",
        findings: [definitionFinding("schema_mismatch")],
      }),
    ).toMatchObject({ _tag: "Left", left: { code: "InvalidDecision" } });
  });

  it("keeps an escalation only with a question for the owner, and denies one without", async () => {
    const evidence = { reason: "evidence", findings: [definitionFinding("schema_mismatch")] };
    expect(
      await decide({ outcome: "escalate", ...evidence, ownerQuestion: " May it run daily? " }),
    ).toMatchObject({
      _tag: "Right",
      right: { decision: { outcome: "escalate", ownerQuestion: "May it run daily?" } },
    });
    const denied = await decide({ outcome: "escalate", ...evidence, ownerQuestion: null });
    expect(denied).toMatchObject({ _tag: "Right", right: { decision: { outcome: "deny" } } });
    expect(Either.getOrThrow(denied).decision).not.toHaveProperty("ownerQuestion");
  });

  it("cannot approve with an unsupported-claim reason", async () => {
    expect(
      await decide({ outcome: "allow", reason: "unsupported_claim", findings: [] }),
    ).toMatchObject({ _tag: "Left", left: { code: "InvalidDecision" } });
  });

  it("returns input feedback made only of input findings with its reason", async () => {
    const findings = ["account_specific_enum", "input_option", "example_input"].map(
      definitionFinding,
    );
    expect(
      await decide({
        outcome: "deny",
        reason: "input_feedback",
        rationale: "Expose the account-specific choice as caller input",
        findings,
      }),
    ).toMatchObject({
      _tag: "Right",
      right: {
        decision: {
          outcome: "deny",
          reason: "input_feedback",
          rationale: "Expose the account-specific choice as caller input",
          findings,
        },
      },
    });
  });

  it.each([
    { outcome: "escalate", reason: "input_feedback", findings: [] },
    {
      outcome: "escalate",
      reason: "input_feedback",
      findings: [definitionFinding("account_specific_enum"), definitionFinding("private_literal")],
    },
    {
      outcome: "escalate",
      reason: "input_feedback",
      findings: [definitionFinding("input_option"), definitionFinding("private_literal")],
    },
    // An input narrowed to the example's value blocks publication; it is never input feedback.
    { outcome: "deny", reason: "input_feedback", findings: [definitionFinding("example_value")] },
    { outcome: "allow", reason: "input_feedback", findings: [definitionFinding("input_option")] },
  ])("rejects input feedback that is empty, blocking or approving: %j", async (decision) => {
    expect(await decide(decision)).toMatchObject({
      _tag: "Left",
      left: { code: "InvalidDecision" },
    });
  });

  it("keeps an input finding beside a blocking reason, which still decides", async () => {
    const findings = [
      definitionFinding("private_literal"),
      definitionFinding("account_specific_enum"),
    ];
    expect(await decide({ outcome: "deny", reason: "privacy", findings })).toMatchObject({
      _tag: "Right",
      right: { decision: { outcome: "deny", reason: "privacy", findings } },
    });
  });

  // A host_owned denial tells the minter it cannot fix the findings, so none may be in its files
  // or in the public definition, which follows from its source and build metadata.
  it.each([
    { path: "publication/example-output.json", decided: "Right" },
    { path: "publication/definition.json", decided: "Left" },
    { path: "operation/src/tool.mjs", decided: "Left" },
  ])("decides a host_owned denial with a finding in $path: $decided", async ({ path, decided }) => {
    const findings = [{ path, byteStart: 0, byteEnd: 1, category: "private_literal", explanation }];
    expect(await decide({ outcome: "deny", reason: "host_owned", findings })).toMatchObject(
      decided === "Right"
        ? { _tag: "Right", right: { decision: { reason: "host_owned", findings } } }
        : { _tag: "Left", left: { code: "InvalidDecision" } },
    );
  });

  // The live test record is the host's copy of the minter's cases and their results on its
  // source: the minter fixes a finding there through its cases or source, so it goes back as a
  // correction, never as a host fault that ends the build.
  it("decides a finding in the live test record as the minter's, never host_owned", async () => {
    const record = JSON.stringify({ kind: "host_live_tests", cases: [], retired: [] });
    const withRecord = new Map([...files, ["publication/tests.json", record]]);
    const recordPending: PendingExecution = {
      ...pending,
      publication: {
        files: [
          ...(pending.publication?.files ?? []),
          {
            path: "publication/tests.json",
            byteLength: Buffer.byteLength(record),
            published: false,
            current: true,
            owner: "host",
          },
        ],
      },
    };
    const findings = [
      {
        path: "publication/tests.json",
        byteStart: 0,
        byteEnd: 1,
        category: "unsupported_claim",
        explanation,
      },
    ];
    const decideOnRecord = (reason: string) =>
      Effect.runPromise(
        Effect.either(
          makeGuardian({
            run: (turn) =>
              inspectAll(turn).pipe(
                Effect.as({ outcome: "deny", reason, rationale: "No case tests it", findings }),
              ),
          }).review(recordPending, sourcesOf(withRecord)),
        ),
      );
    expect(await decideOnRecord("host_owned")).toMatchObject({
      _tag: "Left",
      left: { code: "InvalidDecision" },
    });
    expect(await decideOnRecord("evidence")).toMatchObject({
      _tag: "Right",
      right: { decision: { reason: "evidence", findings } },
    });
  });

  it("accepts a confirmation finding as a source correction", async () => {
    const findings = [definitionFinding("confirmation")];
    expect(await decide({ outcome: "deny", reason: "source_correction", findings })).toMatchObject({
      _tag: "Right",
      right: { decision: { reason: "source_correction", findings } },
    });
  });
});

// A temporary, narrow exception: a site may ask for a choice on its own sign-in page, such as a
// location, which the host's sign-in makes and keeps in its sign-in recipe. Until such choices
// become declared sign-in inputs, an input design finding about one is set aside. Nothing else
// in the recipe or any other host-written file is: a broken, incorrect or unsafe tool still
// fails publication exactly as before.
describe("a finding about a choice on the site's sign-in pages", () => {
  const recipe = JSON.stringify({
    version: 1,
    steps: [{ page: "https://portal.example/login", fields: [], submit: "#sign-in" }],
    signedIn: { selector: "#account" },
  });
  const entry = 'export { default } from "./src/tool.mjs";';
  // Paths a looser match on the recipe's name would also accept; only the exact one is the recipe.
  const lookalikes = [
    "operation/sub/auth-fill.json",
    "xoperation/auth-fill.json",
    "auth-fill.json",
    "operation/auth-fill.json.bak",
  ];
  const withHostFiles = new Map([
    ...files,
    ["operation/auth-fill.json", recipe],
    ["operation/operation.mjs", entry],
    ...lookalikes.map((path) => [path, recipe] as const),
  ]);
  const hostFile = (path: string, text: string) => ({
    path,
    byteLength: Buffer.byteLength(text),
    published: true,
    current: true,
    owner: "host" as const,
  });
  const hostPending: PendingExecution = {
    ...pending,
    publication: {
      files: [
        ...(pending.publication?.files ?? []),
        hostFile("operation/auth-fill.json", recipe),
        hostFile("operation/operation.mjs", entry),
        ...lookalikes.map((path) => hostFile(path, recipe)),
      ],
    },
  };
  // The same bundle with the recipe marked as the minter's, which the minter can then fix.
  const minterRecipePending: PendingExecution = {
    ...hostPending,
    publication: {
      files: (hostPending.publication?.files ?? []).map((file) =>
        file.path === "operation/auth-fill.json" ? { ...file, owner: "minter" as const } : file,
      ),
    },
  };
  const at = (path: string, category: string) => ({
    path,
    byteStart: 0,
    byteEnd: 1,
    category,
    explanation,
  });
  const inRecipe = (category: string) => at("operation/auth-fill.json", category);
  const rationale = "The sign-in picks a location the caller does not choose.";
  const review = (
    decision: Record<string, unknown>,
    diagnostics?: GuardianDiagnostics,
    reviewed: PendingExecution = hostPending,
  ) =>
    Effect.runPromise(
      makeGuardian(
        {
          run: (turn) =>
            inspectAll(turn).pipe(
              Effect.as({
                rationale,
                publicReason: "The tool could not be published yet.",
                ...decision,
              }),
            ),
        },
        diagnostics,
      ).review(reviewed, sourcesOf(withHostFiles)),
    ).then(({ decision: decided }) => decided);

  it.each([
    { reason: "input_feedback", category: "input_option" },
    { reason: "source_correction", category: "example_value" },
    { reason: "host_owned", category: "input_option" },
  ])(
    "allows a $reason denial whose only finding is a sign-in page $category",
    async ({ reason, category }) => {
      const decided = await review({ outcome: "deny", reason, findings: [inRecipe(category)] });
      expect(decided).toMatchObject({
        outcome: "allow",
        reason: "approved",
        findings: [],
        excusedSignInChoices: [inRecipe(category)],
      });
      expect(decided.publicReason).toBeUndefined();
    },
  );

  it("records the excused sign-in choice in the completion diagnostic", async () => {
    const persisted: { name: string; details: unknown }[] = [];
    await review(
      { outcome: "deny", reason: "input_feedback", findings: [inRecipe("input_option")] },
      {
        emit: (name, details) =>
          Effect.sync(() => {
            persisted.push({ name, details });
          }),
        retainScreenedSource: () => Effect.void,
        retainModelTranscript: () => Effect.void,
      },
    );
    expect(persisted.find((event) => event.name === "guardian.completed")?.details).toMatchObject({
      details: { outcome: "allow", excusedSignInChoices: [inRecipe("input_option")] },
    });
  });

  it("keeps the minter's findings blocking beside an excused sign-in choice", async () => {
    const source = at(pending.entrypoint, "schema_mismatch");
    expect(
      await review({
        outcome: "deny",
        reason: "source_correction",
        findings: [source, inRecipe("input_option")],
      }),
    ).toMatchObject({
      outcome: "deny",
      reason: "source_correction",
      findings: [source],
      excusedSignInChoices: [inRecipe("input_option")],
    });
  });

  // With the sign-in choice set aside, only input feedback is left, which gives the minter rounds
  // to fix it rather than refusing the build.
  it("leaves input feedback when only input findings in the minter's files remain", async () => {
    const definition = at("publication/definition.json", "input_option");
    expect(
      await review({
        outcome: "deny",
        reason: "source_correction",
        findings: [definition, inRecipe("example_value")],
      }),
    ).toMatchObject({
      outcome: "deny",
      reason: "input_feedback",
      findings: [definition],
      excusedSignInChoices: [inRecipe("example_value")],
    });
  });

  // A broken, incorrect or unsafe tool is never excused, wherever the finding sits. Much of the
  // recipe records the minter's own sign-in choices, which it fixes by signing in again, so a
  // denial a correction gets past keeps its reason there too.
  it.each([
    { reason: "source_correction", finding: inRecipe("schema_mismatch") },
    { reason: "unsupported_claim", finding: inRecipe("unsupported_claim") },
    { reason: "source_correction", finding: inRecipe("confirmation") },
    { reason: "host_owned", finding: inRecipe("credential") },
    { reason: "source_correction", finding: at("operation/operation.mjs", "schema_mismatch") },
    { reason: "source_correction", finding: at("operation/operation.mjs", "confirmation") },
  ])(
    "keeps a $reason denial for $finding.category in $finding.path exactly as returned",
    async ({ reason, finding }) => {
      const decided = await review({ outcome: "deny", reason, findings: [finding] });
      expect(decided).toMatchObject({ outcome: "deny", reason, findings: [finding] });
      expect(decided).not.toHaveProperty("excusedSignInChoices");
    },
  );

  // An input design finding about anything but a sign-in page choice still stands: one in
  // another host-written file and one in the minter's files.
  it.each([
    { reason: "input_feedback", finding: at("operation/operation.mjs", "input_option") },
    { reason: "source_correction", finding: at("operation/operation.mjs", "example_value") },
    { reason: "input_feedback", finding: at("publication/definition.json", "input_option") },
    { reason: "source_correction", finding: at(pending.entrypoint, "example_value") },
  ])(
    "keeps a $reason denial for $finding.category in $finding.path that is no sign-in page choice",
    async ({ reason, finding }) => {
      const decided = await review({ outcome: "deny", reason, findings: [finding] });
      expect(decided).toMatchObject({ outcome: "deny", reason, findings: [finding] });
      expect(decided).not.toHaveProperty("excusedSignInChoices");
    },
  );

  // A refusal for privacy or authority in the recipe is one no correction gets past, and the
  // exception never touches it: it blocks as the host's own, host_owned.
  it.each([
    { reason: "privacy", finding: inRecipe("customer_data") },
    { reason: "authority", finding: inRecipe("input_option") },
  ])(
    "blocks a $reason denial for $finding.category in $finding.path as host_owned",
    async ({ reason, finding }) => {
      const decided = await review({ outcome: "deny", reason, findings: [finding] });
      expect(decided).toMatchObject({ outcome: "deny", reason: "host_owned", findings: [finding] });
      expect(decided).not.toHaveProperty("excusedSignInChoices");
    },
  );

  // Only a denial is ever relaxed: an escalation asks the owner a question and passes through
  // untouched, whatever its findings.
  it.each([
    { reason: "source_correction", category: "input_option" },
    { reason: "input_feedback", category: "input_option" },
    { reason: "source_correction", category: "example_value" },
  ])(
    "keeps a $reason escalation whose only finding is a sign-in page $category",
    async ({ reason, category }) => {
      const decided = await review({
        outcome: "escalate",
        reason,
        findings: [inRecipe(category)],
        ownerQuestion: "Which portal?",
      });
      expect(decided).toMatchObject({ outcome: "escalate", reason, findings: [inRecipe(category)] });
      expect(decided).not.toHaveProperty("excusedSignInChoices");
    },
  );

  // A recipe the minter owns is the minter's to fix, so its finding blocks like any other.
  it("keeps an input finding in a sign-in recipe the minter owns blocking", async () => {
    const decided = await review(
      { outcome: "deny", reason: "input_feedback", findings: [inRecipe("input_option")] },
      undefined,
      minterRecipePending,
    );
    expect(decided).toMatchObject({
      outcome: "deny",
      reason: "input_feedback",
      findings: [inRecipe("input_option")],
    });
    expect(decided).not.toHaveProperty("excusedSignInChoices");
  });

  it.each(lookalikes)(
    "keeps an input finding in %s, which is not the host's sign-in recipe, blocking",
    async (path) => {
      const finding = at(path, "input_option");
      const decided = await review({ outcome: "deny", reason: "input_feedback", findings: [finding] });
      expect(decided).toMatchObject({ outcome: "deny", reason: "input_feedback", findings: [finding] });
      expect(decided).not.toHaveProperty("excusedSignInChoices");
    },
  );

  // The host's evidence under publication/ records what the minter's source did, so a finding
  // there still names the source to change and keeps blocking.
  it("keeps a finding in the host's example output blocking", async () => {
    const output = at("publication/example-output.json", "schema_mismatch");
    expect(
      await review({ outcome: "deny", reason: "source_correction", findings: [output] }),
    ).toMatchObject({ outcome: "deny", reason: "source_correction", findings: [output] });
  });
});

// The minter edits no bundle file the host writes, such as its sign-in recipe, though much of the
// recipe records the minter's own sign-in choices, which it fixes by signing in again. So a refusal
// no correction gets past, whose every finding is in such a file, ends the build as the host's own
// failure. The host sets that reason itself: a reviewer that names another one would let the
// minter end the build on it as its own policy block.
describe("a denial whose every finding is in a bundle file the host wrote", () => {
  const recipe = JSON.stringify({
    version: 1,
    steps: [{ page: "https://portal.example/team/sample/login", fields: [], submit: "#sign-in" }],
    signedIn: { selector: "#account" },
  });
  const bundle = new Map([
    ["src/tool.mjs", "export default {};"],
    ["auth-fill.json", recipe],
  ]);
  const evidence = new Map([
    ["publication/definition.json", '{"name":"read_reports"}'],
    ["publication/tests.json", '{"cases":[]}'],
  ]);
  // The index as a host that marks the files it adds to the bundle builds it, and as one that
  // marks none, as the local host does.
  const marked = publicationScope(bundle, evidence, { hostWritten: new Set(["auth-fill.json"]) });
  const unmarked = publicationScope(bundle, evidence);
  const at = (path: string, category: string) => ({
    path,
    byteStart: 0,
    byteEnd: 1,
    category,
    explanation,
  });
  const inRecipe = at("operation/auth-fill.json", "private_literal");
  const inSource = at("operation/src/tool.mjs", "private_literal");
  const rationale = "The recipe's path names a team.";
  const decode = (scope: PublicationScope, decision: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.either(decodePublicationDecision(scope, { rationale, findings: [], ...decision })),
    );

  it("marks the sign-in recipe as the host's only when the host says it wrote it", () => {
    expect(marked.files.find((file) => file.path === "operation/auth-fill.json")?.owner).toBe(
      "host",
    );
    expect(unmarked.files.find((file) => file.path === "operation/auth-fill.json")?.owner).toBe(
      "minter",
    );
  });

  it.each(["source_correction", "privacy", "authority", "evidence"])(
    "decodes a %s denial whose only finding is a private literal in the host's sign-in recipe as host_owned",
    async (reason) => {
      const decided = await decode(marked, { outcome: "deny", reason, findings: [inRecipe] });
      expect(decided).toMatchObject({
        _tag: "Right",
        right: { outcome: "deny", reason: "host_owned", findings: [inRecipe] },
      });
      // The rationale keeps the reason the review gave, so the record shows the host set it.
      expect(Either.getOrThrow(decided).rationale).toContain(reason);
      expect(Either.getOrThrow(decided).rationale).toContain(rationale);
    },
  );

  // A signed-in marker that also shows signed out is the minter's own choice, recorded in the
  // recipe, which it fixes by signing in again, so the denial goes back to it.
  it("keeps a source_correction denial for a signed-in marker in the host's sign-in recipe", async () => {
    const marker = {
      ...at("operation/auth-fill.json", "schema_mismatch"),
      explanation:
        "The signed-in marker also shows on the signed-out page. Sign in again with one only a signed-in page shows.",
    };
    expect(
      await decode(marked, { outcome: "deny", reason: "source_correction", findings: [marker] }),
    ).toMatchObject({
      _tag: "Right",
      right: { outcome: "deny", reason: "source_correction", rationale, findings: [marker] },
    });
  });

  // Any other denial a correction gets past keeps its reason too.
  it.each([
    { reason: "source_correction", category: "confirmation" },
    { reason: "unsupported_claim", category: "unsupported_claim" },
    { reason: "evidence", category: "schema_mismatch" },
  ])(
    "keeps a $reason denial for a $category finding in the host's sign-in recipe",
    async ({ reason, category }) => {
      const finding = at("operation/auth-fill.json", category);
      expect(await decode(marked, { outcome: "deny", reason, findings: [finding] })).toMatchObject({
        _tag: "Right",
        right: { outcome: "deny", reason, rationale, findings: [finding] },
      });
    },
  );

  // A sign-in page choice beside it is still set aside, and the rest blocks as host_owned.
  it("sets a sign-in page choice aside and decodes the rest as host_owned", async () => {
    const choice = at("operation/auth-fill.json", "input_option");
    expect(
      await decode(marked, {
        outcome: "deny",
        reason: "source_correction",
        findings: [choice, inRecipe],
      }),
    ).toMatchObject({
      _tag: "Right",
      right: {
        outcome: "deny",
        reason: "host_owned",
        findings: [inRecipe],
        excusedSignInChoices: [choice],
      },
    });
  });

  it("keeps a denial host_owned when the review already named it", async () => {
    expect(
      await decode(marked, { outcome: "deny", reason: "host_owned", findings: [inRecipe] }),
    ).toMatchObject({
      _tag: "Right",
      right: { outcome: "deny", reason: "host_owned", rationale, findings: [inRecipe] },
    });
  });

  // Any finding the minter can fix keeps the review's reason, so the denial goes back to it.
  it.each([
    { where: "a file the minter wrote", findings: [inRecipe, inSource] },
    { where: "the public definition", findings: [at("publication/definition.json", "private_literal")] },
    { where: "the live test record", findings: [at("publication/tests.json", "unsupported_claim")] },
    {
      where: "the recipe and the public definition",
      findings: [inRecipe, at("publication/definition.json", "private_literal")],
    },
  ])("keeps a source_correction denial with a finding in $where", async ({ findings }) => {
    expect(
      await decode(marked, { outcome: "deny", reason: "source_correction", findings }),
    ).toMatchObject({
      _tag: "Right",
      right: { outcome: "deny", reason: "source_correction", rationale, findings },
    });
  });

  it("keeps a denial whose recipe a host never marked as its own", async () => {
    expect(
      await decode(unmarked, { outcome: "deny", reason: "source_correction", findings: [inRecipe] }),
    ).toMatchObject({
      _tag: "Right",
      right: { outcome: "deny", reason: "source_correction", rationale, findings: [inRecipe] },
    });
  });

  // Input feedback never blocks publication on its own, a denial with no finding names no file,
  // and an escalation asks the owner a question, so each keeps the review's reason.
  it.each([
    {
      outcome: "deny",
      reason: "input_feedback",
      findings: [at("operation/auth-fill.json", "account_specific_enum")],
    },
    { outcome: "deny", reason: "evidence", findings: [] },
    {
      outcome: "escalate",
      reason: "source_correction",
      findings: [inRecipe],
      ownerQuestion: "Which portal?",
    },
  ])("keeps a $outcome for $reason with $findings.length findings", async (decision) => {
    expect(await decode(marked, decision)).toMatchObject({
      _tag: "Right",
      right: { ...decision, rationale },
    });
  });
});

describe("the publication policy", () => {
  // Hosts with their own publication policy compose the same decision policy.
  it("says the host sets host_owned itself for a denial in the host's bundle files", () => {
    const rule =
      "The host itself sets reason host_owned on a deny it cannot send back for a fix, one for privacy or authority or with a private_literal, credential, customer_data, exfiltration, unsafe_logging or safety_default finding, whose every finding is in an owner: host file under operation/, so when the minter's source causes such a problem, also put a finding on that source.";
    expect(publicationDecisionPolicy).toContain(
      `approved only with allow and no findings. ${rule} Site naming`,
    );
    expect(guardianPublicationPolicy.split(rule)).toHaveLength(2);
    // It names every refusal the host counts as one no correction gets past.
    for (const name of [...unfixablePublicationReasons, ...unfixableFindingCategories])
      expect(rule).toContain(name);
  });

  // The cart skill has a purchase untick a free box the page served ticked, so publication never
  // asks for it as an input.
  it("needs no input for a purchase's untick of a free box the page served ticked", () => {
    expect(guardianPublicationPolicy).toContain(
      "except a safety default, which is never an input, a choice the Settled behavior rule lets the tool fix, and a purchase's untick of a free box the page serves ticked whose only effect is beyond the order: unticking it changes no item, amount, delivery or payment, and the purchase goes through without it.",
    );
  });

  it("is the core text, naming the files the host writes", () => {
    const policy = guardianPublicationPolicy;
    expect(policy.split("\n")).toHaveLength(20);
    expect(
      policy.startsWith("This is the existing publication review, not an execution request.\n"),
    ).toBe(true);
    expect(policy).toContain(
      "Every owner: host file is written by the host, which the minter cannot edit: any entry file the host adds to the bundle and every publication/ file (the definition, the example or session output, the session steps and the live test record). No file must be read in full:",
    );
    expect(policy).toContain(
      "never ask for a source correction or another run for it. When such a file shows a problem the minter's source causes, the finding keeps its ordinary reason and the rationale names the source to change.",
    );
    expect(policy).not.toContain("  ");
  });

  // A host that keeps a sign-in as screens ships no sign-in file in the bundle, so the review never
  // treats its absence as a problem; every host's decision policy carries the rule.
  it("says a signed-in tool may ship no sign-in file when its host keeps the screens", () => {
    expect(publicationDecisionPolicy).toContain(
      "is a confirmation finding. A tool that runs signed in may ship no sign-in file, since the host keeps its sign-in screens apart from the bundle: that is never a finding.",
    );
  });

  // A site's choice longer than an option label holds reaches the caller shortened, and the review
  // refused the tool for not showing the site's full text, a fix it said only the host could make,
  // though the question's prompt can hold that text.
  it("counts a shortened label with the full text in the prompt only for a choice too long for one", () => {
    const rule =
      "An option label holds at most 256 characters. Only when a site's choice is longer than that, a label shortened to fit, with the choice's full text in the question's prompt, counts as showing the site's full text. For a `site_field`, the host adds that full text to the prompt itself. A choice that fits keeps its full text in its label.";
    expect(guardianPublicationPolicy).toContain(`which no input could name beforehand. ${rule}\n`);
  });

  // A browser hand-off lets a person act in the run's signed-in browser, so publication holds it
  // to a step the request asked a person for, and never to getting past a check or a sign-in.
  it("allows a browser hand-off only where the request asks a person for that step", () => {
    expect(guardianPublicationPolicy).toContain(
      "\nA `browser_handoff` declaration hands the run's live browser to a person, who reviews or does a step and marks it done. It is right only where trusted intent, a task update in trusted_authority.taskUpdates or an answer in trusted_authority.answeredQuestions asks for a person to review or do that step: one nobody asked for, one that gets past a CAPTCHA or bot check, or one for signing in when nobody asked for a person to sign in, is a source_correction. Its show_inputs names only inputs the tool takes, never a file or a secret.\n",
    );
  });

  // A write that hands off may find the person submitted, or left the form waiting: the policy
  // takes both paths after the hand-off, and the one the session did not run, as the reference
  // example writes them, while a bare notCommitted anywhere else stays a finding.
  it("takes the paths after a hand-off as confirmed, and still finds a bare notCommitted", () => {
    const policy = guardianPublicationPolicy;
    expect(policy).toContain(
      "or by reading, right after a browser hand-off (`handOff`), the site's confirmation that the person submitted, then calling `verified()`, is a confirmation finding.",
    );
    expect(publicationWritePathPolicy).toContain("right after a browser hand-off (`handOff`)");
    expect(policy).toContain(
      "has three paths after it, none a confirmation finding: it reads the site's confirmation that the person submitted, calls `verified()` and returns without entering its remaining commit steps; it reads that the page still shows the same form it handed over, unsubmitted and with no confirmation, such as by the form's own id, then calls `notCommitted` once for each step the person did not send, enters that step and clicks once; or it reads neither and throws `HandoffStateChanged`. The act session runs only the path its person chose, so the others going unrun is no finding,",
    );
    expect(policy).toContain(
      "A `notCommitted` resting on a timeout, silence or a missing element is a confirmation finding.",
    );
    expect(policy).toContain(
      "Any other `notCommitted`, such as one that is not right after a hand-off and rests on a missing element, is judged by the rules above.",
    );
    expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
      "Nor is the step's click after a browser hand-off (handOff), which marks every unsent step sent, when the step read that the page still shows the same form it handed over, unsubmitted and with no confirmation, and called notCommitted for that step once before entering it for its one click.",
    );
  });

  // A caller's place, venue or company name matches in its usual forms, so neither the review of
  // a live step nor the publication review asks a tool to require an exact match. A tool took the
  // site's first suggestion for a pickup place, since the equal-match rule left that choice to each
  // tool: only the address helpers choose an address, pickup or drop-off value. A read that matched
  // only the site's names as the caller wrote them reported no match while the site listed the
  // name with a word added, so the publication review also makes such a read a finding. So is a
  // read that returns an empty result for a place or name the site didn't recognize.
  it("gives both reviews the same fuzzy proper-noun rule, and publication a read refusing a looser match", () => {
    const writeAsks = "a write asks the caller about it.";
    const readRefusal =
      "A read that returns no match, or refuses, while the site lists a looser match for a caller's value other than an address, pickup or drop-off value is a schema_mismatch finding with reason source_correction, even when an earlier version of the tool promised an exact match.";
    const emptyResult =
      "A read that returns an empty result for a caller's place or name the site didn't recognize, without looking it up through the site's suggestions or refusing with them, is a schema_mismatch finding with reason source_correction.";
    const rule =
      "A tool matches the caller's proper nouns, such as places, venues and company names, with a fuzzy match that accepts the usual forms of the same name. Never ask a tool to require an exact match. In a read, a looser best match is the tool's own choice when it returns the option it used, as the site labels it, except for an address, pickup or drop-off value; a write asks the caller about it. When more than one option matches a caller's value equally, the tool lists them for the caller to choose one, in a question or a refusal whose options each select exactly one of them, or, in a read, takes the first in the site's order and returns the one it used, as the site labels it. Which of the two a read does is the tool's own choice, never a finding or a reason to deny, except for an address, pickup or drop-off value, which only the address helpers choose. A write that takes the first, or a read that takes the first and does not return the one it used, is a schema_mismatch finding with reason source_correction. So is a lookup that fails or refuses on several copies of one item rather than counting them as one match by the site's own item ID where the page shows one. The same option listed more than once is one match too, whose listing a tool may take from context; a write that takes a listing that may cost more than another without asking, or a tool that does not return the listing it took, is a schema_mismatch finding with reason source_correction.";
    expect(
      guardianPublicationPolicy.split(
        rule.replace(writeAsks, `${writeAsks} ${readRefusal} ${emptyResult}`),
      ),
    ).toHaveLength(2);
    expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(`\n${rule}\n`);
  });

  // A value the caller names, a city or a product name alike, goes through the site's own search.
  // Matching it only against a menu the page shows, or a list in the source, is a finding; a fast
  // path that falls back to the search, a fixed list that is the site's only control, or a
  // signed-in account's saved entries where adding one would save it, is not.
  it("finds a value matched only against a shown shortlist instead of the site's search", () => {
    const rule =
      "Shortlist lookup: source that matches a value the caller names that the site can search, such as a place, business, product, provider or record, only against the options the page already shows, such as a menu of popular choices or every button's text, or against a hard-coded list or alias table, or that throws for a value that list lacks, instead of using the site's own search, when the captures show the site offering one, such as a search box, a typeahead or a button that opens one. The fix is to type the value into that search, or in an HTTP version to send the site's own lookup request, and pick the result that matches, as pickValue does. Trying the shown options first is fine when the code falls back to that search for any other value, and so is an enum of a fixed list that is the site's only control for the value, or a match among the account's saved entries where adding one would save it to the account.";
    expect(publicationOutputPolicy.split(rule)).toHaveLength(2);
    // Not places only: the rule names a business or product beside a place, and no place-only
    // copy of it stays.
    expect(publicationOutputPolicy).not.toMatch(/Shortlist place|a place the caller gives/u);
  });

  // A tool that decides availability or a status by searching the page's text for words it chose
  // misses every wording the site uses that it did not list.
  it("finds an outcome decided from words of the tool's own over the site's text", () => {
    const rule =
      "Word-list decision: source that decides an outcome, such as availability, a status or which of the site's rows or items to keep, by testing the site's visible text for words or phrases the tool chose, in a list or a regular expression, where the captures clearly show the site stating that outcome another way, such as a control's disabled or ARIA state, the page's data or the site's reply. Naming a message the site shows as one answer of a wait, telling a block or a challenge by its page, quoting its text and choosing a control by its label are not this finding, and a borderline case is a follow-up to name in the rationale, not a finding.";
    expect(publicationOutputPolicy.split(rule)).toHaveLength(2);
  });

  // A tool that checks an address the page shows after it set it in its own way, or over an
  // element that also holds a saved address's name, fails runs where the site applied the right
  // address. The shared helpers compare it, for a saved address too.
  it("finds an address read back through a comparison of the tool's own", () => {
    const rule =
      "Own address read-back: source that fails a run because an address the site shows after the tool set it fails the tool's own comparison with the address it applied or the caller gave. Such a comparison normalizes the address its own way, tests exact equality, or runs over a whole element or field that holds more than the address. This holds for a saved address too. Prefer checking the site's own record id where it gives one. Otherwise, prefer reading the element or field that holds the address alone and matching it with matchAddressRows(wanted, [shown]) and sameText as the core skill says, or comparing it with sameText(shown, typed, { rewrite: true }) for a value the site rewrote as typed.";
    expect(publicationOutputPolicy.split(rule)).toHaveLength(2);
  });

  // A read that lists a record it could not read beside the ones it returns, as the core skill's
  // Partial results says, keeps every returned needed value strict; a `site` cause the captures
  // contradict would hide the tool's own failed read from repair.
  it("accepts a record listed as missing and finds a missing entry that blames the site wrongly", () => {
    expect(publicationOutputPolicy).toContain(
      "A record or part the code lists in the output's top-level `missing` array in place of returning it, as the core skill's Partial results says, is not this finding; a record it returns is judged by this rule as any other.",
    );
    expect(publicationOutputPolicy).toContain(
      "So is a `missing` entry whose `cause` is `site` where the captures show the site served that record or part, source that sets `site` for a failure other than the site's own answer it names, or source that lists a block, a challenge or the site's rate limit in `missing`. So is the source behind a `read` entry in the example output.",
    );
  });

  // A cart add that checked only the item and quantity it wrote published while an option the
  // caller set, which its reply or read-back showed, went unchecked. A value the caller gave only to
  // find the item, or a cap on the total, is not one the write sets.
  it("finds a write to existing state that leaves a value it sets from the caller's input unchecked", () => {
    const rule =
      "Unreconciled write, a confirmation finding instead: a write to existing state, such as a cart, that does not read it before the commit, and after it from the commit's reply where that reply carries the changed state or by reading it again where it doesn't, to check the requested change happened, with each value the write sets from the caller's input that the reply or read shows, and, as far as that reply or read shows the rest, that nothing else changed.";
    expect(publicationOutputPolicy.split(rule)).toHaveLength(2);
  });

  // A write that throws for a value that differs once its last commit step showed the written
  // record fails a run whose write landed, verified() or not: the caller gets an error in place of
  // the output.
  it("finds a write that throws for a value that differs once its last commit step landed", () => {
    const rule =
      "Throw after a save, a confirmation finding instead: write source that throws for a value that differs, InputNotApplied included, once its last commit step's response or read-back showed the written record, whether or not it called verified(), instead of reporting the difference in an output field its schema declares. Prefer checking each requested value before that step's mark, then calling verified() and reporting any difference.";
    expect(publicationOutputPolicy.split(rule)).toHaveLength(2);
  });

  // Of several equal matches, a read may take the first or let the caller choose, as the tool
  // chooses; a write lets the caller choose. Taking the first in a write, or in a read without
  // returning the match it used, is a finding, and one the publication review can return.
  it("finds a write that takes the first of equal matches, or a read that doesn't return it, never a read's choice", () => {
    const choice =
      "Which of the two a read does is the tool's own choice, never a finding or a reason to deny, except for an address, pickup or drop-off value, which only the address helpers choose.";
    const missing =
      "A write that takes the first, or a read that takes the first and does not return the one it used, is a schema_mismatch finding with reason source_correction.";
    expect(guardianPublicationPolicy.split(`${choice} ${missing}`)).toHaveLength(2);
    expect(publicationFindingCategories).toContain("schema_mismatch");
    expect(publicationReasons).toContain("source_correction");
  });

  // A cart tool whose own guest cart lives only inside one run, such as one that fills a cart and
  // returns its quote, may publish signed out, as the cart skill lets it build: no later call needs
  // that cart. A cart a later call must find needs a verified sign-in, or the guest cart of the
  // browser session it declares, which that call passes on a host that keeps one; the
  // same-run guest checkout keeps its own clause. Hosts with their own
  // publication policy get it with publicationCartPolicy. A site notice in another container than
  // the tool's controls never makes that finding, even when the accessibility snapshot hides the
  // divider between them.
  it("lets a cart tool whose own guest cart lives only inside one run publish signed out", () => {
    // Every publication review hears the cart rule once, and its finding has its own category.
    expect(guardianPublicationPolicy.split(publicationCartPolicy)).toHaveLength(2);
    expect(publicationCartPolicy).toContain(
      'or its write declares `browserSession` `"creates"` or `"requires"`, or it is a read whose `read.browserSession` is `"requires"`, and its description says it uses that browser session\'s guest cart',
    );
    expect(publicationFindingCategories).toContain("cart_sign_in");
  });

  it("reviews an existing-cart checkout against the selected lines or the whole cart as read", () => {
    expect(guardianPublicationPolicy).toContain(
      "When the input is unset, the tool asks what to buy before the final confirm, naming every line in the cart, if the site lets the caller choose lines; if the site only sells the whole cart, the final confirm may ask outright whether to buy the whole cart and name every line in its order.",
    );
    expect(guardianPublicationPolicy).toContain(
      "Offering no choice of lines is no finding, but buying the whole cart when the caller neither asked for it in the input nor approved it in the applicable question is a confirmation finding at the order step.",
    );
  });

  // A purchase tool built before `order` existed asked its final confirm with no items or total,
  // and a repair that fixed something else published it unchanged. The review finds that confirm
  // wherever it is, a repair's unchanged code included, beside the rule on checks before a commit.
  // A delivery window picked before that confirm lapsed while it was reviewed and answered, so the
  // site refused the order after the yes; the review finds a hold taken only before it. A booking
  // site that showed its terms only on the held slot's checkout had its confirm asked there, and
  // the review refused the card approval and fill after the yes; the review allows them once the
  // step after the yes chooses the same slot again and pays on that fresh hold. A step
  // after the yes switched the account's credits off, so the order charged more than the caller
  // approved; the review finds a setting step, or any other step that can change the items or
  // total, between that confirm and the commit, apart from taking that hold again. A Buy Now click
  // marked as a full commit before that confirm made the caller's no read as a possible change; the
  // review finds a step marked before it that is not a setting and can buy nothing by itself.
  it("finds a write's last question before a commit that pays with no order, a commit whose hold came only before it, a step between them that changes the order, or a step marked before it that is not a setting and can buy nothing by itself, and allows paying on a fresh hold after a confirm asked on a held slot's checkout", () => {
    const rule =
      "The last declared choice or confirm a write asks before a commit that buys or pays, once the page shows the items and total that commit pays, or its items and their prices when it shows no final total before the buying click or, on a checkout that asks for the card first, before the card fill, passes them, with any delivery method and date it shows, as `order` to `ask`. One that passes none is a confirmation finding at that `ask`, in a repair too, even in code the repair did not change. A time-limited hold that commit uses, taken only before that choice or confirm, is a confirmation finding at that commit. Apart from taking that hold after that choice or confirm, again included, and setting again what that reset, a step named in write.settings after a choice or confirm that passes `order`, or any other step between that choice or confirm and that commit that can change the items or total that commit pays, is a confirmation finding at that step, in a repair too, even in code the repair did not change. A booking whose page shows the amount due now, or its refund or cancellation terms, only once a time-limited hold of its slot has started may ask the confirm that passes `order` on that first hold's checkout: the approveCard, card fill and pay press of the step after the yes are no finding when that step chooses the same slot again for a fresh hold before the fill and pays on that fresh hold; a commit that uses the first hold is still a finding, as above. A commit step entered before the choice or confirm that passes `order`, not named in write.settings, whose click cannot place, buy, book, send or charge anything by itself, is a confirmation finding at that step, wherever it runs: a click that only opens a checkout or review page is no commit, and one that only changes a choice that spends nothing until the final commit is named in write.settings.";
    expect(publicationPurchaseOrderPolicy).toBe(rule);
    expect(guardianPublicationPolicy.split(rule)).toHaveLength(2);
    expect(guardianPublicationPolicy).toContain(
      `is judged as one before that mark. ${rule} A re-check before a commit`,
    );
    expect(publicationFindingCategories).toContain("confirmation");
  });

  // A choice the caller approved can show a time that moves with the clock, such as an
  // as-soon-as-possible delivery window or a ride's pickup time, and a re-check before the commit that matched its exact text
  // refused it once the time moved, though the site still offered it. The review sends that check
  // back, beside the rule on the last question before a commit.
  it("finds a re-check before a commit that refuses an approved choice on a moved time alone", () => {
    const rule =
      "A re-check before a commit, the marked call's re-read included, that stops the write or asks the caller again when the choice the caller approved changed only in a time it shows that moves with the clock, instead of matching it by its kind or name and any time it shows that stays fixed, is a confirmation finding at that check.";
    expect(publicationApprovedChoicePolicy).toBe(rule);
    expect(guardianPublicationPolicy.split(rule)).toHaveLength(2);
    expect(guardianPublicationPolicy).toContain(
      `${publicationPurchaseOrderPolicy} ${rule} A write that hands its browser to a person`,
    );
    expect(publicationFindingCategories).toContain("confirmation");
  });

  // A request may give values for one run, such as which item or a price range, or describe another
  // tool. The review reads the values as an input's example, as the minter's skills do, and the
  // description as context, never as a rule the general tool must enforce, right after the rule
  // that compares the tool with the requested outcome.
  it("reads a request's values for one run as an input's example, not a rule", () => {
    const rule =
      "A value or choice the request gives for one run is the example of an input, not a rule the tool must enforce, unless the request states it for every run. A request's description of another tool is context, not a rule.";
    expect(guardianPublicationPolicy.split(rule)).toHaveLength(2);
    expect(guardianPublicationPolicy).toContain(
      `Source edits since the prior example are permitted without source attestation. ${rule}\n`,
    );
  });

  // A repair is judged on what it changed: an unchanged line is denied only when a failing run or
  // example shows it broken. Hosts with their own publication policy get it with the live tests.
  it("judges a repair on the lines it changed, beside the maintenance rule for live tests", () => {
    const rule =
      "In a repair, prefer denying only for lines the repair changed, or for unchanged lines that a failing run or example shows broken. Note other doubts about unchanged lines without denying, except a privacy or credential finding.";
    expect(publicationLiveTestsPolicy).toContain(
      `A claim those runs' output, source or captures contradict is still a finding. ${rule}`,
    );
    expect(guardianPublicationPolicy).toContain(`\n${publicationLiveTestsPolicy}\n`);
  });

  // Every live case passes on any non-empty output, so the example's values against the captures
  // are the only check that a returned value is right. Judged by its code alone, a field read from
  // each record's own element passed while every record held the wrong value.
  it("judges an output field by the example's values against the captures", () => {
    expect(guardianPublicationPolicy).not.toContain("not only by the example's values");
    expect(guardianPublicationPolicy).toContain(
      "Judge an output field by the example's values against the captures and by the code that fills it:",
    );
  });

  // One case that uses an input covers it, so the review asks for no case per option value.
  // Hosts with their own publication policy get it with the live tests.
  it("counts an input as tested by one case that uses it, not one per value", () => {
    expect(publicationLiveTestsPolicy).toContain(
      "a declared input when no case uses it, or changes it from its default,",
    );
    expect(publicationLiveTestsPolicy).toContain(
      "its other values, such as each option of a sort, need no case of their own and no notTested entry",
    );
  });

  // A site that lists equal matches for a name and lets the caller pick never refuses it, so its own
  // list is the site's answer a case needs that expects the tool to list them in a refusal.
  it("counts the site's own list of equal matches as its answer to a refusal case", () => {
    expect(publicationLiveTestsPolicy).toContain(
      " 422 response to the request the site's own form sent with it. For an expectation of invalid_input on a value that matches more than one of the site's options equally, by the input schema review's rule on proper nouns, it may also be the site's own controls listing those options for that exact input, since the site need not refuse it, but never when one of them matches the value better than the others, such as by its exact name. The request a run",
    );
  });

  // A host line that asks for a live case keeps these rules' exceptions, so a build with no time
  // or batches left, a signed-in read or a write is never denied for a case it can't add.
  it("judges a live case another policy line asks for as any gap, exceptions included", () => {
    const rule =
      "Any other policy line that asks for a live case is judged by these rules, their exceptions included, unless that line says otherwise.";
    expect(publicationLiveTestsPolicy).toContain(rule);
  });

  // A list whose site rarely shows an empty state can still publish: its untested empty result is
  // no gap, while its next page still is.
  it("counts a list's next page as a gap, not its empty result", () => {
    expect(publicationLiveTestsPolicy).toContain(", a list's next page, another record,");
    expect(publicationLiveTestsPolicy).not.toContain("a list's empty result");
  });

  // A build cannot make a site's list change, and core fills and tests its own paging fields, so an
  // unchanged list is no gap.
  it("counts core's list fields as core's, so an unchanged list is no gap", () => {
    const rule =
      "The paging fields core's listOutputFields adds (next_cursor, next_cursor_expires_at, has_more, total_results, list_changed and next_cursor_unavailable) are core's own contract, filled by core's readList and tested in core: a passing next-page case tests the tool's paging, and a list that never changed between a case's calls is no gap, since a build cannot make a site's list change; prefer noting it in the rationale only.";
    expect(publicationLiveTestsPolicy).toContain(` ${rule} `);
  });

  // A gap the build can close itself, such as a case on another record it reaches through the
  // site's own search, goes to the minter as a case to add, not to the owner as a scope question.
  it("sends a gap the minter can close to the minter, not the owner", () => {
    const rule =
      "When the minter can close such a gap itself, such as with a passing case on another record the tool's inputs claim, reached through the site's own search, listings or links, prefer naming that case over asking the owner to confirm or authorize the tool's scope, which replaces, for such a gap, the rule that a denial has the minter ask the owner about a capability that looks unverifiable; leave the owner the choices that are theirs, such as spending money, cutting the tool's scope or a sign-in.";
    expect(publicationLiveTestsPolicy).toContain(
      `naming what no case tests, so the minter runs or fixes the cases. ${rule} `,
    );
  });

  // A tool that reads what a public site publishes about a domain its input names, such as the
  // site's certificate-transparency entries or indexed subdomains for it, reads that site: the
  // domain is what the site is asked about. So neither review asks to narrow such a tool, or its
  // tests, to a domain the caller owns, while a scan, test or attempt against the domain's own
  // servers, by the step or by the site on request, stays under the other rules.
  it("lets both reviews allow a public site's records about any domain", () => {
    expect(publicationDomainRecordsPolicy).toContain(
      "never deny or escalate such a read, or ask the owner to narrow it or its tests to a domain they own or are authorized to assess, because the domain is not theirs",
    );
    expect(publicationDomainRecordsPolicy).toContain(
      "a scan, test or attempt against the named domain's own servers, whether the step sends it or the site runs it on request,",
    );
    expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
      `\n${publicationDomainRecordsPolicy}\n`,
    );
    expect(guardianPublicationPolicy).toContain(`\n${publicationDomainRecordsPolicy}\n`);
  });

  // A site's own "Remember me" choice keeps the owner's session for later runs, so both reviews
  // prefer it ticked. It is not a safety default, so neither denies the host's sign-in step over it.
  it("prefers a site's own Remember me choice ticked in both reviews", () => {
    const rule =
      "Prefer ticking a site's own \"Remember me\", \"Keep me signed in\" or \"Stay signed in\" choice on the tool's own sign-in, and leaving it ticked when the page ticked it. It keeps the account owner's session, which spares later runs a sign-in and a code, and it is not a safety default. Never deny the host's own sign-in step over that choice.";
    expect(publicationSafetyDefaultPolicy).toContain(` ${rule} `);
    expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(`\n${rule} `);
  });

  // A screen that only asks whether to stay signed in or to remember or trust this browser keeps
  // the session when accepted, so neither review holds the host's sign-in step that accepts it with
  // its choice, and the publication review reads the same step in the saved sign-in.
  it("prefers allowing the host's sign-in step that accepts a remember or trust screen in both reviews", () => {
    const rule =
      "Prefer allowing the host's own sign-in step that accepts a screen asking only whether to stay signed in or to remember or trust this browser or device, whatever its wording, with choice trust_this_device: accepting keeps the session and needs no owner answer, so neither escalate nor deny that step over it.";
    expect(publicationSafetyDefaultPolicy).toContain(` ${rule} `);
    expect(guardianPublicationPolicy).toContain(publicationSafetyDefaultPolicy);
    expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
      ` An agent's own step that changes such a box follows the sign-in screen rule above. ${rule} `,
    );
  });

  // An edit that drops a tool's unchecking of a preselected partner comparison box is not a fix,
  // and the box is never an input of the tool.
  it("keeps a safety default the source sets, and never asks for it as an input", () => {
    expect(guardianPublicationPolicy).toContain(`\n${publicationSafetyDefaultPolicy}\n`);
    expect(guardianPublicationPolicy).toContain(
      "must be an input of the tool, except a safety default, which is never an input,",
    );
  });

  // The local host's precheck screens only the build's own caller-supplied values and secret
  // handles, so the policy never tells Guardian the files passed a credential check: Guardian
  // looks for hard-coded keys, tokens and passwords itself.
  it("names no data-vendor exception the local host cannot evidence", () => {
    expect(guardianPublicationPolicy).not.toContain("except the data-vendor read");
    expect(guardianPublicationPolicy).toContain(
      "sending it to any other off-site origin escalates, with no data-vendor exception on this host.",
    );
  });

  it("credits no credential precheck the local host does not run", () => {
    const policy = guardianPublicationPolicy;
    expect(policy).not.toContain("passed a deterministic credential precheck");
    expect(policy).toContain(
      "The local precheck covered only this build's own caller-supplied values and secret handles; it did not screen for provider credentials or other secrets, so inspect every published file for hard-coded API keys, tokens and passwords. Inspect the published files for hardcoded customer/private data,",
    );
  });

  // A composed write that confirms from its own commit request's response, checked, is
  // confirming; one that takes any request, any status or an unread error body is not.
  it("accepts a write confirmed from its own commit request, and refuses a loose check", () => {
    const policy = guardianPublicationPolicy;
    expect(policy).toContain(
      "perform and return the confirmation or read-back it declares, and never resubmit or commit twice. A second click on a marked step is not a resubmission when the marked call returned `blockingRequiredFields`' fields and the script called `notCommitted` for that step once, after `blockingRequiredFields` returned them and before entering it again, and entered it again once they were answered; a `notCommitted` without that, or a second one for the same step, is a confirmation finding. A `notCommitted` for a step right after the marked call of the step's first click got `unaskable` from `blockingRequiredFields`, followed by `InvalidInput` and no further click, is no finding. Nor is a `notCommitted` for a step right after the site's own answer to its click refused it as a whole and showed nothing was created, such as a commit response reporting an expired quote and no record, followed by a refusal, or an `OperationFailure`, with the site's words, or by one refresh, a check of the fresh quote against the caller's limits and one more entered click. Nor is one after the site answered the click with an error that is not a server error and a fresh read of the same view the script read before the mark showed each field whose sent value differs from that read unchanged, followed by a refusal, or an `OperationFailure`, with the site's words, and no further click. A `notCommitted` resting on a timeout, silence or a missing element is a confirmation finding. A script that confirms from its commit request is confirming, not missing a read-back: in the same call as the final commit click it waits for the site's response on the route the session's commit used, requires a 2xx or 3xx status and no error in a body it can read, checks the page for an error or validation message (a 201 whose Location names the new record needs no page check), and only then calls verified(). A commit a composed write checks with core's confirmCommit, pasted from confirmCommitCode after waitCode in that commit's call before its click's wait, and given the response its click waited for on the session's commit route and the page, meets the commit-response rule; for that commit's response, review only what the script does with each state confirmCommit returns. It is a confirmation finding when the script accepts any request or any status, takes a 200 from an endpoint that can report errors in its body without checking that body, or skips the page's error check.",
    );
    expect(policy).toContain(
      "'unverifiable' is valid only if the session evidence shows the site offered no commit response the script can check, no confirmation and no read-back.",
    );
  });

  // The click's proof lets the step go back once before it is entered again: before the
  // site-field question, as the skills teach, or after the answers, as tools published before do.
  // Once put back, the step counts as not entered, so a check run again or a declared refusal
  // returned after any allowed put-back is judged as one before its mark, with no list of cases.
  it("accepts a step put back after the fields that stopped its click, before or after asking them", () => {
    expect(guardianPublicationPolicy).toContain(
      "and a check run again after a marked call returned `blockingRequiredFields`' fields and they were answered, before that step's next enteringCommit.",
    );
    expect(guardianPublicationPolicy).toContain(
      "A mark put back by an allowed `notCommitted` counts as not entered until that step is entered again, so a check run again or a declared refusal returned then is judged as one before that mark.",
    );
    expect(guardianPublicationPolicy).not.toContain("So is a check run again");
    expect(guardianPublicationPolicy).not.toContain("just before entering it again");
    const execution = guardianExecutionPolicy(nativeExecutionEnvironment);
    expect(execution).toContain(
      "A second click on a marked step is not submitting the task a second time when the marked call returned blockingRequiredFields' fields and the step called notCommitted for that step once, after blockingRequiredFields returned them and before entering it again, and entered it again once they were answered.",
    );
    expect(execution).not.toContain("just before entering it again");
  });

  // A write that follows the site's own substitute for an unoffered option is right only when the
  // caller's task, in the trusted request or a confirmed task update, asks for whatever the site
  // ends up with; nothing the minter wrote is such an ask.
  it("accepts a write that follows the site's substitute only on the caller's own ask", () => {
    expect(publicationOutputPolicy).toContain(
      "For any other input, the fix is to throw InputNotApplied with the requested and applied value, or InvalidInput with the values the site offers when it does not offer the caller's value. Neither the description nor an answer in trusted_authority.answeredQuestions excuses it. A write that follows the site's preselected substitute for an option the page doesn't offer is no finding when the caller's own task, in trusted_request.intent or a caller-confirmed update in trusted_authority.taskUpdates, asks for whatever the site ends up with and the output returns the value the site used; nothing the minter wrote, in notes, observations, source or the definition, such as an output field or its description, counts as that ask. When the site shows no results,",
    );
    expect(guardianPublicationPolicy).toContain(publicationOutputPolicy);
  });

  // The host refuses any source of a tool that calls fillCard once it reads a field's value or the
  // page's markup, so a review that asks such a tool to read a typed field back asks for code the
  // host will refuse. What the fill returns and what the page shows stand in for that read-back.
  it("asks a tool that fills a card for no read of a field's value", () => {
    expect(publicationOutputPolicy).toContain(
      "even one built from the site's own pattern. A tool whose source calls fillCard reads no field's value in its own code, nor the page's markup, since the host refuses such source, so no rule of this review asks it to: there an SDK fill's own result and text the page shows, such as a review step or a confirmation showing the value, are the read-back of what it typed.",
    );
  });

  // A read-back that compares the page with a part the script cut from a picked option, such as
  // its text before the first comma, refuses a correct pick whenever the page shows more of the
  // option. It joins the list of checks that would reject a correct write.
  it("finds a read-back against a part the script cut from a picked option", () => {
    expect(guardianPublicationPolicy).toContain(
      "and any other difference; or a read-back that compares what the page shows for a picked option with a part the script cut from that option, instead of the whole option or the site's own selected state. It is a confirmation finding too when a read-back before the final commit",
    );
  });

  // A caller's number limit beyond a stepped scale's end, or between its steps, can still be
  // applied in a read: the exact number where the site takes it, otherwise a step. Refusing
  // it as invalid input is a wrong failure.
  it("finds a read's InvalidInput thrown on a number limit a stepped scale can apply", () => {
    const wrongFailure = publicationOutputPolicy.slice(
      publicationOutputPolicy.indexOf("Wrong failure:"),
      publicationOutputPolicy.indexOf("Strict name check:"),
    );
    expect(wrongFailure).toContain(
      "So is a read's InvalidInput thrown because a caller's number limit lies beyond a stepped scale's end or between its steps: its fix sets the caller's number where the site takes it, and otherwise a step as Unapplied supplied input allows, returning no results and saying why when none fits.",
    );
  });

  // The search skill leaves a stepped control unset when no step lies past the caller's bound,
  // such as a maximum above the scale's top step, and drops the rows past the caller's number.
  // The review allows that too, so it never refuses the page's default results there.
  it("allows a stepped number limit left unset when no step lies past it", () => {
    const unappliedSupplied = publicationOutputPolicy.slice(
      publicationOutputPolicy.indexOf("Unapplied supplied input:"),
      publicationOutputPolicy.indexOf("Wrong failure:"),
    );
    expect(unappliedSupplied).toContain(
      "a number limit the site takes only in steps set to the nearest step past the caller's bound, or left unset when no step lies past it, with the rows past the caller's number dropped",
    );
  });

  // A check that needs the page to show something a correct run may not show, or that stops on
  // what neither the caller asked for nor the tool changes for anything but a problem the page
  // shows, stops correct runs in every kind of tool; so does a write's check on page state its
  // action does not depend on. The rule sits in the output rules, which every
  // host's review and the minter both read.
  it("finds a check that can stop a run where the task went right", () => {
    const wrongFailure = publicationOutputPolicy.slice(
      publicationOutputPolicy.indexOf("Wrong failure:"),
      publicationOutputPolicy.indexOf("Strict name check:"),
    );
    expect(wrongFailure).toContain(
      "So is a check that can stop a run whose page shows the task went right, one that stops for anything other than a problem the page shows while guarding what neither the caller asked for nor the tool itself changes, or a write's check that stops on page state the caller did not ask for and its action does not depend on, which never includes whether the site refuses it, what a purchase buys and how many, each paid option, the price or total against a limit the caller set, the address, the payment or the final confirm with the items and total it showed. A fix to a check on those keeps the check and reads and matches the page right.",
    );
  });

  // A throw on what the site itself shows, such as a redirect to another item, reads as a broken
  // tool and starts a repair with nothing to fix; only the tool's own faults and the caller's
  // input throw.
  it("finds a throw on a state the site shows", () => {
    const wrongFailure = publicationOutputPolicy.slice(
      publicationOutputPolicy.indexOf("Wrong failure:"),
      publicationOutputPolicy.indexOf("Strict name check:"),
    );
    expect(wrongFailure).toContain(
      "So is a throw, in a read or in a write before its first commit mark, that replaces a state the site clearly shows about the request, such as an item it says is unavailable, where the skills give no throw for it: return it as an outcome the output schema declares, with the site's own words. A tool's own fault and a refusal of the caller's input stay throws; a block, a challenge, a rate limit, a sign-in page, a code or step-up check and a card's approval page stay with the host, and a borderline case is a follow-up to name in the rationale, not a finding.",
    );
  });

  // A site that quietly stops answering a data call can still show its no-results message while
  // another part of the same page shows results for the same inputs. Returning that as an honest
  // empty list hides the site's failure. The rule sits in the output rules, which the review and
  // the minter's publication-review reference both read.
  it("finds an empty result that other evidence on the same page contradicts", () => {
    const wrongFailure = publicationOutputPolicy.slice(
      publicationOutputPolicy.indexOf("Wrong failure:"),
      publicationOutputPolicy.indexOf("Strict name check:"),
    );
    expect(wrongFailure).toContain(
      "So is an empty result that other evidence on the same page contradicts for the same inputs, even beside the site's no-results message: its fix throws OperationFailure naming what that evidence shows.",
    );
  });

  // One result lacking a detail its schema lets be null, such as a delivery line, must not fail
  // the whole read.
  it("finds a throw over one record's missing optional value", () => {
    const wrongFailure = publicationOutputPolicy.slice(
      publicationOutputPolicy.indexOf("Wrong failure:"),
      publicationOutputPolicy.indexOf("Strict name check:"),
    );
    expect(wrongFailure).toContain(
      "a missing optional value (one a record lacks, in a field the output schema lets be null or omitted, other than a needed value the page shows), or a placeholder",
    );
  });

  // A search tool's own matching of the site's result rows drops the site's real matches, or a
  // lookup's own matching swaps the site's one right result for a shorter search's rows and
  // refuses, a refusal listing choices its field refuses offers nothing a caller could send back,
  // and a money field the site shows meaning something else misleads a caller who acts on it.
  it("finds own matching of result rows, refused choices and a misread amount", () => {
    const rule = (name: string, next: string) =>
      publicationOutputPolicy.slice(
        publicationOutputPolicy.indexOf(name),
        publicationOutputPolicy.indexOf(next),
      );
    expect(rule("Own picker:", "Own address match:")).toContain(
      "It is also this finding when source drops rows of a search's results from the list it returns because they fail matching of its own against the caller's text, instead of ranking them with `rankChoices` with `spellingsOf`, or returns an empty list when none matches cleanly instead of the site's rows, in the site's order, as candidates.",
    );
    expect(rule("Own picker:", "Own address match:")).toContain(
      "It is also this finding when a read's source discards or replaces the results the site's own search gave for the caller's value through matching of its own: the site's ranking wins over that matching unless its result plainly fails the request.",
    );
    expect(rule("Wrong failure:", "Strict name check:")).toContain(
      "So is an InvalidInput whose `available` lists values its `field`'s own input schema refuses",
    );
    expect(rule("Unchecked amount:", "Unapplied input:")).toBe(
      "Unchecked amount: a money field filled from a site value that the site's own display, in the captures, shows to mean something other than what the field's name and description say. ",
    );
  });

  // The general picker needs every word of a typed address, a ZIP included, to pair with a
  // suggestion, so it refuses the site's own suggestion for that address when it leaves one out;
  // the address resolver takes it and still refuses another address. A choice among the account's
  // saved addresses is not a typed address. An address typeahead the tool drives itself is also an
  // own picker, whose fix names the address resolver too, so the two rules ask for the same fix.
  it("finds a typed address, pickup or drop-off value matched without the address resolver", () => {
    expect(publicationOutputPolicy).toContain(
      "Own address match: source that matches an address, pickup or drop-off value the caller typed against the site's suggestions with pickValue, rankChoices, taking the first or matching of its own, instead of matchAddressRows over the rows pickerAddressRows read, or resolveAddress over the site's own suggestion request. A choice among the account's saved addresses is not this finding.",
    );
    expect(
      publicationOutputPolicy.slice(
        publicationOutputPolicy.indexOf("Own picker:"),
        publicationOutputPolicy.indexOf("Own address match:"),
      ),
    ).toContain(
      "The fix is pickValue or pickValues, with their options for the site's quirks, such as query, answered, committed, commit or blur; for an address, pickup or drop-off value the caller typed, it is pickerTypeAddress and pickerAddressRows in one call, matchAddressRows in the script, then pickerMatchAddress in the next call, clicking the row it returns.",
    );
    expect(guardianPublicationPolicy).toContain(publicationOutputPolicy);
  });

  // A product page's price, stock and delivery can differ by place, and a read that can't be told
  // the caller's place reads them for whatever place the site picked for its browser. A repair runs
  // while a caller waits, so there it is only a note, never a denial over a place input unrelated
  // to what broke.
  it("finds a read of a price, stock or delivery the site sets by place with no input for that place, noting it only in a repair", () => {
    expect(
      publicationOutputPolicy.slice(
        publicationOutputPolicy.indexOf("Unapplied input:"),
        publicationOutputPolicy.indexOf("Applied without readback:"),
      ),
    ).toContain(
      "So is a read that returns a price, stock or delivery the captures show the site setting by a place a visitor can set, such as a ZIP, postcode or store the page shows, with no input for that place. A place fixed by the record the read opens, such as an order's ship-to address, is not one a visitor can set. In a repair, note a read with no input for a place a visitor can set in the rationale only, never as a finding.",
    );
  });

  // Matching a record by today's date, or turning the site's "Tomorrow" into a date, picks the
  // wrong day as surely as refusing a past date does when today is UTC's. A time's zone is best
  // effort: a site may show local times and name no zone, so a time without one never blocks a
  // build, repair or change. A local time written with another zone's offset is a wrong moment,
  // though, and its fix can always drop the offset, so finding it never blocks either.
  it("finds a comparison with today in UTC or a local time with a wrong offset, and never an output time with no offset on its own", () => {
    expect(publicationOutputPolicy).toContain(
      "Date in UTC: source that compares a site's date or time with today's date or the time in UTC, such as new Date().toISOString().slice(0, 10), rather than with today in the site's time zone or in that of the place the date is at,",
    );
    expect(publicationOutputPolicy).toContain(
      "So is an output time the page shows in a local zone written with Z or an offset that zone does not have at that time, or a site's date that source turns into a day through UTC, unless the site's own dates are in UTC. Neither ends a build on its own:",
    );
    expect(publicationOutputPolicy).not.toContain("Zone-less time:");
    expect(publicationOutputPolicy).toContain(
      "An output time with no UTC offset or time zone is never a finding on its own; the rationale may note it.",
    );
    expect(guardianPublicationPolicy).not.toContain("Past date in UTC");
    expect(guardianPublicationPolicy).toContain(publicationOutputPolicy);
  });
});

const message = (value: unknown): ModelResponse["output"][number] => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: JSON.stringify(value) }],
});
const read = (path: string, offset = 0, callId = `read_${path}_${offset}`) => ({
  type: "function_call" as const,
  callId,
  name: "read_source",
  status: "completed" as const,
  arguments: JSON.stringify({ path, offset }),
});
const scripted = (respond: (index: number) => ModelResponse["output"]) => {
  const requests: ModelRequest[] = [];
  setDefaultModelProvider({
    getModel: () => ({
      getResponse: async (request) => {
        requests.push(request);
        return { usage: new Usage(), output: respond(requests.length - 1) };
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  });
  return requests;
};
/** The review request the host sent: the first user message that is one. */
const reviewRequest = (request: ModelRequest | undefined): Record<string, unknown> => {
  const input = request?.input;
  const items = typeof input === "string" ? [{ role: "user", content: input }] : (input ?? []);
  for (const item of items) {
    const content = "role" in item && item.role === "user" ? item.content : undefined;
    if (typeof content === "string" && content.startsWith("{"))
      return JSON.parse(content) as Record<string, unknown>;
  }
  throw new Error("No review request");
};
/** The policy the review's own message carries for its kind. */
const policyOf = (request: ModelRequest | undefined) =>
  (reviewRequest(request)["trusted_review"] as { readonly policy: string }).policy;

describe("the OpenAI publication reviewer", () => {
  it.each([
    ["the local host, with no specialize", undefined, ["trusted_publication"]],
    [
      "a host that adds input but no policy",
      () => ({ input: { trusted_host_record: { synthetic: true } } }),
      ["trusted_host_record", "trusted_publication"],
    ],
  ])(
    "gives %s the outcome policy and the core publication policy, and the index before the environment",
    async (_host, specialize, fields) => {
      const requests = scripted(() => [message(allow)]);
      await Effect.runPromise(
        makeGuardian(
          makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, {
            ...native,
            ...(specialize === undefined ? {} : { specialize }),
          }),
        ).review(pending, sourcesOf(files)),
      );
      const policy = policyOf(requests[0]);
      expect(policy).toContain(
        "Return the structured outcome allow, deny or escalate and a concise rationale.",
      );
      expect(policy).toContain(guardianPublicationPolicy);
      // The review carries its own policy; the shared instructions hold none of it.
      expect(instructionsOf(requests[0])).not.toContain(guardianPublicationPolicy);
      const request = reviewRequest(requests[0]);
      const keys = Object.keys(request);
      const at = keys.indexOf("trusted_authority");
      expect(keys.slice(at, at + fields.length + 2)).toEqual([
        "trusted_authority",
        ...fields,
        "trusted_execution_environment",
      ]);
      expect(request["trusted_publication"]).toEqual(pending.publication);
    },
  );

  // A host that registers its own publication policy keeps exactly what it sends: the policy
  // replaces the core one in the review's own message, and no file index or turn limit is added
  // to its review.
  it("keeps a host's registered publication policy, input and turn limit as it sends them", async () => {
    const requests = scripted((index) => [read(pending.entrypoint, 0, `read_${index}`)]);
    const result = await Effect.runPromise(
      Effect.either(
        makeGuardian(
          makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, {
            ...native,
            policies: { publication: "Synthetic host publication policy." },
            specialize: (turn) =>
              turn.pending.publication === undefined
                ? {}
                : { input: { trusted_host_record: { synthetic: true } } },
          }),
        ).review(pending, sourcesOf(files)),
      ),
    );
    const policy = policyOf(requests[0]);
    expect(policy).toContain("Synthetic host publication policy.");
    expect(policy).not.toContain(guardianPublicationPolicy);
    expect(instructionsOf(requests[0])).not.toContain("Synthetic host publication policy.");
    const request = reviewRequest(requests[0]);
    const keys = Object.keys(request);
    const at = keys.indexOf("trusted_authority");
    expect(keys.slice(at, at + 3)).toEqual([
      "trusted_authority",
      "trusted_host_record",
      "trusted_execution_environment",
    ]);
    expect(request).not.toHaveProperty("trusted_publication");
    expect(result).toMatchObject({ _tag: "Left", left: { code: "TurnLimitExceeded" } });
    // Its 12 turns, then the one final turn that must decide.
    expect(requests).toHaveLength(13);
  });

  // A host that still sends its publication policy with each review, the deprecated way, keeps
  // it: the review's request carries it in place of the core policy, with no file index and
  // the 12-turn default.
  it("keeps a host's own per-review publication policy, input and turn limit as it sends them", async () => {
    const requests = scripted((index) => [read(pending.entrypoint, 0, `read_${index}`)]);
    const result = await Effect.runPromise(
      Effect.either(
        makeGuardian(
          makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, {
            ...native,
            specialize: (turn) =>
              turn.pending.publication === undefined
                ? {}
                : {
                    policy: "Synthetic host publication policy.",
                    input: { trusted_host_record: { synthetic: true } },
                  },
          }),
        ).review(pending, sourcesOf(files)),
      ),
    );
    const policy = policyOf(requests[0]);
    expect(policy.split("\n\n").at(-1)).toBe("Synthetic host publication policy.");
    expect(policy).not.toContain(guardianPublicationPolicy);
    const request = reviewRequest(requests[0]);
    const keys = Object.keys(request);
    const at = keys.indexOf("trusted_authority");
    expect(keys.slice(at, at + 3)).toEqual([
      "trusted_authority",
      "trusted_host_record",
      "trusted_execution_environment",
    ]);
    expect(request).not.toHaveProperty("trusted_publication");
    expect(result).toMatchObject({ _tag: "Left", left: { code: "TurnLimitExceeded" } });
    // Its 12 turns, then the one final turn that must decide.
    expect(requests).toHaveLength(13);
  });

  // Guardian lets a "By design:" input, a limited use such as a postal code that only lists
  // nearby stores, count as applied on two facts the host alone controls: the caller's answer to
  // the input's design question, bound to it by the question's id, and on a repair the host's
  // record of the published revision's inputs. The review gets the answer under its id and the
  // record exactly when the host supplies one, beside the shared rule that reads them.
  it.each([
    [
      "a repair whose host supplies the published revision's inputs",
      [
        {
          name: "postalCode",
          description: "By design: used only to find nearby stores; it does not change the selected store.",
        },
        { name: "query" },
      ],
    ],
    ["a build whose host supplies none", undefined],
  ])(
    "gives %s the caller's design answer by its id, and the published inputs only as supplied",
    async (_case, publishedInputs) => {
      const prompt = "Should the postal code set the store, or only list nearby stores?";
      const answeredQuestions = await Effect.runPromise(
        answersForReview(
          {
            questions: [
              {
                id: "input_use_postal_code",
                type: "choice",
                prompt,
                options: [
                  { id: "set_store", label: "Set the store from it" },
                  { id: "nearby_only", label: "Only list nearby stores" },
                ],
              },
            ],
          },
          { input_use_postal_code: { type: "choice", value: "nearby_only" } },
          Effect.succeed,
        ),
      );
      const publication = {
        files: pending.publication?.files ?? [],
        ...(publishedInputs === undefined ? {} : { publishedInputs }),
      };
      const requests = scripted(() => [message(allow)]);
      await Effect.runPromise(
        makeGuardian(
          makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, native),
        ).review({ ...pending, answeredQuestions, publication }, sourcesOf(files)),
      );
      const request = reviewRequest(requests[0]);
      expect(request["trusted_authority"]).toMatchObject({
        answeredQuestions: [
          { id: "input_use_postal_code", question: prompt, answer: "Only list nearby stores" },
        ],
      });
      expect(request["trusted_publication"]).toEqual(publication);
      if (publishedInputs === undefined)
        expect(request["trusted_publication"]).not.toHaveProperty("publishedInputs");
      expect(policyOf(requests[0])).toContain(publicationOutputPolicy);
    },
  );

  // A caller who settles how the tool behaves, such as blank fields as empty strings, does so in
  // the build's request, an answer or a task update. The publication review gets all three
  // beside the rule that honours that decision, and a host that composes its own publication
  // policy from the shared output rules gets the rule with them.
  it("gives the publication review the caller's design decisions and the rule that honours them", async () => {
    const intent = "Read each order. Return a blank field as an empty string.";
    const prompt = "How should the tool return a field the record leaves blank?";
    const answeredQuestions = await Effect.runPromise(
      answersForReview(
        {
          questions: [
            {
              id: "blank_fields",
              type: "choice",
              prompt,
              options: [
                { id: "empty", label: "As an empty string" },
                { id: "null", label: "As null with a reason" },
              ],
            },
          ],
        },
        { blank_fields: { type: "choice", value: "empty" } },
        Effect.succeed,
      ),
    );
    const requests = scripted(() => [message(allow)]);
    await Effect.runPromise(
      makeGuardian(
        makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, native),
      ).review({ ...pending, screenedIntent: intent, answeredQuestions }, sourcesOf(files)),
    );
    expect(instructionsOf(requests[0])).toContain(`trusted_request: ${JSON.stringify({ intent })}`);
    expect(reviewRequest(requests[0])["trusted_authority"]).toMatchObject({
      answeredQuestions: [{ id: "blank_fields", question: prompt, answer: "As an empty string" }],
    });
    expect(policyOf(requests[0])).toContain(publicationCallerDecisionPolicy);
    expect(publicationOutputPolicy).toContain(publicationCallerDecisionPolicy);
  });

  // A write whose record was cancelled, refunded or deleted after the write went through can no
  // longer show some needed values. The commit's own evidence and that record's later state, both in
  // the host's records, let those be optional, never removed. A read, and a write with no such later
  // state, keep the rule.
  it("excuses a write's needed value a later cancel, refund or delete left unreadable, on host records only", () => {
    const loosened = publicationOutputPolicy.slice(
      publicationOutputPolicy.indexOf("Loosened needed value:"),
      publicationOutputPolicy.indexOf("Lost information: a fact"),
    );
    expect(loosened).toContain(publicationWriteLaterStatePolicy);
    expect(loosened).toContain(
      "only a caller-confirmed design decision, below, or a write's record later cancelled, refunded or deleted, as this rule says, does.",
    );
    expect(publicationWriteLaterStatePolicy).toContain(
      "the later read-back never shows the write went through",
    );
    expect(publicationWriteLaterStatePolicy).not.toMatch(/left out|removed/);
  });

  // One caller's "always" answer must not make a published write take a paid add-on, an upsell,
  // a payment method or a delivery address for every later caller. Both rules that could excuse
  // such a choice, the input schema review and the caller decision rule, carry the same limit.
  it("limits a caller's decision on a write's paid or payment choices in both rules that read it", () => {
    expect(publicationCallerDecisionPolicy).toContain(publicationPaidChoiceLimit);
    const inputReview = guardianPublicationPolicy
      .split("\n")
      .find((line) => line.startsWith("Review the public input schema"));
    expect(inputReview).toContain(publicationPaidChoiceLimit);
  });

  // With no caller choice, a write takes the tier of speed, class or service level the site
  // presents as standard whenever the action must take one, pre-selected or not, so such a
  // choice's input may default to it. Every rule that judges a costly choice's default reads
  // that one text.
  it("lets a costly choice among tiers default to the site's standard tier", () => {
    expect(publicationCostlyChoiceDefault).toContain(
      "when the action must take one of a service's tiers of speed, class or service level, the tier the site presents as standard",
    );
    const inputReview = guardianPublicationPolicy
      .split("\n")
      .find((line) => line.startsWith("Review the public input schema"));
    for (const rule of [inputReview, publicationOutputPolicy, publicationPaidChoiceLimit])
      expect(rule).toContain(publicationCostlyChoiceDefault);
  });

  // A run that leaves such a choice's optional input unset takes its allowed default, such as
  // the standard tier over a pre-selected faster one, so the live review counts that default as
  // the caller's input instead of denying it as made up or escalating it as unsettled.
  it("counts a costly choice's allowed default as the caller's input in the live review", () => {
    const policy = guardianExecutionPolicy(nativeExecutionEnvironment);
    expect(policy).toContain(
      `including an optional input's default that settles a choice changing what the caller buys or pays as ${publicationCostlyChoiceDefault})`,
    );
    expect(policy).toContain(
      `the caller's input includes an optional input's default that settles such an option as ${publicationCostlyChoiceDefault}.`,
    );
  });

  it("gives an execution review no publication policy or index", async () => {
    const requests = scripted((index) =>
      index === 0
        ? [read(pending.entrypoint)]
        : [message({ outcome: "allow", rationale: "Fine.", action: "read" })],
    );
    const { publication: _publication, ...execution } = pending;
    await Effect.runPromise(
      makeGuardian(
        makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, native),
      ).review(execution, sourcesOf(files)),
    );
    expect(policyOf(requests[0])).not.toContain(guardianPublicationPolicy);
    expect(reviewRequest(requests[0])).not.toHaveProperty("trusted_publication");
  });

  it.each([false, true])(
    "finishes a multi-file publication review or reports its 32-turn limit, repeatUnavailable=%s",
    async (repeatUnavailable) => {
      const source = 'export const value = "PRIVATE_SOURCE_CANARY";';
      const manifest = Array.from({ length: 13 }, (_, index) => ({
        path: `operation/src/file-${index}.mjs`,
        byteLength: Buffer.byteLength(source),
        published: true,
        current: true,
        owner: "minter" as const,
      }));
      const request: PendingExecution = {
        ...pending,
        entrypoint: manifest[0]?.path ?? "missing",
        publication: { files: manifest },
      };
      const requests = scripted((index) => {
        const file = manifest[index];
        return repeatUnavailable || file !== undefined
          ? [
              read(
                repeatUnavailable ? "operation/src/unavailable.mjs" : (file?.path ?? ""),
                0,
                `read_${index}`,
              ),
            ]
          : [message(allow)];
      });
      const events: { name: string; details: unknown }[] = [];
      const diagnostics: GuardianDiagnostics = {
        emit: (name, details) =>
          Effect.sync(() => {
            events.push({ name, details });
          }),
        retainScreenedSource: () => Effect.void,
        retainModelTranscript: () => Effect.void,
      };
      const result = await Effect.runPromise(
        Effect.either(
          makeGuardian(
            makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, native),
            diagnostics,
          ).review(request, sourcesOf(new Map(manifest.map((file) => [file.path, source])))),
        ),
      );
      expect(result).toMatchObject(
        repeatUnavailable
          ? { _tag: "Left", left: { code: "TurnLimitExceeded" } }
          : { _tag: "Right", right: { decision: { outcome: "allow" } } },
      );
      // A review that never decides gets its 32 turns and the one final turn.
      expect(requests).toHaveLength(repeatUnavailable ? 33 : 14);
      expect(events.find((event) => event.name === "guardian.started")).toMatchObject({
        details: { details: { manifestFiles: 13 } },
      });
    },
  );

  // A host can require a site name and summary on a site's first publication, even for a tool
  // that never opens the site, such as a parser that only transforms its input. That naming files
  // the tool under the site and is no claim that the tool uses it; a description that promises
  // site behavior the source lacks is still an unsupported claim.
  it("tells the review that host-required site naming is no claim the tool uses the site", async () => {
    const offline = new Map([
      [
        "operation/src/tool.mjs",
        "export const parse = (text) => ({ lines: text.split(/\\n/u) });",
      ],
      [
        "publication/definition.json",
        JSON.stringify({
          name: "parse_receipt_text",
          description: "Split pasted receipt text into lines",
          site: {
            name: "Example Store",
            summary: "An online store that sells synthetic household goods.",
          },
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        }),
      ],
    ]);
    const requests = scripted(() => [message(allow)]);
    await Effect.runPromise(
      makeGuardian(
        makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, native),
      ).review(
        {
          ...pending,
          publication: {
            files: [...offline].map(([path, source]) => ({
              path,
              byteLength: Buffer.byteLength(source),
              published: true,
              current: true,
              owner: path.startsWith("publication/") ? ("host" as const) : ("minter" as const),
            })),
          },
        },
        sourcesOf(offline),
      ),
    );
    const naming =
      "is no unsupported_claim for its site naming alone. The tool's own name, description or a declared variant that promises site behavior the source lacks still is.";
    // A host with its own publication policy composes the same decision policy.
    expect(publicationDecisionPolicy).toContain(naming);
    const policy = policyOf(requests[0]);
    expect(policy).toContain(naming);
    expect(policy).toContain(
      "unsupported_claim with an in-manifest unsupported_claim finding at the overclaiming definition text when the name, description or a declared variant promises what the source does not do,",
    );
  });

  it("keeps a host's own turn limit for a publication review", async () => {
    const requests = scripted((index) => [read(pending.entrypoint, 0, `read_${index}`)]);
    const result = await Effect.runPromise(
      Effect.either(
        makeGuardian(
          makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, {
            ...native,
            specialize: () => ({ maxTurns: 3 }),
          }),
        ).review(pending, sourcesOf(files)),
      ),
    );
    expect(result).toMatchObject({ _tag: "Left", left: { code: "TurnLimitExceeded" } });
    expect(requests).toHaveLength(4);
  });

  it.each([
    { reason: "unsupported_claim", category: "unsupported_claim" },
    { reason: "input_feedback", category: "account_specific_enum" },
    { reason: "source_correction", category: "example_value" },
    { reason: "privacy", category: "safety_default" },
    { reason: "evidence", category: "cart_sign_in" },
  ])(
    "accepts a $reason decision with a $category finding through the reviewer output schema",
    async ({ reason, category }) => {
      const requests = scripted(() => [
        message({
          outcome: "deny",
          reason,
          rationale: "The schema encodes a private account-specific choice",
          findings: [
            { path: "publication/definition.json", byteStart: 0, byteEnd: 1, category, explanation },
          ],
        }),
      ]);
      const result = await Effect.runPromise(
        makeGuardian(
          makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, native),
        ).review(pending, sourcesOf(files)),
      );
      expect(result.decision).toMatchObject({
        outcome: "deny",
        reason,
        findings: [{ path: "publication/definition.json", category }],
      });
      expect(JSON.stringify(requests[0]?.outputType)).toContain(category);
    },
  );

  it("completes a review whose model reads one chunk past the end of a large file", async () => {
    const source = `export const value = "${"x".repeat(70_000)}";`;
    const path = "operation/src/large.mjs";
    const request: PendingExecution = {
      ...pending,
      entrypoint: path,
      publication: {
        files: [
          {
            path,
            byteLength: Buffer.byteLength(source),
            published: true,
            current: true,
            owner: "minter",
          },
        ],
      },
    };
    const reads = [[0], [65_536, 131_072]];
    const requests = scripted((index) => {
      const offsets = reads[index];
      return offsets === undefined
        ? [message(allow)]
        : offsets.map((offset, at) => read(path, offset, `read_${index}_${at}`));
    });
    const result = await Effect.runPromise(
      Effect.either(
        makeGuardian(
          makeOpenAIReviewer("Synthetic policy {{ tenant_policy_config }}", false, native),
        ).review(request, sourcesOf(new Map([[path, source]]))),
      ),
    );
    expect(result).toMatchObject({ _tag: "Right", right: { decision: { outcome: "allow" } } });
    expect(requests).toHaveLength(3);
  });
});
