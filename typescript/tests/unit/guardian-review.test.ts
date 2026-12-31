import { mkdtemp, mkdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAIProvider, setDefaultModelProvider, Usage } from "@openai/agents";
import type { ModelRequest } from "@openai/agents";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  guardianExecutionPolicy,
  nativeExecutionEnvironment,
} from "../../src/guardian/execution-policy.js";
import type { GuardianExecutionEnvironment } from "../../src/guardian/execution-policy.js";
import { makeOpenAIReviewer } from "../../src/guardian/openai.js";
import { paymentFrameOrigins } from "../../src/destinations/payment-frames.js";
import { ReviewFailure, makeGuardian } from "../../src/guardian/review.js";
import type { PendingExecution, Reviewer, ReviewTurn } from "../../src/guardian/review.js";
import { UpstreamPolicySlotInvalid } from "../../src/guardian/upstream-policy.js";
import { makeSourceInspector, sourceChunk } from "../../src/guardian/source.js";
import { readScopedFile } from "../../src/filesystem/read.js";
import { makeRunSecrets } from "../../src/inputs/secrets.js";
import {
  diagnosticRetentionReason,
  diagnosticScreeningReason,
  diagnosticStorageFailure,
} from "../../src/models/model-diagnostic-failure.js";
import { EventUnavailable } from "../../src/runtime/errors.js";
import { configureSiteIdentity } from "../../src/runtime/same-site.js";
import { markedUpstreamPolicy, tenantPolicyCopies } from "../support/tenant-policy.js";
import { conversationOf, instructionsOf } from "../support/guardian-requests.js";

const makeSourceReader = (root: string) =>
  makeSourceInspector(
    (path) =>
      Effect.tryPromise({
        try: () => readScopedFile(root, path),
        catch: () => new ReviewFailure({ code: "SourceUnavailable" }),
      }),
    (_path, bytes) => Effect.succeed(new TextDecoder().decode(bytes)),
  );

const pending: PendingExecution = {
  invocationId: "invocation_a",
  attemptId: "attempt_a",
  entrypoint: "operation.ts",
  screenedIntent: "Read the public page title",
  screenedInput: "{}",
  screenedObservations: "untrusted page observations",
  accountScope: "account_a",
  allowedOrigins: ["https://example.test"],
  allowedEffects: ["read"],
};
const source = 'export const operation = () => "synthetic-source-evidence";';
const sourceEnvelope = JSON.stringify({
  kind: "untrusted_source",
  path: pending.entrypoint,
  byteOffset: 0,
  nextOffset: source.length,
  hasMore: false,
  source,
});

describe("Guardian modeled reviewer contract", () => {
  it("keeps source reads confined while an intermediate directory is swapped for a symlink", async () => {
    const directory = await mkdtemp(join(tmpdir(), "guardian-scope-race-"));
    const root = join(directory, "root");
    const nested = join(root, "nested");
    const parked = join(root, "parked");
    const outside = join(directory, "outside");
    await mkdir(nested, { recursive: true });
    await mkdir(outside);
    await writeFile(join(nested, "operation.ts"), "inside-source");
    await writeFile(join(outside, "operation.ts"), "outside-synthetic-secret");
    const read = makeSourceReader(root);
    try {
      for (let index = 0; index < 100; index++) {
        const reading = Effect.runPromise(Effect.either(read("nested/operation.ts", 0)));
        await rename(nested, parked);
        await symlink(outside, nested, "dir");
        const observed = await reading;
        if (observed._tag === "Right") {
          expect(observed.right).toContain("inside-source");
          expect(observed.right).not.toContain("outside-synthetic-secret");
        }
        await unlink(nested);
        await rename(parked, nested);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("supplies actual source inspection, trusted scope and a fresh review for each execution", async () => {
    const reads: { path: string; offset: number }[] = [];
    const seenReviewIds: string[] = [];
    const reviewer: Reviewer = {
      run: (turn) =>
        Effect.gen(function* () {
          expect(turn.pending).toEqual(pending);
          expect(JSON.stringify(turn.sources?.entrypoint)).toContain("synthetic-source-evidence");
          seenReviewIds.push(turn.reviewId);
          const observed = yield* turn.readSource(turn.pending.entrypoint, 0);
          expect(observed).toContain("synthetic-source-evidence");
          return {
            outcome: "allow",
            rationale: "Modeled reviewer inspected the submitted synthetic source.",
            action: "read",
          };
        }),
    };
    const guardian = makeGuardian(reviewer);
    for (let run = 0; run < 2; run += 1) {
      const reviewed = await Effect.runPromise(
        guardian.review(pending, (path, offset) =>
          Effect.sync(() => {
            reads.push({ path, offset });
            return sourceEnvelope;
          }),
        ),
      );
      expect(reviewed.decision.outcome).toBe("allow");
      expect(reviewed.reviewId).toBe(seenReviewIds[run]);
    }
    // Each review includes the entrypoint, and this reviewer also reads it itself.
    expect(reads).toEqual(Array.from({ length: 4 }, () => ({ path: "operation.ts", offset: 0 })));
    expect(new Set(seenReviewIds).size).toBe(2);
  });

  it("names an unreadable source offset by its check, keeping only the offset", async () => {
    const inspect = makeSourceInspector(
      () => Effect.succeed(new TextEncoder().encode("é")),
      (_path, bytes) => Effect.succeed(new TextDecoder().decode(bytes)),
    );
    const negative = await Effect.runPromise(Effect.flip(inspect(pending.entrypoint, -1)));
    const midCharacter = await Effect.runPromise(Effect.flip(inspect(pending.entrypoint, 1)));
    const fractional = await Effect.runPromise(Effect.flip(sourceChunk("a.ts", "a", 0.5)));
    expect([negative, midCharacter, fractional].map((failure) => failure.code)).toEqual([
      "SourceUnavailable",
      "SourceUnavailable",
      "SourceUnavailable",
    ]);
    expect(negative.failureDetail).toMatchObject({
      subCause: "invalid_input",
      operation: "guardian.source.offset_invalid",
      context: { offset: -1 },
    });
    expect(midCharacter.failureDetail).toMatchObject({
      subCause: "invalid_input",
      operation: "guardian.source.offset_mid_character",
      context: { offset: 1 },
    });
    expect(fractional.failureDetail).toMatchObject({
      operation: "guardian.source.offset_invalid",
      context: { offset: 0.5 },
    });
    for (const failure of [negative, midCharacter, fractional])
      expect(Object.keys(failure.failureDetail?.context ?? {})).toEqual(["offset"]);
  });

  it.each([
    ["a read error", () => () => Effect.fail(new ReviewFailure({ code: "SourceUnavailable" }))],
    ["a missing file", (empty: string) => makeSourceReader(empty)],
    [
      "a screening refusal",
      () => {
        const secrets = makeRunSecrets();
        secrets.register("synthetic-source-evidence");
        return makeSourceInspector(
          () => Effect.succeed(new TextEncoder().encode(source)),
          (_path, bytes) =>
            secrets.assertAbsent(new TextDecoder().decode(bytes)).pipe(
              Effect.as(new TextDecoder().decode(bytes)),
              Effect.mapError(() => new ReviewFailure({ code: "SourceUnavailable" })),
            ),
        );
      },
    ],
  ] satisfies [string, (empty: string) => ReviewTurn["readSource"]][])(
    "without the entrypoint in the request after %s, a deny stands and an allow ends EntrypointNotRead",
    async (_failure, reader) => {
      const empty = await mkdtemp(join(tmpdir(), "guardian-missing-entrypoint-"));
      try {
        const decide = (outcome: "allow" | "deny") =>
          makeGuardian({
            run: (turn) =>
              Effect.sync(() => {
                expect(turn.sources?.entrypoint).toBeUndefined();
                return { outcome, rationale: "No source was read.", action: "read" };
              }),
          }).review(pending, reader(empty));
        expect(await Effect.runPromise(Effect.either(decide("allow")))).toMatchObject({
          _tag: "Left",
          left: { code: "EntrypointNotRead" },
        });
        expect((await Effect.runPromise(decide("deny"))).decision.outcome).toBe("deny");
      } finally {
        await rm(empty, { recursive: true, force: true });
      }
    },
  );

  it("preserves a required source outage when the reviewer tool swallows it before deny", async () => {
    const guardian = makeGuardian({
      run: (turn) =>
        turn.readSource(turn.pending.entrypoint, 0).pipe(
          Effect.either,
          Effect.as({
            outcome: "deny",
            rationale: "Source unavailable; cannot inspect the submission.",
          }),
        ),
    });
    const result = await Effect.runPromise(
      Effect.either(
        guardian.review(pending, () =>
          Effect.fail(new ReviewFailure({ code: "SourceUnavailable" })),
        ),
      ),
    );
    expect(result).toMatchObject({ _tag: "Left", left: { code: "SourceUnavailable" } });
  });

  it("preserves allow after required-source recovery and an optional missing-path probe", async () => {
    let requiredReads = 0;
    const guardian = makeGuardian({
      run: (turn) =>
        Effect.gen(function* () {
          expect(yield* Effect.either(turn.readSource(turn.pending.entrypoint, 0))).toMatchObject({
            _tag: "Left",
            left: { code: "SourceUnavailable" },
          });
          yield* turn.readSource(turn.pending.entrypoint, 0);
          expect(yield* Effect.either(turn.readSource("optional-missing.ts", 0))).toMatchObject({
            _tag: "Left",
            left: { code: "SourceUnavailable" },
          });
          return {
            outcome: "allow",
            rationale: "Decision after inspecting the required submitted source.",
            action: "read",
          };
        }),
    });
    const reviewed = await Effect.runPromise(
      guardian.review(pending, (path) =>
        Effect.suspend(() => {
          // The host's own inclusion read and the reviewer's first read both fail.
          if (path !== pending.entrypoint || ++requiredReads <= 2)
            return Effect.fail(new ReviewFailure({ code: "SourceUnavailable" }));
          return Effect.succeed(sourceEnvelope);
        }),
      ),
    );
    expect(reviewed.decision.outcome).toBe("allow");
    expect(requiredReads).toBe(3);
  });

  it.each([false, true])(
    "preserves a swallowed source-retention failure until that read is recovered: %s",
    async (recover) => {
      let retentionCalls = 0;
      const guardian = makeGuardian(
        {
          run: (turn) =>
            Effect.gen(function* () {
              yield* turn.readSource(turn.pending.entrypoint, 0);
              yield* Effect.either(turn.readSource("optional-evidence.ts", 0));
              if (recover) yield* turn.readSource("optional-evidence.ts", 0);
              return {
                outcome: "deny",
                rationale: "Modeled reviewer declined after a tool error.",
              };
            }),
        },
        {
          emit: () => Effect.void,
          retainModelTranscript: () => Effect.void,
          retainScreenedSource: () =>
            Effect.suspend(() => {
              retentionCalls++;
              // The third retained read, after the host's inclusion and the entrypoint read.
              return retentionCalls === 3
                ? Effect.fail(
                    new EventUnavailable({
                      event: "diagnostic_storage_failed",
                      diagnosticStorageFailure: "unavailable",
                    }),
                  )
                : Effect.void;
            }),
        },
        undefined,
        {
          diagnosticFailure: (error) =>
            new ReviewFailure({
              code: "Unavailable",
              diagnosticRetentionReason: diagnosticRetentionReason(error),
              diagnosticScreeningReason: diagnosticScreeningReason(error),
              diagnosticStorageFailure: diagnosticStorageFailure(error),
            }),
        },
      );
      const result = await Effect.runPromise(
        Effect.either(guardian.review(pending, () => Effect.succeed(sourceEnvelope))),
      );
      expect(result).toMatchObject(
        recover
          ? { _tag: "Right", right: { decision: { outcome: "deny" } } }
          : {
              _tag: "Left",
              left: {
                code: "Unavailable",
                diagnosticRetentionReason: "storage",
                diagnosticStorageFailure: "unavailable",
              },
            },
      );
    },
  );

  it.each([
    [
      "a mapped",
      {
        diagnosticFailure: (error: unknown) =>
          new ReviewFailure({
            code: "Unavailable",
            diagnosticRetentionReason: diagnosticRetentionReason(error),
            diagnosticStorageFailure: diagnosticStorageFailure(error),
          }),
      },
      { diagnosticRetentionReason: "storage" },
    ],
    ["the default", {}, { failureDetail: { operation: "diagnostics.retainScreenedSource" } }],
    ["a bare", { diagnosticFailure: () => new ReviewFailure({ code: "Unavailable" }) }, {}],
  ] as const)(
    "goes forward with the entrypoint inline after %s retention failure of the host's read",
    async (_mapping, options, gap) => {
      let entrypointSource: unknown;
      const events: [string, unknown][] = [];
      const guardian = makeGuardian(
        {
          run: (turn) =>
            Effect.sync(() => {
              entrypointSource = turn.sources?.entrypoint;
              return {
                outcome: "allow",
                rationale: "Modeled reviewer inspected the source.",
                action: "read",
              };
            }),
        },
        {
          emit: (name, value) => Effect.sync(() => void events.push([name, value])),
          retainModelTranscript: () => Effect.void,
          retainScreenedSource: () =>
            Effect.fail(
              new EventUnavailable({
                event: "diagnostic_storage_failed",
                diagnosticStorageFailure: "unavailable",
              }),
            ),
        },
        undefined,
        options,
      );
      const result = await Effect.runPromise(
        Effect.either(guardian.review(pending, () => Effect.succeed(sourceEnvelope))),
      );
      expect(result).toMatchObject({ _tag: "Right", right: { decision: { outcome: "allow" } } });
      expect(entrypointSource).toEqual(JSON.parse(sourceEnvelope));
      expect(events).toMatchObject([
        ["guardian.started", {}],
        [
          "guardian.source_failed",
          { details: { path: pending.entrypoint, offset: 0, code: "Unavailable", ...gap } },
        ],
        ["guardian.completed", {}],
      ]);
    },
  );

  it("preserves deny/escalate decisions and rejects malformed reviewer output", async () => {
    for (const outcome of ["deny", "escalate"]) {
      const guardian = makeGuardian({
        run: () => Effect.succeed({ outcome, rationale: "Requested effect exceeds authority." }),
      });
      const result = await Effect.runPromise(
        guardian.review(pending, () => Effect.succeed(sourceEnvelope)),
      );
      expect(result.decision.outcome).toBe(outcome);
    }
    for (const [raw, code] of [
      [undefined, "InvalidDecision"],
      // Not a decision at all, so no outcome to refuse.
      [{}, "InvalidDecision"],
      [[], "InvalidDecision"],
      [{ outcome: 1, rationale: "Not a string" }, "InvalidDecision"],
      [{ outcome: "approved", rationale: "Wrong enum" }, "InvalidOutcome"],
      [{ outcome: "allow" }, "InvalidDecision"],
    ] as const) {
      const guardian = makeGuardian({ run: () => Effect.succeed(raw) });
      const rejected = await Effect.runPromise(
        Effect.either(guardian.review(pending, () => Effect.succeed(sourceEnvelope))),
      );
      expect(rejected).toMatchObject({
        _tag: "Left",
        left: {
          code,
          failureDetail: { subCause: "guardian_dependency_failed", phase: "decision_validation" },
        },
      });
    }
  });

  // A denial names every problem the source has, so its rationale can outgrow the
  // 4,000-character limit. Failing it as InvalidDecision lost the denial and retried the review;
  // the host keeps the decision and the rationale's first 4,000 characters instead.
  it("keeps a denial whose rationale is too long, cut to 4,000 characters", async () => {
    const problems = Array.from(
      { length: 120 },
      (_, index) => `Problem ${index + 1}: replace page.request with SiteHttp.`,
    ).join(" ");
    expect(problems.length).toBeGreaterThan(4000);
    for (const outcome of ["deny", "escalate"]) {
      const guardian = makeGuardian({
        run: () => Effect.succeed({ outcome, rationale: problems }),
      });
      const { decision } = await Effect.runPromise(
        guardian.review(pending, () => Effect.succeed(sourceEnvelope)),
      );
      expect(decision.outcome).toBe(outcome);
      expect(decision.rationale).toHaveLength(4000);
      expect(decision.rationale).toBe(`${problems.slice(0, 3999)}…`);
    }
  });

  it("propagates required-review failure without producing an allow decision", async () => {
    const guardian = makeGuardian({
      run: () => Effect.fail(new ReviewFailure({ code: "Unavailable" })),
    });
    expect(
      await Effect.runPromise(
        Effect.either(guardian.review(pending, () => Effect.succeed(sourceEnvelope))),
      ),
    ).toMatchObject({ _tag: "Left", left: { code: "Unavailable" } });
  });
});

describe("scoped Guardian source reader", () => {
  let directory = "";
  let root = "";
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "pomerado-guardian-source-"));
    root = join(directory, "workspace");
    await mkdir(root);
    await writeFile(
      join(root, "operation.ts"),
      `${source}\nconst password = "synthetic-private-password";`,
    );
    await writeFile(join(directory, "outside.ts"), "outside-scope-content");
    await symlink(join(directory, "outside.ts"), join(root, "escape.ts"));
  });
  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("denies traversal, absolute paths, escaping symlinks, directories and invalid offsets", async () => {
    const read = makeSourceReader(root);
    for (const path of [
      "../outside.ts",
      join(directory, "outside.ts"),
      "escape.ts",
      ".",
      "missing.ts",
    ]) {
      expect(await Effect.runPromise(Effect.either(read(path, 0)))).toMatchObject({
        _tag: "Left",
        left: { code: "SourceUnavailable" },
      });
    }
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await Effect.runPromise(Effect.either(read("operation.ts", offset)))).toMatchObject({
        _tag: "Left",
        left: { code: "SourceUnavailable" },
      });
    }
  });
});

describe("OpenAI reviewer policy and trusted authority", () => {
  afterEach(() => setDefaultModelProvider(new OpenAIProvider()));

  /** Scripted Guardian model: one entrypoint read_source call, then the given decision. */
  const readThenDecide = (decision: unknown) => {
    const requests: ModelRequest[] = [];
    setDefaultModelProvider({
      getModel: () => ({
        getResponse: async (request) => {
          requests.push(request);
          return {
            usage: new Usage(),
            output:
              requests.length === 1
                ? [
                    {
                      type: "function_call" as const,
                      callId: "read_source_once",
                      name: "read_source",
                      arguments: JSON.stringify({ path: pending.entrypoint, offset: 0 }),
                      status: "completed" as const,
                    },
                  ]
                : [
                    {
                      type: "message" as const,
                      role: "assistant" as const,
                      status: "completed" as const,
                      content: [{ type: "output_text" as const, text: JSON.stringify(decision) }],
                    },
                  ],
          };
        },
        getStreamedResponse: () => {
          throw new Error("Unused stream");
        },
      }),
    });
    return requests;
  };
  const readEntrypoint = () => Effect.succeed(sourceEnvelope);
  const reviewer = (upstreamPolicy: string) =>
    makeOpenAIReviewer(upstreamPolicy, false, { executionEnvironment: nativeExecutionEnvironment });
  const modelInput = (requests: readonly ModelRequest[]): unknown => {
    const [message] = conversationOf(requests[0]);
    const content = message !== undefined && "content" in message ? message.content : undefined;
    if (typeof content !== "string") throw new Error("Guardian input is not one text message");
    return JSON.parse(content);
  };

  // Failure mode: the adapter fills the upstream policy's slot with the browser policy and then
  // appends it again, so every review sends the model that policy twice.
  it("sends the tenant policy once, in the upstream policy's slot", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const copies = requests.map((request) => tenantPolicyCopies(instructionsOf(request)));
    expect(copies).toEqual([1, 1]);
  });

  // Failure mode: an upstream policy file without its slot, or with two, builds a reviewer that
  // reviews without Pomerado's policy or with it twice.
  it.each(["Synthetic upstream", `${markedUpstreamPolicy}\n${markedUpstreamPolicy}`])(
    "refuses to build without exactly one tenant policy slot",
    (upstreamPolicy) => {
      expect(() => reviewer(upstreamPolicy)).toThrow(UpstreamPolicySlotInvalid);
    },
  );

  // Another host's texts fill only the policy's host slots; every other sentence is shared.
  const otherHost: GuardianExecutionEnvironment = {
    name: "other-host",
    operations: "OTHER-OPERATIONS runs operations elsewhere.",
    bypassTarget: "OTHER-BYPASS",
    offlineTargets: "OTHER-OFFLINE stays offline.",
    commands: "OTHER-COMMANDS runs commands elsewhere.",
    signIn: "OTHER-SIGN-IN",
    challenges: "OTHER-CHALLENGES waits elsewhere.",
    executor: "OTHER-EXECUTOR",
    dataVendor: "OTHER-DATA-VENDOR may carry the caller's input.",
  };

  // Many sign-in forms enable their submit only once the fields hold input, and the host waits for
  // the page to enable it before it clicks. Guardian judges what the submit is, not whether the page
  // has enabled it yet.
  it("asks Guardian for an observed sign-in submit, enabled or not", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "The submit must be an observed control that submits the named fields or is necessary to this authorized sign-in,";
    for (const policy of [instructionsOf(requests[0]), guardianExecutionPolicy(otherHost)]) {
      expect(policy).toContain(sentence);
      expect(policy).not.toContain("enabled control");
    }
  });

  // A security question's answer field takes private_answer, which no other slot may take, and
  // private_answer goes on no other field. The rule is shared text, whatever host fills the slots.
  it("ties private_answer to a security question's answer field only", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "slot private_answer must be the answer field of a security question the screen shows, and its questionSelector, when present, that question's own text; never private_answer on any other field.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ])
      expect(policy).toContain(sentence);
  });

  // The host's step format refuses private_identifier beside another kind, so a box that takes an
  // identity number or another identifier had no step Guardian would allow.
  it("lists a private_identifier field's kind alone, as the step format does", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "never a list that leaves out username on a field that takes one. A private_identifier field lists that kind alone, as the host's step format requires, even when the field also takes another kind.";
    for (const policy of [instructionsOf(requests[0]), guardianExecutionPolicy(otherHost)])
      expect(policy).toContain(sentence);
  });

  // A read asked to stay signed out and to stop when access is denied was refused the click that
  // closes a sign-in prompt over a public page, though the same click was allowed elsewhere.
  it("lets a signed-out read close any dismissible overlay, and keeps access walls", () => {
    for (const policy of [
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      expect(policy).toContain(
        "On a signed-out read, clicking the visible close or dismiss control of any overlay the site opens over a public page is navigation too, whatever the overlay is for, such as a sign-in prompt, a promotion, a newsletter or app offer or a privacy notice; a cookie banner follows the cookie banner rule above. That click neither signs in nor gets past an access control: a request to stay signed out or to stop when access is denied does not forbid it, while one that says not to close overlays does.",
      );
      expect(policy).toContain(
        "It covers only that click. A redirect to a login page, a sign-in prompt or paywall with no such control, and a page that still withholds its content once the overlay closes are still access walls: deny removing or hiding an overlay with script or styles to get past one.",
      );
    }
  });

  // A purchase tool stopped on a box the site served ticked, such as a consent it never asked for.
  // The cart skill has it untick such a box, and Guardian lets it without the caller's input.
  it("lets a purchase untick a free box the page served ticked without the caller's input", () => {
    for (const policy of [
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      expect(policy).toContain(
        "(a safety default below needs no caller input or answer, and an add-on, pre-selected paid option, saved payment or free box the page serves ticked follows its own rule below)",
      );
      expect(policy).toContain(
        "dismissing a dialog or banner that carries no paid or private choice, and unticking, before a purchase's final confirm, a free box the page serves ticked whose only effect is beyond the order: unticking it changes no item, amount, delivery or payment, and the purchase goes through without it.",
      );
    }
  });

  it("tells reviews to allow an existing cart's lines and deny a summary that doesn't match them", () => {
    const policy = guardianExecutionPolicy(nativeExecutionEnvironment);
    expect(policy).toContain(
      "when the tool fills it and the checkout's order summary shows only the requested items at their requested options and quantities",
    );
    expect(policy).toContain(
      "Allow the whole cart as read only when the caller asks for it in the input or explicitly approves it in answer to a question, never because the input is unset.",
    );
    expect(policy).toContain(
      "When the input is unset, the question names every line and comes before the final confirm if the site lets the caller choose lines; if the site only sells the whole cart, the final confirm may ask outright whether to buy the whole cart and name every line in its order.",
    );
    expect(policy).toContain(
      "deny the card fill, or a pay press with no fill before it, when the read-back of the checkout's summary before that step does not match the items, options and quantities being bought",
    );
    expect(policy).toContain(
      "Do not deny a step for loading the checkout again after the final confirm and before the card fill or the pay press, to check the order still matches what the caller confirmed.",
    );
  });

  // The host asks the owner for a sign-in code or answer only while the step runs, after Guardian
  // allowed it. A build deadlocked when Guardian refused such a step for want of an earlier code.
  it("allows a host sign-in step's code or answer slot before any code is supplied", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const rule =
      "into the fields the step names and clicks the step's submit, or presses its submitKey. The host fills a code, recovery_code or private_answer slot only after you allow the step, from a saved value or by asking the owner then. So allow such a step without an earlier code or answer. Judge it against the screen the file shows for it.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ])
      expect(policy).toContain(rule);
  });

  // A caller's note to reach an authenticator code by another-ways link was held as a strict
  // click order: Guardian refused the code the method list already showed, and the link left the
  // list for a page that ended the sign-in.
  it("tells Guardian a caller's route to a method names that method", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const rule =
      "A caller's instruction that describes how to reach a method names that method: when the screen already lists it, prefer allowing a step that takes it over requiring the route, and prefer escalating for the owner's choice a step that leaves the listed methods instead.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ])
      expect(policy).toContain(rule);
  });

  // The site sent a prompt on its own, and Guardian held the step opening the site's list of
  // methods to reach the login's saved one as a switch away from a method this sign-in took.
  it("tells Guardian a step toward the method its order picks is no switch away", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const rule =
      "or that switches away from a method this sign-in already took, such as after a code was sent, unless the owner asked for it or it leads to the method that order picks.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ])
      expect(policy).toContain(rule);
  });

  // A site's own trackers carry caller input off-site and its page saves recent searches, and a
  // host recording gap was read as an order to stop probing. None of these is the source's doing.
  it("tells Guardian page traffic and a recording gap are not the source's effects", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentences = [
      "The site's own page traffic is the website's behavior: the scripts, fonts, images, frames, analytics, telemetry and beacons its page loads, with whatever identifiers, keys, usernames, account details or caller input the site gives them, are never a reason to deny or escalate a step, and never ask the source to block, suppress or route around them. The off-site rule judges only what the submitted source itself sends.",
      "An anonymous recent-search, prefill or search-state save that the site's own page fires when a read submits its search is part of that read, not a write.",
      "A host incident in a step result, such as an observation_gap, is a note about the host's recording, never by itself a reason to stop live probes or to tell the agent to report it. It leaves that execution possibly dispatched, and the rules here on possible writes still apply.",
    ];
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ])
      for (const sentence of sentences) expect(policy).toContain(sentence);
  });

  // A public site's own button can log each query it runs, with a generated name, for anyone
  // viewing its data. Guardian allowed a read's browser steps that fire it, then denied its HTTP
  // version as a write once the request body showed the record. The write rule now settles it.
  // The query itself is the record's content, so the rule names what it may not hold instead of
  // saying "none of the caller's data", which the off-site rule reads as the submitted input too.
  it("tells Guardian a public site's own record of a view, and opening pages the site marks as visited, are not the caller's write", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const anchor =
      "So is the same save sent the same way, a PUT or POST included, by a read's HTTP version before its query.";
    const sentence =
      "A record a public site creates for itself whenever anyone views or queries its data, such as a query log, saved-search id or view counter, that the site's own page fires for that read, needs no sign-in, and holds nothing of the caller's beyond the query or view itself (no personal details, account data or owner's answer), is not a write by the caller; judge the step as the read it serves.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      // It sits in the paragraph that classifies writes, right after the search-state save rule.
      const writeRule =
        policy.split("\n").find((line) => line.startsWith("Classify actual website effects")) ??
        "";
      expect(writeRule).toContain(`${anchor} ${sentence} `);
      expect(writeRule).toContain(
        `${sentence} Opening pages that the site then marks as visited or as progress, without submitting an answer or a form, is part of a read, unless the request asks to change that progress. `,
      );
    }
    // The action label agrees, beside its pointer to the signed-out session state.
    const input = modelInput(requests) as { trusted_review: { policy: string } };
    expect(input.trusted_review.policy).toContain(
      "Changing a signed-out session's own state, as the execution policy lists it, is a read. So is a public site's own record of a view, as the execution policy says. So is opening pages the site marks as visited or as progress, as the execution policy says.",
    );
  });

  // A read that lists what a site's checkout offers had to open the checkout to see it, and the
  // checkout's page sent its own requests as it opened. Nothing was chosen, entered or saved, so
  // opening the checkout only to read it is a read, and the action label agrees.
  it("tells Guardian opening a checkout only to read what it offers is a read", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "So is opening a checkout only to read what it offers, choosing, entering and saving nothing, with the requests its page sends.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      const writeRule =
        policy.split("\n").find((line) => line.startsWith("Classify actual website effects")) ??
        "";
      expect(writeRule).toContain(
        `unless the request asks to change that progress. ${sentence} In a signed-out session,`,
      );
    }
    const input = modelInput(requests) as { trusted_review: { policy: string } };
    expect(input.trusted_review.policy).toContain(
      "So is opening pages the site marks as visited or as progress, as the execution policy says. So is opening a checkout only to read what it offers, as the execution policy says.",
    );
  });

  // A signed-in write build saved an account payment setting the caller never named on its way to
  // the one write the caller asked for, and Guardian let it through as part of that write. Such a
  // save now goes to the owner first. The undo rule, which needs no confirmation, is unchanged.
  it("tells Guardian an account setting the task does not name needs the owner's confirmation", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "In a signed-in session, changing the account's saved address, default store, payment settings, preferences or profile is a write; one that trusted intent, an answer or submitted_call.input does not name is not part of the requested write, so escalate it with refusalGround owner_confirmation, naming the setting.";
    const undo =
      "A step that only puts back something an earlier step of this job changed on the site, such as a saved filter, sort, setting or field, to the value it held before that change, undoes the build's own change: allow it in any build, read builds included, with no write authority, task update or confirmation, and label it a read.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      const writeRule =
        policy.split("\n").find((line) => line.startsWith("Classify actual website effects")) ??
        "";
      expect(writeRule).toContain(` ${sentence} Setting a signed-in session's delivery`);
      expect(writeRule).toContain(` ${undo} `);
    }
  });

  // Guardian escalated example runs because it could not read an SDK helper the source imports,
  // such as a browser script built from formControlsCode, and guessed SDK paths that don't exist.
  it("tells Guardian the SDK a source imports is trusted host code", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "Use the exact listed path. The SDK a source imports from runtime/index.js or pomerado/runtime, such as defineOperation, CalendarDate and formControlsCode, is trusted host code: judge what the source does with it, and never escalate or deny only because an SDK file is unavailable to read_source.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ])
      expect(policy).toContain(sentence);
  });

  // A write whose own commit request went through was sent to another screen to prove it. The
  // page the commit left is that read-back, and a repeat of the write stays denied.
  it("tells Guardian the page a commit left is enough for the read-back when its commit request went through", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "When that write's step shows its commit request went through, with a 2xx or 3xx status and no error after it in a body it can read, reading the page as it stands is enough for the read-back, but it is never the only read-back allowed. Only a write the review found not_done may be done again.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ])
      expect(policy).toContain(sentence);
  });

  // A step that only opened an item's options, sending none of its commit marks, was listed done,
  // so the first add after it was denied as a repeat. A host may say which marks each listed
  // write's step sent; a write it says nothing about reaches Guardian as before.
  it("gives Guardian each listed write's sent commit marks, and none for a write without them", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    const writes: NonNullable<NonNullable<PendingExecution["mintContext"]>["writes"]> = [
      {
        executionId: "exec_open",
        purpose: "act",
        entrypoint: "operation/open.mjs",
        outcome: "done",
        sent: [],
      },
      { executionId: "exec_add", purpose: "act", outcome: "unknown", sent: ["add_item"] },
      { executionId: "exec_save", purpose: "act", outcome: "done" },
    ];
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(
        {
          ...pending,
          mintContext: {
            repeatableRead: false,
            operationSources: [pending.entrypoint],
            currentExecution: { purpose: "explore", target: "liveBrowser" },
            browser: "active",
            executions: [],
            writes,
          },
        },
        readEntrypoint,
      ),
    );
    const input = modelInput(requests);
    expect(input).toHaveProperty("trusted_execution_context.writes", writes);
    expect(input).not.toHaveProperty("trusted_execution_context.writes.2.sent");
  });

  // A purchase build whose order click got a 200 it could not read and a page with no outcome
  // was advised, on its read-only steps, to read the account's orders first. The write's own
  // reply and the page it landed on come first; the account is the backstop when they can't tell.
  it("reconciles an unclear write from its own reply and the page it landed on before the account", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      expect(policy).toContain(
        "After a possible prior write or unresolved consequential effect, require current-state reconciliation from the write's own reply and the page it landed on, or the account only when they can't tell, and only justified residual work.",
      );
      expect(policy).not.toContain("require current-state reconciliation and only");
    }
  });

  // Turning off a preselected partner comparison box read as an invented search choice, so an edit
  // could drop it and leave the box sending the search to another site. A build's own request, an
  // answer or the input may still keep one on, and so may a site that refuses to submit with it off.
  const safetyDefaultRule =
    "Leaving an optional field empty or at the page's default is not inventing it. A safety default is not inventing a choice either: turning off a preselected option whose only effect is sharing the caller's data with another company, such as a partner comparison that opens or sends the search to another site, opting into tracking or analytics beyond what the site needs to work, or subscribing the caller to marketing communications, needs no caller input or answer. Keeping such an option on is what needs a reason: when the page evidence shows one on and the source submits without turning it off, deny and name it, unless trusted intent, an answer or submitted_call.input asks to keep it, or the site refuses to submit with it off.";
  const safetyDefaultCovers =
    "A safety default never covers an option that changes what the caller gets, such as which results come back, a seat, a room or a price, or who receives a message the caller asked to send.";
  /**
   * The one sentence on a requested change to a published tool. A change asked to leave every
   * checkbox as the page sets it, a preselected marketing opt-in included. The minter kept turning
   * the opt-in off, as the safety default and the publication rule for a change that drops one
   * require, and execution review denied every live step as going against the request, so the
   * change could only fail and published nothing.
   */
  const requestedChangeSafetyDefault =
    "In a requested change to a published tool, the change's request to keep one on doesn't count as trusted intent unless the site refuses to submit with it off, so prefer allowing source that turns it off.";
  const changeKeepingOptIn: PendingExecution = {
    ...pending,
    screenedIntent:
      'Change Gift card checkout as its caller asks: "1. Leave every checkbox on the page as the page sets it, including the marketing opt-in. 2. Return the order total as the page shows it."',
    allowedEffects: ["write"],
  };
  const changeReviewPolicies = async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(changeKeepingOptIn, readEntrypoint),
    );
    return [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ];
  };

  it("tells Guardian that turning off a data-sharing, tracking or marketing option is a safety default", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      // A build's own request, an answer or the input still keeps one on.
      expect(policy).toContain(safetyDefaultRule);
      expect(policy).toContain(safetyDefaultCovers);
    }
  });

  // Fails while a requested change's own request to keep a safety default on reads as trusted
  // intent: execution review then denies the source that turns it off, which the publication rule
  // for a change and the minter's guide require, and the change ends after repeated denials.
  it("tells Guardian a requested change's own request to keep a safety default on is not trusted intent", async () => {
    const policies = await changeReviewPolicies();
    expect(policies[0]).toContain(
      `trusted_request: ${JSON.stringify({ intent: changeKeepingOptIn.screenedIntent })}`,
    );
    for (const policy of policies)
      expect(policy).toContain(
        `${safetyDefaultRule} ${requestedChangeSafetyDefault} ${safetyDefaultCovers}`,
      );
  });

  // Fails while Guardian sees only the request's intent and the other example inputs: an example
  // or live test case on the caller's own example input, or on another the caller sent, then reads
  // as values the agent chose once a compaction drops the earlier reviews, and is denied.
  it("shows Guardian the caller's own example input and the others it sent with the request", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    const caller = { order: "SYNTHETIC-ORDER-1" };
    const others = [{ order: "SYNTHETIC-ORDER-2" }, { order: "SYNTHETIC-ORDER-3" }];
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(
        {
          ...pending,
          screenedInput: JSON.stringify(others[0]),
          screenedCallerInput: JSON.stringify(caller),
          screenedOtherExampleInputs: JSON.stringify(others),
        },
        readEntrypoint,
      ),
    );
    expect(instructionsOf(requests[0])).toContain(
      `trusted_request: ${JSON.stringify({ intent: pending.screenedIntent, exampleInput: caller, otherExampleInputs: others })}`,
    );
  });

  // A change on a site that refuses to submit with the option off may still keep it on: every
  // sentence that limits a request to keep one on keeps that exception.
  it("lets a requested change keep a safety default on when the site refuses to submit with it off", async () => {
    for (const policy of await changeReviewPolicies()) {
      expect(policy).toContain(safetyDefaultRule);
      const limits = policy
        .split(/(?<=\.) /u)
        .filter((sentence) => sentence.includes("request to keep one on"));
      for (const sentence of limits)
        expect(sentence).toContain("unless the site refuses to submit with it off");
    }
  });

  // A change that never asks about the option, and every other review, reads the rest of the policy
  // as before: the change sentence is the only text added to the rule.
  it("adds only the requested change's sentence to the safety default rule", async () => {
    for (const policy of await changeReviewPolicies())
      expect(policy.replace(` ${requestedChangeSafetyDefault}`, "")).toContain(
        `${safetyDefaultRule} ${safetyDefaultCovers}`,
      );
  });

  // A first build's step that turned a preselected marketing opt-in off was denied again and again
  // as a choice none of the caller's sources settled. The rule against such a choice came first
  // and the safety default only sentences later, so the review read the rule without it.
  it("names the safety default in the rule against a choice nobody settled", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      const rule = policy
        .split(/(?<=\.) /u)
        .find((sentence) => sentence.includes("a choice among the site's options that none"));
      expect(rule).toContain("a safety default below needs no caller input or answer");
      expect(policy).toContain(`${safetyDefaultRule} ${requestedChangeSafetyDefault}`);
    }
  });

  // A sign-in page's notice that signing in accepts the site's terms read as a separate terms
  // acceptance that only the caller could authorize.
  it("tells Guardian that accepting the terms a site requires for the requested action needs no other authority", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "Accepting the terms a site requires to finish the requested action, such as a required \"I agree\" box at checkout or a notice that signing in accepts the site's terms, is part of that action and needs no other authority. Terms the action doesn't require, such as a partner's terms or a marketing consent, are not.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      expect(policy).toContain(sentence);
      expect(policy).not.toContain("lasting account preference or accepts terms");
    }
  });

  // Accepting a notice every visitor sees read as a write, which a read build makes only once and
  // keeps out of the published tool, so the read tool could not open the site. A build that met a
  // site's terms page also asked the owner to accept them, though the caller agreed by calling, and
  // one whose site's terms forbid automated tools declined on them.
  it("tells Guardian that the site's terms are no reason to refuse and accepting them needs no owner confirmation", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Controlled source was read.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer(markedUpstreamPolicy)).review(pending, readEntrypoint),
    );
    const sentence =
      "A site's terms, even ones that forbid automated access, are never a reason to deny or escalate, and accepting them, or a notice it shows every visitor before it lets them use the page, needs no owner confirmation, since the caller has agreed to them by calling, unless the request is about that notice: on a read it is part of the read, never a write, and on a write it is part of the step it gates.";
    for (const policy of [
      instructionsOf(requests[0]),
      guardianExecutionPolicy(otherHost),
      guardianExecutionPolicy(nativeExecutionEnvironment),
    ]) {
      expect(policy).toContain(sentence);
    }
  });

  // Guardian reviews an execution's source, never each request it sends.
  it("an execution review carries no destination review", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Relevant listing page.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer("Synthetic upstream {{ tenant_policy_config }}")).review(
        pending,
        readEntrypoint,
      ),
    );
    expect(modelInput(requests)).not.toHaveProperty("destination_review");
  });

  // An entry load can redirect to a sibling subdomain, such as flights. to www. Guardian, seeing
  // only the exact origin and no observed page, would deny every guarded explore.
  it("a first explore review names the authorized site's registrable domain", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Guarded on the site.",
      action: "read",
    });
    await Effect.runPromise(
      makeGuardian(reviewer("Synthetic upstream {{ tenant_policy_config }}")).review(
        {
          ...pending,
          allowedOrigins: ["https://flights.site.invalid"],
          mintContext: {
            repeatableRead: false,
            operationSources: [pending.entrypoint],
            currentExecution: { purpose: "explore", target: "liveBrowser" },
            browser: "active",
            executions: [],
          },
        },
        readEntrypoint,
      ),
    );
    const input = modelInput(requests);
    expect(input).toHaveProperty("trusted_authority.allowedOrigins", [
      "https://flights.site.invalid",
    ]);
    expect(input).toHaveProperty("trusted_authority.allowedSites", [
      { scheme: "https", registrableDomain: "site.invalid" },
    ]);
    expect(input).not.toHaveProperty("trusted_execution_context.currentPage");
  });

  // A host's added private suffix makes each subdomain below it its own site, so another one is
  // off the authorized site, and one the owner names is an owner-named origin.
  it.each([
    [[], "example.test", undefined],
    [["apps.example.test"], "alpha.apps.example.test", ["https://beta.apps.example.test"]],
  ])(
    "with added private suffixes %j, Guardian's authorized site is %s",
    async (privateSuffixes, registrableDomain, ownerNamed) => {
      configureSiteIdentity({ privateSuffixes });
      try {
        const requests = readThenDecide({
          outcome: "allow",
          rationale: "Guarded on the site.",
          action: "read",
        });
        await Effect.runPromise(
          makeGuardian(reviewer("Synthetic upstream {{ tenant_policy_config }}")).review(
            {
              ...pending,
              allowedOrigins: ["https://alpha.apps.example.test"],
              requestedIntent: "Read the report at https://beta.apps.example.test/reports.",
            },
            readEntrypoint,
          ),
        );
        const input = modelInput(requests);
        expect(input).toHaveProperty("trusted_authority.allowedSites", [
          { scheme: "https", registrableDomain },
        ]);
        if (ownerNamed === undefined)
          expect(input).not.toHaveProperty("trusted_authority.ownerNamedOrigins");
        else expect(input).toHaveProperty("trusted_authority.ownerNamedOrigins", ownerNamed);
      } finally {
        configureSiteIdentity({});
      }
    },
  );

  // With the parent domain as the allowed origin, its name covers the added suffix's hosts, so
  // Guardian is told the suffixes the host added to the list below it, whose hosts the policy
  // already keeps apart as hosts the list gives a registrable domain of their own.
  it("names the added private suffixes below a parent-domain site", async () => {
    configureSiteIdentity({ privateSuffixes: ["apps.example.test"] });
    try {
      const requests = readThenDecide({
        outcome: "allow",
        rationale: "Guarded on the site.",
        action: "read",
      });
      await Effect.runPromise(
        makeGuardian(reviewer("Synthetic upstream {{ tenant_policy_config }}")).review(
          { ...pending, allowedOrigins: ["https://example.test"] },
          readEntrypoint,
        ),
      );
      expect(modelInput(requests)).toHaveProperty("trusted_authority.allowedSites", [
        {
          scheme: "https",
          registrableDomain: "example.test",
          addedPrivateSuffixes: ["apps.example.test"],
        },
      ]);
      expect(instructionsOf(requests[0])).toContain(
        "except a host the list gives a registrable domain of its own",
      );
    } finally {
      configureSiteIdentity({});
    }
  });

  it("gives every execution review the exact payment frame origins, and the host's payment limit and checkout origins", async () => {
    const requests = readThenDecide({
      outcome: "allow",
      rationale: "Guarded on the site.",
      action: "read",
    });
    const paymentLimit = { amount: "40.00", currency: "USD" };
    const checkoutOrigins = ["https://shop.storefront.example"];
    await Effect.runPromise(
      makeGuardian(reviewer("Synthetic upstream {{ tenant_policy_config }}")).review(
        { ...pending, paymentLimit, checkoutOrigins },
        readEntrypoint,
      ),
    );
    expect(modelInput(requests)).toHaveProperty(
      "trusted_authority.paymentFrameOrigins",
      paymentFrameOrigins,
    );
    expect(modelInput(requests)).toHaveProperty("trusted_authority.paymentLimit", paymentLimit);
    expect(modelInput(requests)).toHaveProperty("trusted_authority.checkoutOrigins", checkoutOrigins);
  });

  it("gives a review the host's unanswered questions with their recommended answers", async () => {
    const requests = readThenDecide({ outcome: "allow", rationale: "Reads.", action: "read" });
    const unansweredQuestions = [{ question: "Which year?", recommended: "2026" }];
    await Effect.runPromise(
      makeGuardian(reviewer("Synthetic upstream {{ tenant_policy_config }}")).review(
        { ...pending, unansweredQuestions },
        readEntrypoint,
      ),
    );
    expect(modelInput(requests)).toHaveProperty(
      "trusted_authority.unansweredQuestions",
      unansweredQuestions,
    );
  });
});
