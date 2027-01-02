import {
  fixtureAllow,
  makeMintContinuationFixture,
  makeMintHarnessFixture,
  portableJobSession,
  readAllow,
} from "../support/mint-fixtures.js";
import { Usage } from "@openai/agents";
import type { ModelRequest, ModelResponse } from "@openai/agents";
import { Deferred, Effect, Either, Fiber, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { writeOutOfAuthority } from "../../src/guardian/review.js";
import { cardReadbackRefusal } from "../../src/mint/card-readback.js";
import {
  type ExecutionEvidence,
  HostRefusalSource,
  MintFailure,
  MintHarnessSnapshot,
} from "../../src/mint/contracts.js";
import { fileHandleRefusal } from "../../src/mint/file-handles.js";
import { fileReadbackRefusal } from "../../src/mint/file-readback.js";
import { makeOpenAIMinter } from "../../src/mint/openai.js";
import { autofillRefusalFailure } from "../../src/mint/sign-in-failure.js";
import { mintSessionSignInFailure, SessionSignInFailed } from "../../src/standalone/session-sign-in.js";
import { validateAnswer } from "../../src/runtime/input-request.js";
import { portableMintProjection } from "../support/portable-mint.js";

/*
 * How an unpublished build ends: each ending carries its own typed reason, so a host can tell the
 * caller what stopped the build instead of reporting a missing publication. Every scenario runs
 * the real minter loop on recorded model responses.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const prose = (text = "I stopped before publication."): ModelResponse => ({
  usage: new Usage({
    requests: 1,
    inputTokens: 2,
    outputTokens: 1,
    totalTokens: 3,
  }),
  output: [
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    },
  ],
});

const intentTools = new Set(["execute", "finish_build", "request_input", "report_blocked"]);

const call = (name: string, input: unknown, id = name): ModelResponse => ({
  usage: new Usage({
    requests: 1,
    inputTokens: 2,
    outputTokens: 1,
    totalTokens: 3,
  }),
  output: [
    {
      type: "function_call",
      name,
      callId: id,
      arguments: JSON.stringify(
        intentTools.has(name) && typeof input === "object" && input !== null && !("intent" in input)
          ? { ...input, intent: `Synthetic ${name} purpose` }
          : input,
      ),
      status: "completed",
    },
  ],
});

const ask = (prompt: string) => ({
  questions: [{ id: "report", type: "text", prompt }],
});

const fixture = makeMintContinuationFixture(cleanups, portableJobSession, makeOpenAIMinter);

/** The owner's choice to stop, as a choice question the minter asks once a needed fact is unknown. */
const stopChoice = {
  questions: [
    {
      id: "next",
      type: "choice",
      prompt: "The form needs a start date the request doesn't give. How should the build go on?",
      options: [
        { id: "stop", label: "Stop here; I don't know it" },
        { id: "wait", label: "I'll find it and answer" },
      ],
    },
  ],
};

it.each([
  { reason: "question_unanswered", refusal: "no_question_unanswered" },
  { reason: "owner_declined", refusal: "owner_not_declined" },
  { reason: "owner_ended", refusal: "owner_not_ended" },
] as const)(
  "refuses $reason with nothing on record, then ends with it once its basis is recorded",
  async ({ reason, refusal }) => {
    const explanation = "The owner's answer is needed to choose the report, so this build stops.";
    const f = await fixture(
      (_request, index) =>
        [
          call("report_blocked", { reason, explanation }, "before"),
          reason === "question_unanswered"
            ? call("request_input", ask("Which report?"))
            : reason === "owner_ended"
              ? call("request_input", stopChoice)
              : call("request_input", {
                  questions: [
                    {
                      id: "proceed",
                      type: "confirm",
                      prompt: "May the tool do this?",
                    },
                  ],
                }),
          call("report_blocked", { reason, explanation }, "after"),
          // A plain no's first report goes back once.
          call("report_blocked", { reason, explanation }, "again"),
        ][index] ?? prose("Stopping."),
      reason === "owner_declined"
        ? {
            askInput: () =>
              Effect.succeed({
                proceed: { type: "confirm", value: { confirmed: false } },
              }),
          }
        : reason === "owner_ended"
          ? {
              askInput: () =>
                Effect.succeed({ next: { type: "choice", value: "stop" } }),
            }
          : {},
    );
    const outcome = await f.run();
    expect(JSON.stringify(f.requests[1]?.input)).toContain(refusal);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason, explanation },
      stopReason: reason,
    });
  },
);

// A new build offers the caller a decline on a private detail its minter asks for, and declining
// ends the build at once as owner_declined, its explanation quoting the question, with no further
// model call.
it("ends a build at once as owner_declined when the caller declines a private detail", async () => {
  const prompt = "The site requires a mobile number to show the record. Which number should it send?";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", {
          questions: [{ id: "mobile", type: "secret", secretKind: "private_text", prompt }],
        }),
      ][index] ?? prose("Stopping."),
    {
      askInput: (asked) =>
        Effect.sync(() =>
          Either.getOrThrow(
            validateAnswer(
              { id: randomUUID(), source: "agent", ...asked },
              { mobile: { declined: true } },
            ),
          ),
        ),
    },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "owner_declined" },
    stopReason: "owner_declined",
  });
  expect(outcome.blocked?.explanation).toContain(prompt);
  expect(f.requests).toHaveLength(1);
});

// The caller's no to a question the tool's own script asked during a step is the owner's no, as a
// no to the minter's own confirm is, so owner_declined stands on it. When the host takes that no as
// the proof of the build's change, the step's result tells the minter to keep its edits and finish,
// and the first owner_declined report, or policy report the host would rename to it, goes back once
// as owner_declined_proof: a minter that ended there lost a change its proof was already in. Only
// the latest step's no counts, and the next report ends the build as before.
it.each([
  { proofs: [false], reason: "owner_declined", sentBack: false },
  { proofs: [false], reason: "policy", sentBack: false },
  { proofs: [true], reason: "owner_declined", sentBack: true },
  { proofs: [true], reason: "policy", sentBack: true },
  { proofs: [true, false], reason: "owner_declined", sentBack: false },
  { proofs: [false, true], reason: "owner_declined", sentBack: true },
] as const)(
  "on the caller's no to the script's own question (proof $proofs), sends $reason back: $sentBack",
  async ({ proofs, reason, sentBack }) => {
    const explanation = "The caller declined the order at the tool's confirm, so this build stops.";
    let executed = 0;
    const f = await fixture(
      (_request, index) =>
        [
          ...proofs.map((_proof, step) =>
            call("execute", { ...pureExample, target: "liveBrowser" }, `example_${step}`),
          ),
          call("report_blocked", { reason, explanation }, "first"),
          call("report_blocked", { reason, explanation }, "second"),
        ][index] ?? prose("Stopping."),
      {
        // Each no is the latest example's, which runs again after one that failed.
        repeatableRead: true,
        reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
          beforeDispatch(readAllow).pipe(
            Effect.as({
              executionId: `execution_declined_${executed}`,
              status: "failed" as const,
              effect: "not_sent" as const,
              observations: { message: "The caller declined the order; nothing was placed." },
              ownerDeclined: { proof: proofs[executed++] ?? false },
            }),
          ),
      },
    );
    const outcome = await f.run();
    const last = proofs.length - 1;
    const result = resultOf(f.requests[last + 1], `example_${last}`);
    if (proofs[last])
      expect(result).toMatchObject({
        instruction:
          "The caller declined at the tool's own confirm, so nothing was placed, and that decline is your change's proof: keep your edits and call finish_build.",
      });
    else expect(result).not.toHaveProperty("instruction");
    if (sentBack) {
      expect(resultOf(f.requests[proofs.length + 1], "first")).toMatchObject({
        status: "blocked_refused",
        reason: "owner_declined_proof",
        instruction: expect.stringMatching(/Keep the edits the no proves.*never place the order/),
      });
      expect(f.requests).toHaveLength(proofs.length + 2);
    } else expect(f.requests).toHaveLength(proofs.length + 1);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "owner_declined", explanation },
      stopReason: "owner_declined",
    });
  },
);

// No answer is no consent: once the owner said no to the minter's own confirm, left a question
// unanswered or declined a login after the proof no, the report ends the build as before. One
// before it, such as a login declined before a guest checkout's confirm, sends the report back,
// and so does that decline heard again by a later sign-in question, which asks nobody.
it.each([
  { steps: ["proof", "ownNo"], reason: "owner_declined", sentBack: false },
  { steps: ["proof", "handBack"], reason: "policy", sentBack: false },
  { steps: ["proof", "loginDeclined"], reason: "owner_declined", sentBack: false },
  { steps: ["loginDeclined", "proof"], reason: "owner_declined", sentBack: true },
  { steps: ["ownNo", "proof"], reason: "owner_declined", sentBack: true },
  { steps: ["loginDeclined", "proof", "loginAsked"], reason: "owner_declined", sentBack: true },
] as const)(
  "after $steps, sends $reason back: $sentBack",
  async ({ steps, reason, sentBack }) => {
    const explanation = "The owner declined, so this build stops.";
    let executed = 0;
    const f = await fixture(
      (_request, index) =>
        [
          ...steps.map((step, at) =>
            step === "proof"
              ? call("execute", { ...pureExample, target: "liveBrowser" }, `step_${at}`)
              : step === "loginDeclined"
                ? call("execute", authenticate, `step_${at}`)
                : call(
                    "request_input",
                    step === "ownNo"
                      ? {
                          questions: [
                            { id: "again", type: "confirm", prompt: "May I run the test again?" },
                          ],
                        }
                      : ask(
                          step === "loginAsked"
                            ? "What is your password?"
                            : "Which order should the test use?",
                        ),
                    `step_${at}`,
                  ),
          ),
          call("report_blocked", { reason, explanation }, "first"),
          call("report_blocked", { reason, explanation }, "second"),
        ][index] ?? prose("Stopping."),
      {
        reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) =>
          submitted.purpose === "authenticate"
            ? Effect.fail(new MintFailure({ code: "Unavailable", loginDeclined: "public_only" }))
            : beforeDispatch(readAllow).pipe(
                Effect.as({
                  executionId: `execution_declined_${executed++}`,
                  status: "failed" as const,
                  effect: "not_sent" as const,
                  observations: { message: "The caller declined the order; nothing was placed." },
                  ownerDeclined: { proof: true },
                }),
              ),
        // Guardian routes a password question to the host's login request.
        reviewQuestion: (candidate) =>
          Effect.succeed(
            JSON.stringify(candidate).includes("password")
              ? { outcome: "authentication" as const, rationale: "Asks for a login." }
              : { outcome: "allow_business" as const, rationale: "Plain." },
          ),
        requestLogin: () => Effect.succeed("public_only" as const),
        // A confirm gets a no; any other question goes unanswered and back to the minter.
        askInput: (request) =>
          request.questions[0]?.type === "confirm"
            ? Effect.succeed({ again: { type: "confirm" as const, value: { confirmed: false } } })
            : Effect.fail(
                new MintFailure({ code: "Unavailable", noResponse: { possibleCommit: false } }),
              ),
      },
    );
    const outcome = await f.run();
    // The question went unanswered and back to the minter, which went on.
    const handedBack = (steps as readonly string[]).indexOf("handBack");
    if (handedBack !== -1)
      expect(resultOf(f.requests[handedBack + 1], `step_${handedBack}`)).toMatchObject({
        status: "no_answer",
      });
    if (sentBack) {
      expect(resultOf(f.requests[steps.length + 1], "first")).toMatchObject({
        status: "blocked_refused",
        reason: "owner_declined_proof",
      });
      expect(f.requests).toHaveLength(steps.length + 2);
    } else expect(f.requests).toHaveLength(steps.length + 1);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "owner_declined", explanation },
      stopReason: "owner_declined",
    });
  },
);

// The shape that lost a write build: the host refused finish_build after the caller's no because
// the code changed since, naming the rerun, and the minter reported owner_declined. The report goes
// back, and the minter reruns to the confirm and publishes the change on that no.
it("sends an owner_declined report on a proof no back, so the rerun it names publishes", async () => {
  let executed = 0;
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...pureExample, target: "liveBrowser" }, "example"),
        call("finish_build", { ...finishBuild, executionId: "execution_declined_0" }, "refused"),
        call(
          "report_blocked",
          { reason: "owner_declined", explanation: "The caller declined the order." },
          "report",
        ),
        call("execute", { ...pureExample, target: "liveBrowser" }, "rerun"),
        call("finish_build", { ...finishBuild, executionId: "execution_declined_1" }, "finish"),
      ][index] ?? prose("Published."),
    {
      repeatableRead: true,
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch(readAllow).pipe(
          Effect.as({
            executionId: `execution_declined_${executed++}`,
            status: "completed" as const,
            effect: "not_sent" as const,
            resultRef: "protected_result",
            observations: { message: "The caller declined the order; nothing was placed." },
            ownerDeclined: { proof: true },
          }),
        ),
      publish: () =>
        published++ === 0
          ? Effect.fail(
              new MintFailure({
                code: "PublicationUnavailable",
                reason: "declined_source_changed" as NonNullable<MintFailure["reason"]>,
                review: {
                  outcome: "deny",
                  rationale: "The code changed after the caller's no: run the example again to it.",
                },
                namesStep: true,
              }),
            )
          : Effect.succeed({ publicationRef: "published_revision", diagnostics: [] }),
    },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests[3], "report")).toMatchObject({ reason: "owner_declined_proof" });
  expect(published).toBe(2);
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({ build: "published" });
});

// A site that offers the task but declines the example's own facts ends under its own reason, with
// the site's reason in the explanation its caller reads, not as a site that lacks the capability.
it("ends a build the site declined for the example's own facts as site_declined", async () => {
  const explanation =
    "The site declined to quote this example applicant because it says they already hold a policy.";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", ask("Which applicant should the example use?")),
        call("report_blocked", { reason: "site_declined", explanation }),
      ][index] ?? prose("Stopping."),
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_declined", explanation },
    stopReason: "site_declined",
  });
});

// A site that declines the request only for now, such as a store closed until it opens, keeps its
// decline temporary and the time the site gave, so a host can tell its caller when to try again.
it("ends a build the site declined for now as a temporary site_declined with its time", async () => {
  const explanation = "Pickup ordering is closed now; the store says it opens at 9 AM.";
  const availableAt = "2099-11-06T09:00:00-05:00";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "site_declined", explanation, temporary: true, availableAt })][
        index
      ] ?? prose("Stopping."),
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_declined", explanation, temporary: true, availableAt },
    stopReason: "site_declined",
  });
});

// The site's time reaches the caller only beside an explanation Guardian allowed, since Guardian
// reviews the two together: a review that never allowed it keeps the decline temporary, with no time.
it("keeps a temporary decline's time only when Guardian allowed its explanation", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", {
          reason: "site_declined",
          explanation: "Pickup ordering is closed now; the store says it opens at 9 AM.",
          temporary: true,
          availableAt: "2099-11-06T09:00:00-05:00",
        }),
      ][index] ?? prose("Stopping."),
    {
      reviewQuestion: () =>
        Effect.fail(new MintFailure({ code: "ReviewUnavailable", modelOutage: "quota_exhausted" })),
    },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({ build: "incomplete", blocked: { reason: "site_declined", temporary: true } });
  expect(outcome).not.toHaveProperty("blocked.explanation");
  expect(outcome).not.toHaveProperty("blocked.availableAt");
});

// Guardian reviews the site's time with the explanation, so a time the evidence doesn't show the
// site stating is reworded before it reaches the caller, and the build goes on.
it("shows Guardian a temporary decline's time beside its explanation", async () => {
  const explanation = "Pickup ordering is closed now.";
  const availableAt = "2099-11-06T09:00:00-05:00";
  const reviewed: string[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", { reason: "site_declined", explanation, temporary: true, availableAt }, "first"),
        call("report_blocked", { reason: "site_declined", explanation, temporary: true }, "second"),
      ][index] ?? prose("Stopping."),
    {
      reviewQuestion: (candidate) =>
        Effect.sync(() => {
          const text = JSON.stringify(candidate);
          reviewed.push(text);
          return text.includes(availableAt)
            ? { outcome: "reword" as const, rationale: "The page states no opening time." }
            : { outcome: "allow_business" as const, rationale: "Plain." };
        }),
    },
  );
  const outcome = await f.run();
  expect(reviewed[0]).toContain(availableAt);
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_declined", explanation, temporary: true },
  });
  expect(outcome).not.toHaveProperty("blocked.availableAt");
});

it.each([
  {
    name: "a temporary time on another reason",
    report: { reason: "site_lacks_capability", availableAt: "2099-11-06T09:00:00-05:00" },
    refusal: "temporary_not_declined",
  },
  {
    name: "a temporary decline on another reason",
    report: { reason: "site_lacks_capability", temporary: true },
    refusal: "temporary_not_declined",
  },
  {
    name: "a time already past",
    report: { reason: "site_declined", temporary: true, availableAt: "2001-01-01T09:00:00Z" },
    refusal: "available_at_past",
  },
])("refuses $name, then ends with the corrected report", async ({ report, refusal }) => {
  const explanation = "Ordering is paused for now.";
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", { ...report, explanation }, "first"),
        call("report_blocked", { reason: "site_declined", explanation, temporary: true }, "second"),
      ][index] ?? prose("Stopping."),
  );
  const outcome = await f.run();
  expect(JSON.stringify(f.requests[1]?.input)).toContain(refusal);
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_declined", explanation, temporary: true },
  });
  expect(outcome).not.toHaveProperty("blocked.availableAt");
});

// A site that is temporarily down for the failing input ends under its own reason, so a host can
// tell its caller to try again later instead of reading it as a site that lacks the capability.
it("ends a build whose site is temporarily down as site_unavailable", async () => {
  const explanation =
    "The site is showing its own maintenance page instead of the search, so nothing can be checked until it is back.";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "site_unavailable", explanation })][index] ??
      prose("Stopping."),
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_unavailable", explanation },
    stopReason: "site_unavailable",
  });
  // The model is offered the reason, with what it covers.
  const offered = JSON.stringify(
    f.requests[0]?.tools.find((tool) => "name" in tool && tool.name === "report_blocked"),
  );
  expect(offered).toContain("site_unavailable when the site is temporarily down for the failing input");
  expect(offered).toContain("never a 5xx answer only to the request the tool made");
  // One record the site can't offer now, or an optional part's control failing, is no outage.
  expect(offered).toMatch(
    /is the site's answer for that record, not an outage.*is not the site being down: prefer leaving that part/,
  );
  expect(f.requests).toHaveLength(1);
});

// A site that refuses the build's own request volume, such as larger pages failing where smaller
// ones pass, is limiting the build, not down. Its report keeps site_unavailable's handling and
// marks the limit, so a host can tell its caller the site limited the requests.
it("marks a site_unavailable report as rate limited, and refuses the mark on another reason", async () => {
  const explanation = "The site refused the build's requests as too many, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", { reason: "site_declined", explanation, rateLimited: true }, "first"),
        call("report_blocked", { reason: "site_unavailable", explanation, rateLimited: true }, "second"),
      ][index] ?? prose("Stopping."),
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[1])).toContain("rate_limited_not_unavailable");
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_unavailable", explanation, rateLimited: true },
    stopReason: "site_unavailable",
  });
});

/** Guardian's review of a blocked report whose words the build's own evidence contradicts. */
const contradicted = {
  outcome: "reword" as const,
  label: "misdescribed" as const,
  rationale:
    "The captured page holds populated list entries behind a closed overlay. Replace the report with: I couldn't finish the tool.",
};

// A site that was serving its data, whose page only looked blank after the build closed an
// overlay, was reported down. Guardian saw the captured page contradict that, yet only asked for
// other words, and the reworded report still ended the build as the site's fault. A site-fault
// ending the evidence contradicts goes back to the build to keep working, before it may end.
it.each(["site_unavailable", "site_lacks_capability", "site_declined"] as const)(
  "keeps building after Guardian finds the evidence contradicts a %s report",
  async (reason) => {
    const reviews: string[] = [];
    const f = await fixture(
      (_request, index) =>
        [
          call("report_blocked", { reason, explanation: "The page is blank, so the site is down." }, "first"),
          call("report_blocked", { reason, explanation: "I couldn't finish the tool." }, "second"),
        ][index] ?? prose("Stopping."),
      {
        hostNothingToAsk: () => true,
        reviewQuestion: (candidate) =>
          Effect.sync(() => {
            reviews.push(JSON.stringify(candidate));
            return reviews.length === 1
              ? contradicted
              : { outcome: "allow_business" as const, rationale: "Plain." };
          }),
      },
    );
    const outcome = await f.run();
    const first = lastResult(f.requests[1]);
    expect(first).toContain("report_contradicted");
    expect(first).toContain("populated list entries");
    // A report sent again before the build ran anything new stands on the same evidence.
    expect(lastResult(f.requests[2])).toContain("report_contradicted");
    // Only the first report was reviewed; the build then ended on its own final text.
    expect(reviews.filter((review) => review.includes("couldn't finish"))).toEqual([]);
    expect(outcome).not.toHaveProperty("blocked");
  },
);

// The build goes back once: after it ran something new, a report the evidence still contradicts
// gets Guardian's usual request for other words, and the reworded report ends the build.
it("hands a contradicted site-fault report back only once in an attempt", async () => {
  const explanation = "I couldn't finish the tool.";
  let reviews = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", { reason: "site_unavailable", explanation: "The site is down." }, "first"),
        call("execute", pureExample),
        call("report_blocked", { reason: "site_unavailable", explanation: "Still down." }, "second"),
        call("report_blocked", { reason: "site_unavailable", explanation }, "third"),
      ][index] ?? prose("Stopping."),
    {
      // The new run failed, so no passed example holds the report back.
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch(readAllow).pipe(
          Effect.as({
            executionId: "execution_one",
            status: "failed" as const,
            effect: "possible" as const,
            observations: { message: "The list stayed empty." },
          }),
        ),
      reviewQuestion: () =>
        Effect.sync(() =>
          ++reviews <= 2 ? contradicted : { outcome: "allow_business" as const, rationale: "Plain." },
        ),
    },
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[1])).toContain("report_contradicted");
  expect(lastResult(f.requests[3])).toContain("blocked_explanation_rejected");
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_unavailable", explanation },
    stopReason: "site_unavailable",
  });
});

// A build ended as the site's fault when the only evidence was Guardian's denial of the step that
// would have tested it. A denial is no evidence about the site: while the denied step never ran,
// the report goes back once, and the next stands.
it("hands a site-fault report back once while a read step Guardian denied never ran", async () => {
  const explanation = "The site does not offer this search.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...pureExample, purpose: "explore", target: "liveBrowser" }, "denied"),
        call("report_blocked", { reason: "site_unavailable", explanation }, "first"),
        call("report_blocked", { reason: "site_unavailable", explanation }, "second"),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: { outcome: "deny", reviewId: "review_denied", rationale: "Do not submit it." },
          }),
        ),
    },
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "site_unavailable", explanation } });
  expect(lastResult(f.requests[2])).toContain("step_denied");
});

// A read build whose example passed and whose site then stopped it published nothing when its
// minter reported the block instead of calling finish_build. The report goes back once, naming the
// run that passed, so the host can publish what it ran; a second report ends the build.
it("hands a site-blocked report back once while a passed example can still publish", async () => {
  const explanation = "The site's bot check now refuses every request.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        call("report_blocked", { reason: "site_unavailable", explanation }, "first"),
        call("report_blocked", { reason: "site_unavailable", explanation }, "second"),
      ][index] ?? prose("Stopping."),
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[2])).toContain("example_publishable");
  expect(lastResult(f.requests[2])).toContain("execution_one");
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_unavailable", explanation },
    stopReason: "site_unavailable",
  });
});

// Other words for a report the evidence doesn't contradict, or for an ending that isn't the
// site's fault, still only ask for other words.
it.each([
  { reason: "site_unavailable", label: "unclear" },
  { reason: "agent_declined", label: "misdescribed" },
] as const)("only asks for other words for a $label review of $reason", async ({ reason, label }) => {
  const explanation = "I couldn't finish the tool.";
  let reviews = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", { reason, explanation: "Say it differently." }, "first"),
        call("report_blocked", { reason, explanation }, "second"),
      ][index] ?? prose("Stopping."),
    {
      reviewQuestion: () =>
        Effect.sync(() =>
          ++reviews === 1
            ? { ...contradicted, label }
            : { outcome: "allow_business" as const, rationale: "Plain." },
        ),
    },
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[1])).toContain("blocked_explanation_rejected");
  expect(outcome).toMatchObject({ build: "incomplete", blocked: { reason, explanation } });
});

/** A request that orders a stop on contradictory facts, with the fact it names in its input. */
const stopOnConflict = {
  intent:
    "Create the order from the record. If the record's facts contradict each other or their cited source, stop before creating anything.",
  businessInput: {
    record: { order: { deliveryDate: "2026-01-02", sourceExcerpt: "2019-05-14" } },
  },
};
const conflictExplanation =
  "The record's delivery date differs from the excerpt it cites. Correct the date in the record and build again.";

// The caller's own request stops the build: its facts conflict and it orders a stop. That ends
// under its own reason, never as a site that lacks the capability.
it("ends a build its caller's own request stops as caller_input, citing the field", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", ask("Which delivery date is right?")),
        call("report_blocked", {
          reason: "caller_input",
          explanation: conflictExplanation,
          intent: "The field delivery_date differs from the excerpt cited as its source.",
        }),
      ][index] ?? prose("Stopping."),
    {},
    stopOnConflict,
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "caller_input", explanation: conflictExplanation },
    stopReason: "caller_input",
  });
  expect(f.requests).toHaveLength(2);
});

it("refuses caller_input whose intent cites nothing in the request, then takes a quoted instruction", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call(
          "report_blocked",
          {
            reason: "caller_input",
            explanation: conflictExplanation,
            intent: "The data looks inconsistent, so the build stops.",
          },
          "uncited",
        ),
        call("request_input", ask("Which delivery date is right?")),
        call(
          "report_blocked",
          {
            reason: "caller_input",
            explanation: conflictExplanation,
            intent:
              "The request says that if the record's facts contradict their cited source, stop before creating anything.",
          },
          "quoted",
        ),
      ][index] ?? prose("Stopping."),
    {},
    stopOnConflict,
  );
  const outcome = await f.run();
  expect(JSON.stringify(f.requests[1]?.input)).toContain("caller_input_not_cited");
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "caller_input", explanation: conflictExplanation },
    stopReason: "caller_input",
  });
});

// Chinese and Japanese put no spaces between words, so each Chinese, Japanese or Korean character
// counts on its own and a quote takes eight in a row.
it("takes caller_input quoting eight characters in a row of a Chinese request, not seven", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call(
          "report_blocked",
          {
            reason: "caller_input",
            explanation: conflictExplanation,
            intent: "记录的事实互相矛盾，构建停止。",
          },
          "seven",
        ),
        call("request_input", ask("Which delivery date is right?")),
        call(
          "report_blocked",
          {
            reason: "caller_input",
            explanation: conflictExplanation,
            intent: "中的事实互相矛盾，构建停止。",
          },
          "eight",
        ),
      ][index] ?? prose("Stopping."),
    {},
    {
      ...stopOnConflict,
      intent: "根据记录创建订单。如果记录中的事实互相矛盾，请在创建任何内容之前停止。",
    },
  );
  const outcome = await f.run();
  expect(JSON.stringify(f.requests[1]?.input)).toContain("caller_input_not_cited");
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "caller_input", explanation: conflictExplanation },
    stopReason: "caller_input",
  });
});

// A host whose intent is its own brief, such as a failure repair's, names the caller's words apart
// in `callerInstruction`: words of the brief alone cite nothing the caller asked.
it("refuses caller_input that quotes only the host's brief", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", {
          reason: "caller_input",
          explanation: conflictExplanation,
          intent: "The request says to stop if the facts contradict each other or their cited source.",
        }),
      ][index] ?? prose("Stopping."),
    {},
    { ...stopOnConflict, callerInstruction: "" },
  );
  await f.run();
  expect(JSON.stringify(f.requests[1]?.input)).toContain("caller_input_not_cited");
});

// A real site gap keeps its own reason, with no citation, beside a request that could stop itself.
it("still ends a site gap as site_lacks_capability", async () => {
  const explanation = "The site offers no way to create this kind of order.";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", ask("Which product should the order hold?")),
        call("report_blocked", {
          reason: "site_lacks_capability",
          explanation,
          intent: "The catalogue lists no product for it.",
        }),
      ][index] ?? prose("Stopping."),
    {},
    stopOnConflict,
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_lacks_capability", explanation },
    stopReason: "site_lacks_capability",
  });
});

// A stop our own rule made is no site gap: while Guardian's final refusal of a step, the read-only
// rule's included, or a host check's refusal of one stands, the first site_lacks_capability report
// goes back once, and the next stands. A step Guardian denied never ran, so one more goes back
// first (`step_denied`).
it.each([
  {
    by: "the read-only rule",
    reports: 3,
    overrides: {
      reviewAndExecute: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: { outcome: "deny", reviewId: "review_denied", rationale: writeOutOfAuthority },
          }),
        ),
    },
  },
  {
    by: "a host check",
    reports: 2,
    overrides: {
      preflight: () =>
        Effect.succeed({
          supported: false as const,
          reason: "This host does not run this kind of step for this account.",
          hostRefusal: true as const,
        }),
    },
  },
])("refuses a site gap once after $by refused a step", async ({ reports, overrides }) => {
  const explanation = "The site needs a profile form before it shows the search.";
  const report = (id: string) =>
    call(
      "report_blocked",
      { reason: "site_lacks_capability", explanation, intent: "The search stays covered." },
      id,
    );
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...pureExample, target: "liveBrowser" }, "refused"),
        report("first"),
        report("second"),
        report("third"),
      ][index] ?? prose("Stopping."),
    { ...overrides, hostNothingToAsk: () => true },
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_lacks_capability", explanation },
  });
  expect(f.requests).toHaveLength(1 + reports);
  expect(lastResult(f.requests[2])).toContain("own_rule_refused");
});

// A correctable denial the build could not get past is our own rule too, while it is Guardian's
// latest decision on a read step: the site gap goes back once, and a policy report right after it
// stands. A read step Guardian allows after the denial ends that, so the site gap stands once it
// goes back as `step_denied`: the step allowed since may not be the one denied.
it.each([false, true])(
  "ends a site gap after a correctable denial as policy unless a read step was allowed since (%s)",
  async (allowedSince) => {
    const explanation = "The review did not allow the only control that leads to the search.";
    let reviews = 0;
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", { ...pureExample, target: "liveBrowser" }, "refused"),
          ...(allowedSince
            ? [call("execute", { ...pureExample, purpose: "explore", target: "liveBrowser" })]
            : []),
          call("report_blocked", { reason: "site_lacks_capability", explanation }, "gap"),
          call(
            "report_blocked",
            { reason: allowedSince ? "site_lacks_capability" : "policy", explanation },
            "next",
          ),
        ][index] ?? prose("Stopping."),
      {
        hostNothingToAsk: () => true,
        reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
          reviews++ === 0
            ? Effect.fail(
                new MintFailure({
                  code: "ReviewDenied",
                  review: {
                    outcome: "deny",
                    reviewId: "review_denied",
                    rationale: "Use only a control the page shows directly.",
                    refusal: "correctable",
                  },
                }),
              )
            : beforeDispatch(readAllow).pipe(
                Effect.as({
                  executionId: "execution_allowed",
                  status: "completed" as const,
                  effect: "verified" as const,
                  observations: { value: "public" },
                }),
              ),
      },
    );
    expect(await f.run()).toMatchObject({
      blocked: { reason: allowedSince ? "site_lacks_capability" : "policy", explanation },
    });
    expect(JSON.stringify(f.requests).includes("own_rule_refused")).toBe(!allowedSince);
    expect(JSON.stringify(f.requests).includes("step_denied")).toBe(allowedSince);
  },
);

// A build that asked its owner nothing has each site gap sent back until it tried to ask: a second
// report alone goes back too, and one after a question its review blocked ends the build. A build
// that asked, or that the site blocked, ends at once.
it.each([
  { effect: "write", asked: false, blocked: "none", refused: true },
  { effect: "write", asked: true, blocked: "none", refused: false },
  { effect: "read", asked: false, blocked: "none", refused: true },
  { effect: "read", asked: false, blocked: "challenge", refused: false },
  { effect: "read", asked: false, blocked: "site", refused: false },
] as const)(
  "refuses a $effect build's site gap until it tried to ask only when it asked nobody and met no block (asked: $asked, blocked: $blocked)",
  async ({ effect, asked, blocked, refused }) => {
    const explanation = "The offer adds items the request rules out.";
    const report = (id: string) =>
      call(
        "report_blocked",
        {
          reason: "site_lacks_capability",
          explanation,
          intent: "The offer bundles items the request rules out.",
        },
        id,
      );
    const question = call("request_input", ask("Which offer should the tool pick?"));
    const calls = [
      ...(asked ? [question] : []),
      ...(refused ? [report("first"), report("second"), question] : []),
      report("last"),
    ];
    const f = await fixture(
      (_request, index) => calls[index] ?? prose("Stopping."),
      {
        hostChallengeRefused: () => blocked === "challenge",
        hostSiteBlocked: () => blocked === "site",
        reviewQuestion: (_question, facts) =>
          Effect.succeed(
            asked || facts?.blockedOutcome === true
              ? { outcome: "allow_business" as const, rationale: "Plain." }
              : { outcome: "reword" as const, label: "unsafe" as const, rationale: "Unsafe." },
          ),
        ...(asked
          ? { askInput: () => Effect.succeed({ report: { type: "text", value: "The first." } }) }
          : {}),
      },
      { effect, siteOrigin: "https://shop.example.test" },
    );
    expect(await f.run()).toMatchObject({
      build: "incomplete",
      blocked: { reason: "site_lacks_capability", explanation },
    });
    expect(f.requests).toHaveLength(calls.length);
    expect(
      f.requests.filter((request) => lastResult(request).includes("owner_not_asked")),
    ).toHaveLength(refused ? 2 : 0);
  },
);

/** A blocked report of a site's no, given `more`, under its own call id. */
const siteDeclined = (id: string, more: Readonly<Record<string, unknown>> = {}) =>
  call(
    "report_blocked",
    {
      reason: "site_declined",
      explanation: "The clinic's page can't show whether the visit is covered before booking.",
      intent: "The request says to book only a covered visit.",
      ...more,
    },
    id,
  );
const bookingStep = (id: string) =>
  call(
    "execute",
    {
      purpose: "act",
      target: "liveBrowser",
      entrypoint: "src/tool.ts",
      fixtureRefs: [],
      caseFilter: [],
      maxWorkers: 1,
      timeoutSeconds: 30,
    },
    id,
  );
const booking = {
  effect: "write",
  siteOrigin: "https://clinic.example.test",
  intent: "Book the first open visit, only if it is covered.",
} as const;
const goAhead = {
  questions: [
    {
      id: "uncovered",
      type: "confirm",
      prompt: "The clinic can't show coverage before booking. Book the visit anyway?",
    },
  ],
};

// A booking whose condition the site couldn't show ended as the site's no, with nobody asked. Its
// first report goes back once, the question's review hears the host asked for it until it allows
// one, and the owner's answer decides: a yes books, a no or no answer books nothing.
it.each([
  { answer: "yes", booked: 1, reason: "site_declined" },
  { answer: "no", booked: 0, reason: "owner_declined" },
  { answer: "none", booked: 0, reason: "site_declined" },
] as const)(
  "asks once before a booking ends on a condition the site can't show (answer: $answer)",
  async ({ answer, booked, reason }) => {
    const reviewed: (true | undefined)[] = [];
    let ran = 0;
    const calls = [
      siteDeclined("first"),
      call("request_input", goAhead, "reworded"),
      call("request_input", goAhead, "asked"),
      ...(answer === "yes" ? [bookingStep("book")] : []),
      siteDeclined("second", { reason }),
    ];
    const f = await fixture(
      (_request, index) => calls[index] ?? prose("Stopping."),
      {
        reviewQuestion: (_question, facts) =>
          Effect.sync(() => {
            if (facts?.blockedOutcome !== true) reviewed.push(facts?.hostRequested);
            return reviewed.length === 1 && facts?.blockedOutcome !== true
              ? { outcome: "reword" as const, label: "unclear" as const, rationale: "Say which." }
              : { outcome: "allow_business" as const, rationale: "The owner decides." };
          }),
        reviewAndExecute: (input, beforeDispatch = () => Effect.void) =>
          beforeDispatch(fixtureAllow(input.purpose)).pipe(
            Effect.as({
              executionId: `booking_${++ran}`,
              status: "completed" as const,
              effect: "verified" as const,
              observations: { page: "Booked." },
            }),
          ),
        ...(answer === "none"
          ? {}
          : {
              askInput: () =>
                Effect.succeed({
                  uncovered: { type: "confirm", value: { confirmed: answer === "yes" } },
                }),
            }),
      },
      booking,
    );
    expect(await f.run()).toMatchObject({ build: "incomplete", blocked: { reason } });
    expect(lastResult(f.requests[1])).toContain("owner_not_asked");
    expect(f.requests).toHaveLength(calls.length);
    expect(reviewed).toEqual([true, true]);
    expect(ran).toBe(booked);
  },
);

// A host-requested question reworded for host jargon, or as already authorized or optional, keeps
// owner_not_asked active for one reword; a second reword turns it away so the build can stop.
it("allows one retryable reword on host-requested questions before taking report_blocked", async () => {
  const reviewed: (true | undefined)[] = [];
  const calls = [
    siteDeclined("first"),
    call("request_input", goAhead, "first_ask"),
    siteDeclined("after_first_reword"),
    call("request_input", goAhead, "second_ask"),
    siteDeclined("final"),
  ];
  const f = await fixture(
    (_request, index) => calls[index] ?? prose("Stopping."),
    {
      reviewQuestion: (_question, facts) =>
        Effect.sync(() => {
          if (facts?.blockedOutcome === true)
            return { outcome: "allow_business" as const, rationale: "Plain." };
          reviewed.push(facts?.hostRequested);
          return reviewed.length === 1
            ? {
                outcome: "reword" as const,
                label: "host_internal" as const,
                rationale: "No host jargon.",
              }
            : {
                outcome: "reword" as const,
                label: "already_authorized" as const,
                rationale: "Not needed.",
              };
        }),
    },
    booking,
  );
  expect(await f.run()).toMatchObject({ build: "incomplete", blocked: { reason: "site_declined" } });
  expect(f.requests).toHaveLength(calls.length);
  expect(lastResult(f.requests[1])).toContain("owner_not_asked");
  const firstAsk = resultOf(f.requests[2], "first_ask") as Record<string, unknown>;
  expect(firstAsk).toMatchObject({
    status: "question_rejected",
    instruction: expect.stringContaining("Call request_input again"),
  });
  expect(firstAsk).not.toHaveProperty("questionNeeded");
  expect(String(firstAsk["instruction"])).not.toContain("do not ask it again");
  expect(lastResult(f.requests[3])).toContain("owner_not_asked");
  expect(resultOf(f.requests[4], "second_ask")).toMatchObject({
    status: "question_rejected",
    questionNeeded: false,
  });
  expect(reviewed).toEqual([true, true]);
});

// A no to the question a report went back to ask ends the build; one to a later question about
// another step doesn't, so its first report still goes back to finish without that step.
it("keeps building after a no to a later question than the one a report went back to ask", async () => {
  const calls = [
    siteDeclined("first"),
    call("request_input", goAhead, "requested"),
    call(
      "request_input",
      { questions: [{ id: "newsletter", type: "confirm", prompt: "Join the clinic's newsletter?" }] },
      "later",
    ),
    siteDeclined("declined", { reason: "owner_declined" }),
    siteDeclined("last", { reason: "owner_declined" }),
  ];
  const f = await fixture(
    (_request, index) => calls[index] ?? prose("Stopping."),
    {
      askInput: ({ questions }) =>
        Effect.succeed(
          Object.fromEntries(
            questions.map(({ id }) => [
              id,
              { type: "confirm" as const, value: { confirmed: id === "uncovered" } },
            ]),
          ),
        ),
    },
    booking,
  );
  await f.run();
  expect(lastResult(f.requests[4])).toContain("owner_declined_step");
});

// The owner's earlier answer never settles what a later step finds, such as a form refused for a
// field nobody supplied: that report goes back once too, and the next ends the build.
it("sends back a site's no that a step after the owner's last answer found", async () => {
  let ran = 0;
  const reviewed: (true | undefined)[] = [];
  const calls = [
    call("request_input", ask("Which visit should the tool book?"), "earlier"),
    bookingStep("refused"),
    siteDeclined("first", { explanation: "The clinic refused the form: a phone is required." }),
    call("request_input", { questions: [{ id: "phone", type: "text", prompt: "Which phone?" }] }),
    bookingStep("booked"),
    siteDeclined("second"),
  ];
  const f = await fixture(
    (_request, index) => calls[index] ?? prose("Stopping."),
    {
      askInput: (asked) =>
        Effect.succeed(
          Object.fromEntries(
            asked.questions.map(({ id }) => [id, { type: "text", value: "An answer." }]),
          ),
        ),
      reviewQuestion: (_question, facts) =>
        Effect.sync(() => {
          if (facts?.blockedOutcome !== true) reviewed.push(facts?.hostRequested);
          return { outcome: "allow_business" as const, rationale: "Only the owner knows." };
        }),
      reviewAndExecute: (input, beforeDispatch = () => Effect.void) =>
        beforeDispatch(fixtureAllow(input.purpose)).pipe(
          Effect.as({
            executionId: `booking_${++ran}`,
            status: ran === 1 ? ("failed" as const) : ("completed" as const),
            effect: ran === 1 ? ("not_sent" as const) : ("verified" as const),
            observations: { page: "The form's answer." },
          }),
        ),
    },
    booking,
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "site_declined" } });
  expect(lastResult(f.requests[3])).toContain("owner_not_asked");
  expect(f.requests).toHaveLength(calls.length);
  expect(reviewed).toEqual([undefined, true]);
  expect(ran).toBe(2);
});

// A booking its own step confirmed goes back once, to publish: the site's later no never sends it
// back to ask, which could say to submit again, and a question then is the minter's own.
it("sends a site's no after a confirmed booking back once, never to ask", async () => {
  const reviewed: (true | undefined)[] = [];
  const calls = [
    bookingStep("book"),
    siteDeclined("first"),
    call("request_input", goAhead),
    siteDeclined("second"),
  ];
  const f = await fixture(
    (_request, index) => calls[index] ?? prose("Stopping."),
    {
      askInput: () =>
        Effect.succeed({ uncovered: { type: "confirm" as const, value: { confirmed: true } } }),
      reviewQuestion: (_question, facts) =>
        Effect.sync(() => {
          if (facts?.blockedOutcome !== true) reviewed.push(facts?.hostRequested);
          return { outcome: "allow_business" as const, rationale: "The owner decides." };
        }),
      reviewAndExecute: (input, beforeDispatch = () => Effect.void) =>
        beforeDispatch(fixtureAllow(input.purpose)).pipe(
          Effect.as({
            executionId: "booking_1",
            status: "completed" as const,
            effect: "verified" as const,
            confirmation: "message" as const,
            resultRef: "booking_result",
            observations: { page: "Booked." },
          }),
        ),
    },
    booking,
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "site_declined" } });
  expect(f.requests).toHaveLength(calls.length);
  expect(JSON.stringify(f.requests.at(-1)?.input)).toContain("result_verified");
  expect(JSON.stringify(f.requests.at(-1)?.input)).not.toContain("owner_not_asked");
  expect(reviewed).toEqual([undefined]);
});

// A no only for now, or one the host says no answer settles, has nothing to ask. One the host sent
// back itself ends the build once a question's review, told the host asked for it, turned it away,
// or when the owner answered just before the host sent it back.
it.each([
  { name: "only for now", more: { temporary: true }, sentBack: false, nothingToAsk: false },
  { name: "the host sent back to ask", more: {}, sentBack: true, nothingToAsk: false },
  { name: "the host sent back, answered", more: {}, sentBack: "answered", nothingToAsk: false },
  { name: "no answer settles", more: {}, sentBack: false, nothingToAsk: true },
])("ends a site's no $name at once", async ({ more, sentBack, nothingToAsk }) => {
  const reviewed: (true | undefined)[] = [];
  const calls = [
    ...(sentBack !== false ? [call("request_input", goAhead)] : []),
    siteDeclined("only", more),
  ];
  const f = await fixture(
    (_request, index) => calls[index] ?? prose("Stopping."),
    {
      hostSentBackToAsk: () =>
        sentBack === true || (sentBack === "answered" && reviewed.length > 0),
      hostNothingToAsk: () => nothingToAsk,
      askInput: () =>
        Effect.succeed({ uncovered: { type: "confirm", value: { confirmed: true } } }),
      reviewQuestion: (_question, facts) =>
        Effect.sync(() => {
          if (facts?.blockedOutcome !== true) reviewed.push(facts?.hostRequested);
          return sentBack === "answered" || facts?.blockedOutcome === true
            ? { outcome: "allow_business" as const, rationale: "True." }
            : { outcome: "reword" as const, label: "unsafe" as const, rationale: "Unsafe." };
        }),
    },
    booking,
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "site_declined" } });
  expect(f.requests).toHaveLength(calls.length);
  expect(reviewed).toEqual(sentBack === false ? [] : [sentBack === true ? true : undefined]);
});

// Guardian's refusal stays a policy block, even when a question also went unanswered.
it("keeps a policy block that stands on a Guardian refusal", async () => {
  const explanation = "Guardian refused the only way to reach the requested page.";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", ask("Which report?")),
        call("execute", {
          purpose: "example",
          target: "pureFiles",
          entrypoint: "src/tool.ts",
          fixtureRefs: [],
          caseFilter: [],
          maxWorkers: 1,
          timeoutSeconds: 30,
        }),
        call("report_blocked", { reason: "policy", explanation }),
      ][index] ?? prose("Stopping."),
    {
      preflight: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: {
              outcome: "deny",
              reviewId: "review_denied",
              rationale: "Not allowed.",
            },
          }),
        ),
    },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "policy", explanation },
    stopReason: "policy",
  });
});

const pureExample = {
  purpose: "example",
  target: "pureFiles",
  entrypoint: "src/tool.ts",
  fixtureRefs: [],
  caseFilter: [],
  maxWorkers: 1,
  timeoutSeconds: 30,
};

// Guardian's refusal of an execution often names a fix, such as removing a click or adding a site
// guard, yet any refusal let the minter end the build as a policy block, and its caller read that a
// safety review ruled the request out. Only a refusal Guardian marked final, or one from a
// reviewer that marks none, as before, lets the build end as policy.
it.each([
  { refusal: "correctable", ends: false },
  { refusal: "final", ends: true },
  { refusal: undefined, ends: true },
] as const)(
  "lets an execution refusal marked $refusal end the build as policy: $ends",
  async ({ refusal, ends }) => {
    const explanation = "Guardian refused the only way to reach the requested page.";
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", pureExample),
          call("report_blocked", { reason: "policy", explanation }),
        ][index] ?? prose("Stopping."),
      {
        reviewAndExecute: () =>
          Effect.fail(
            new MintFailure({
              code: "ReviewDenied",
              review: {
                outcome: "deny",
                reviewId: "review_denied",
                rationale: "Remove the extra click before the read.",
                ...(refusal === undefined ? {} : { refusal }),
              },
            }),
          ),
      },
    );
    const outcome = await f.run();
    if (ends)
      expect(outcome).toMatchObject({
        blocked: { reason: "policy", explanation },
        stopReason: "policy",
      });
    else {
      expect(outcome).not.toHaveProperty("blocked");
      expect(JSON.stringify(f.requests[2]?.input)).toContain("policy_not_refused");
    }
    // The minter reads the refusal's kind beside Guardian's rationale.
    const rejected = JSON.stringify(f.requests[1]?.input);
    if (refusal === undefined) expect(rejected).not.toContain("refusal\\\":");
    else expect(rejected).toContain(`\\"refusal\\":\\"${refusal}\\"`);
  },
);

// A minter that declined the task under its own usage policy had no ending the host would take:
// policy needs a refusal on record, so the build looped and ended without a reason. It ends as
// agent_declined, with no refusal on record, once Guardian allows the explanation.
it("ends a build its minter declined itself as agent_declined, while policy still needs a refusal", async () => {
  const explanation = "The build agent declined to build the part of this request that orders it.";
  const reviewed: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", { reason: "policy", explanation }, "policy"),
        call("report_blocked", { reason: "agent_declined", explanation }, "declined"),
      ][index] ?? prose("Stopping."),
    {
      reviewQuestion: (_candidate, context) =>
        Effect.sync(() => {
          reviewed.push(context?.blockedOutcome);
          return { outcome: "allow_business" as const, rationale: "Plain." };
        }),
    },
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[1])).toContain("policy_not_refused");
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "agent_declined", explanation },
    stopReason: "agent_declined",
  });
  expect(reviewed).toEqual([true]);
});

// An example that can't reach the part the build must prove, such as a control the site shows
// for other records only, had no ending but site_declined, which reads as the site's refusal. It
// ends as example_unreachable, so a host can ask its caller for another example.
it("ends a build whose example can't reach the part it needs as example_unreachable", async () => {
  const explanation = "The site doesn't show the needed control for this example.";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "example_unreachable", explanation })][index] ??
      prose("Stopping."),
  );
  await expect(f.run()).resolves.toMatchObject({
    build: "incomplete",
    blocked: { reason: "example_unreachable", explanation },
    stopReason: "example_unreachable",
  });
});

const finishBuild = {
  entrypoint: "src/tool.ts",
  executionId: "execution_one",
  metadata: { name: "read_public", description: "Read public data" },
  coverage: "One actual example.",
};
const hostCheckRefused = new MintFailure({
  code: "PublicationUnavailable",
  reason: "autofill_recipe_not_verified",
});
const guardianDenialArgs = {
  code: "ReviewDenied",
  review: {
    outcome: "deny",
    reason: "source_correction",
    reviewId: "review_correction",
    rationale: "Read the price from the result row.",
    findings: [],
  },
} as const;
const guardianCorrection = new MintFailure(guardianDenialArgs);
const publicationOutage = new MintFailure({
  code: "PublicationUnavailable",
  reason: "registry_unavailable",
});
/** Advice the host gives once: finishing again with the same login URL publishes it. */
const oneTimeLoginUrl = new MintFailure({
  code: "PublicationUnavailable",
  reason: "login_url_one_time",
});
/** A host's refusal it marks as asked once: finishing again publishes, as with the login URL. */
const askedOnceHold = new MintFailure({
  code: "PublicationUnavailable",
  reason: "no_match_case_untested" as NonNullable<MintFailure["reason"]>,
  askedOnce: true,
});
/** An ask the minter always settles: a passing live test of the HTTP version, or httpVersion. */
const httpUntested = new MintFailure({
  code: "PublicationUnavailable",
  reason: "http_implementation_untested",
});
const httpStale = new MintFailure({
  code: "PublicationUnavailable",
  reason: "http_implementation_stale",
});
/** An infrastructure gap: the example's output was not available to publish. */
const outputUnavailable = new MintFailure({
  code: "PublicationUnavailable",
  reason: "example_output_unavailable",
});

/** The result of the request's last call, as the minter reads it. */
const lastResult = (request: ModelRequest | undefined) =>
  JSON.stringify(Array.isArray(request?.input) ? request.input.at(-1) : request?.input);

// A host check that refused a step the build needs, such as publication's own sign-in check,
// left the minter only a policy block, and its caller read that a safety review ruled the request
// out. It ends as host_refused, which stands only on a refusal the host itself recorded in this
// attempt: never on Guardian's denial, an outage, an infrastructure gap or advice the host gives
// once. Each refusal is a publish's, in order; an outage holds every blocked report back until a
// review completes, so its case finishes again and Guardian's correction completes one.
it.each([
  { basis: "a host check", publish: [hostCheckRefused], ends: true },
  { basis: "Guardian", publish: [guardianCorrection], ends: false },
  { basis: "an outage", publish: [publicationOutage, guardianCorrection], ends: false },
  { basis: "one-time login URL advice", publish: [oneTimeLoginUrl], ends: false },
  { basis: "a hold the host asks once", publish: [askedOnceHold], ends: false },
  { basis: "untested HTTP version advice", publish: [httpUntested], ends: false },
  { basis: "stale HTTP version advice", publish: [httpStale], ends: false },
  { basis: "an unavailable output", publish: [outputUnavailable], ends: false },
])("ends as host_refused after $basis refused publication: $ends", async ({ publish, ends }) => {
  const explanation = "Publication's sign-in check failed on a new browser, so no tool was published.";
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("report_blocked", { reason: "host_refused", explanation }, "before"),
        call("execute", pureExample),
        ...publish.map((_, n) => call("finish_build", finishBuild, `finish_${n}`)),
        call("report_blocked", { reason: "host_refused", explanation }, "after"),
      ][index] ?? prose("Stopping."),
    {
      publish: () => Effect.fail(publish[published++] ?? guardianCorrection),
      // After an unavailable output, a repeatable read may run a fresh example: the build goes on.
      repeatableRead: publish[0] === outputUnavailable,
    },
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[1])).toContain("host_not_refused");
  if (ends) {
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
    expect(blockedRecord(outcome)).toMatchObject({
      hostRefusals: [
        {
          source: "publication",
          code: "PublicationUnavailable",
          reason: "autofill_recipe_not_verified",
        },
      ],
    });
  } else {
    expect(outcome).not.toHaveProperty("blocked");
    expect(lastResult(f.requests[3 + publish.length])).toContain("host_not_refused");
  }
});

const liveStep = { target: "liveBrowser" };
const guardianExecutionDenial = new MintFailure({
  code: "ReviewDenied",
  review: {
    outcome: "deny",
    reviewId: "review_denied",
    rationale: "The step reads a file the host keeps.",
  },
});

// A host source rule, such as a placed or downloaded file's bytes staying with the host, refuses
// a step before it runs, as `unsupported`. The minter's host_refused report was refused as
// host_not_refused, so the build could end only under another reason, such as the site lacking
// the capability. Core's own refusal by such a rule now stands, naming the rule. Guardian's denial
// of the step, and an unsupported answer the minter can fix, such as a misplaced handle, do not.
it.each([
  {
    basis: "the file read-back rule",
    refusal: fileReadbackRefusal(
      new Map([["explore/export.mjs", "const reader = new FileReader();"]]),
      liveStep,
      false,
    ),
    rule: "file_readback",
  },
  {
    basis: "the card read-back rule",
    refusal: cardReadbackRefusal(
      new Map([["explore/check.mjs", "await page.screenshot();"]]),
      liveStep,
      true,
    ),
    rule: "card_readback",
  },
  {
    basis: "a misplaced file handle",
    refusal: fileHandleRefusal(
      new Map([["explore/upload.mjs", 'await files.place("{{file.f1}}");']]),
      liveStep,
    ),
    rule: undefined,
  },
  {
    basis: "a file refusal that names the file API to use",
    refusal: fileReadbackRefusal(
      new Map([["explore/save.mjs", "await download.saveAs(target);"]]),
      liveStep,
      false,
    ),
    rule: undefined,
  },
  { basis: "Guardian", refusal: guardianExecutionDenial, rule: undefined },
] as const)(
  "ends as host_refused after $basis refused an execution: $rule",
  async ({ refusal, rule }) => {
    expect(refusal).toBeDefined();
    const explanation = "A host rule refused the only step that returns the files.";
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", { ...pureExample, target: "liveBrowser" }, "refused"),
          call("report_blocked", { reason: "host_refused", explanation }, "report"),
        ][index] ?? prose("Stopping."),
      {
        reviewAndExecute: () =>
          refusal instanceof MintFailure
            ? Effect.fail(refusal)
            : Effect.succeed({
                executionId: "execution_refused",
                status: "unsupported" as const,
                effect: "not_sent" as const,
                observations: refusal,
              }),
      },
    );
    const outcome = await f.run();
    if (rule === undefined) {
      expect(outcome).not.toHaveProperty("blocked");
      expect(lastResult(f.requests[2])).toContain("host_not_refused");
      return;
    }
    expect(f.requests).toHaveLength(2);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
    expect(blockedRecord(outcome)).toMatchObject({
      hostRefusals: [{ source: "source_rule", rule }],
    });
  },
);

// A write repair runs no outcome review. Its probe the file rule refused was fixed and ran, and
// later the host held its send step, which an earlier act step entered, for the rest of the
// attempt. The host_refused report stood on the fixed probe's refusal alone, and the review of its
// explanation read a ledger without the hold. The report now stands on the hold, which the ledger
// lists beside the probe's refusal.
it("ends a repair as host_refused on a held commit step, not on a fixed probe's refusal", async () => {
  const explanation = "The host held the send step, which an earlier step may already have sent.";
  const step = (purpose: string, entrypoint: string) => ({
    ...pureExample,
    purpose,
    target: "liveBrowser",
    entrypoint,
  });
  const fixed: ExecutionEvidence = {
    executionId: "execution_fixed",
    status: "completed",
    effect: "verified",
    resultRef: "protected_result",
    observations: { value: "public" },
  };
  const upload: ExecutionEvidence = {
    executionId: "execution_upload",
    status: "failed",
    effect: "possible",
    observations: { message: "The upload did not finish." },
  };
  const send: ExecutionEvidence = {
    executionId: "execution_send",
    status: "failed",
    effect: "not_sent",
    observations: { code: "CommitAlreadySent", message: "send" },
    heldCommit: "send",
  };
  const ledgers: unknown[] = [];
  let executions = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", step("explore", "explore/lookup.mjs"), "probe"),
        call("execute", step("explore", "explore/lookup.mjs"), "fixed"),
        call("execute", step("act", "src/upload.ts"), "upload"),
        call("execute", step("act", "src/send.ts"), "send"),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) =>
        executions++ === 0
          ? Effect.succeed({
              executionId: "execution_probe",
              status: "unsupported" as const,
              effect: "not_sent" as const,
              observations: fileReadbackRefusal(
                new Map([["explore/lookup.mjs", "const body = request.postData();"]]),
                liveStep,
                true,
              ),
            })
          : beforeDispatch(fixtureAllow(submitted.purpose)).pipe(
              Effect.as(executions === 2 ? fixed : executions === 3 ? upload : send),
            ),
      reviewQuestion: (_candidate, context) =>
        Effect.sync(() => {
          ledgers.push(context?.decisionLedger?.hostRefusals);
          return { outcome: "allow_business" as const, rationale: "The host recorded the hold." };
        }),
    },
    { mode: "maintenance", effect: "write", observations: { failure: "The send did not finish." } },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "host_refused", explanation },
    stopReason: "host_refused",
  });
  expect(blockedRecord(outcome)).toMatchObject({
    hostRefusals: [{ source: "commit_hold", mark: "send" }],
  });
  expect(ledgers).toEqual([
    [
      expect.objectContaining({ tool: "execute", code: "unsupported" }),
      expect.objectContaining({ tool: "execute", code: "commit_hold" }),
    ],
  ]);
});

// A challenge or bot check on the site that the host recorded and could not get past leaves the
// build no step it can run there, and the minter's host_refused report was refused while it tried
// again on every new browser. The report stands on the host's record of it
// (`hostChallengeRefused`), naming the challenge as its basis; with none on record it is refused.
it.each([
  { recorded: true, ends: true },
  { recorded: false, ends: false },
])("ends as host_refused on a challenge the host recorded: $ends", async ({ recorded, ends }) => {
  const explanation = "The site's bot check stopped every browser, so nothing could be tested.";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "host_refused", explanation }, "report")][index] ??
      prose("Stopping."),
    { hostChallengeRefused: () => recorded },
  );
  const outcome = await f.run();
  if (ends) {
    expect(f.requests).toHaveLength(1);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
    expect(blockedRecord(outcome)).toMatchObject({ hostRefusals: [{ source: "challenge" }] });
  } else {
    expect(outcome).not.toHaveProperty("blocked");
    expect(lastResult(f.requests[1])).toContain("host_not_refused");
  }
});

// The host would not take the page as signed in, although it showed the signed-in marker, because
// the sign-in under way had sent screens but none submitted the identifier with a password or code.
// The minter's host_refused report was refused as host_not_refused, so it could only stop without
// a tool and the build ended unexplained. The report now stands on the host's record of that
// refusal (`signInCheckRefused`), naming it as its basis. With none on record, as for a signedIn
// sent before any screen, which the host never records, it is refused.
it.each([
  { recorded: true, ends: true },
  { recorded: false, ends: false },
])("ends as host_refused on a sign-in check the host refused: $ends", async ({ recorded, ends }) => {
  const explanation = "The host would not verify the sign-in the site already shows.";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "host_refused", explanation }, "report")][index] ??
      prose("Stopping."),
    { signInCheckRefused: () => recorded },
  );
  const outcome = await f.run();
  if (ends) {
    expect(f.requests).toHaveLength(1);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
    expect(blockedRecord(outcome)).toMatchObject({ hostRefusals: [{ source: "sign_in_check" }] });
  } else {
    expect(outcome).not.toHaveProperty("blocked");
    expect(lastResult(f.requests[1])).toContain("host_not_refused");
  }
});

// A host that may not ask anyone for a sign-in's one-time code, such as one running a build beside
// other jobs on the same login, refuses each code request. The minter's host_refused report was
// refused as host_not_refused, so it could only stop without a tool and the build ended
// unexplained. The report now stands on the host's record of that refusal (`signInCodeRefused`).
it("ends as host_refused on a sign-in code the host refused to ask for", async () => {
  const explanation = "The site asks for a one-time code that no one can be asked for here.";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "host_refused", explanation }, "report")][index] ??
      prose("Stopping."),
    { signInCodeRefused: () => true },
  );
  const outcome = await f.run();
  expect(f.requests).toHaveLength(1);
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "host_refused", explanation },
    stopReason: "host_refused",
  });
  expect(blockedRecord(outcome)).toMatchObject({ hostRefusals: [{ source: "sign_in_code" }] });
});

// A paying host refuses to fill a card again once a purchase of the job may already have charged.
// With no other refusal standing, the minter's host_refused report was refused as host_not_refused,
// so the build could not end. The report now stands on the host's record of it.
it("ends as host_refused on a card refill the host refused", async () => {
  const explanation = "A payment may already have gone through, so the card can't be filled again.";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "host_refused", explanation }, "report")][index] ??
      prose("Stopping."),
    { cardRefillRefused: () => true },
  );
  const outcome = await f.run();
  expect(f.requests).toHaveLength(1);
  expect(outcome).toMatchObject({ blocked: { reason: "host_refused", explanation } });
  expect(blockedRecord(outcome)).toMatchObject({ hostRefusals: [{ source: "card_refill" }] });
});

// A checkout's card form that requires fields no card or billing slot covers can't be filled, and
// asking the caller for them through prompts the host doesn't have can't help. With no other refusal
// standing, the minter's host_refused report was refused as host_not_refused, so its only way out
// was a caller question. The report now stands on the host's record of the card fill it refused.
it("ends as host_refused on a card form whose required fields the host can't fill", async () => {
  const explanation = "The card form requires a company name, which the host can't fill.";
  const f = await fixture(
    (_request, index) =>
      [call("report_blocked", { reason: "host_refused", explanation }, "report")][index] ??
      prose("Stopping."),
    { cardFieldsUnfillable: () => true },
  );
  const outcome = await f.run();
  expect(f.requests).toHaveLength(1);
  expect(outcome).toMatchObject({ blocked: { reason: "host_refused", explanation } });
  expect(blockedRecord(outcome)).toMatchObject({ hostRefusals: [{ source: "card_fields" }] });
});

// A download over the host's own file caps is the host's limit, which no change to the source gets
// past. A repair's host_refused report was refused as host_not_refused, so its minter could stop
// only by asking the owner to narrow the request. The failed example now names the cap, and the
// report stands on it at once, naming the cap as its basis.
it.each([
  { limit: "file", cap: { limit: "file", maxBytes: 26_214_400 } },
  { limit: "run", cap: { limit: "run", maxBytes: 52_428_800, maxFiles: 10 } },
] as const)(
  "ends a repair as host_refused on a download over the host's $limit cap",
  async ({ cap }) => {
    const explanation = "The file is over the host's download cap, so it cannot be returned.";
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", { ...pureExample, target: "liveBrowser" }, "example"),
          call("report_blocked", { reason: "host_refused", explanation }, "report"),
        ][index] ?? prose("Stopping."),
      {
        reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
          beforeDispatch(readAllow).pipe(
            Effect.as({
              executionId: "execution_over_cap",
              status: "failed" as const,
              effect: "possible" as const,
              observations: { message: "The downloaded file is over the host's cap." },
              fileCap: cap,
            }),
          ),
      },
      { mode: "maintenance", observations: { failure: "The file did not come back." } },
    );
    const outcome = await f.run();
    // The report ends the build: no answer to it goes back to the minter, such as host_not_refused.
    expect(f.requests.length > 2 ? resultOf(f.requests[2], "report") : undefined).toBeUndefined();
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
    expect(blockedRecord(outcome)).toMatchObject({
      hostRefusals: [{ source: "file_cap", ...cap }],
    });
    expect(f.requests).toHaveLength(2);
    expect(resultOf(f.requests[1], "example")).toMatchObject({
      fileCap: { ...cap, instruction: expect.stringContaining("host_refused") },
    });
    expect(JSON.stringify(resultOf(f.requests[1], "example"))).toContain(`${cap.maxBytes} bytes`);
  },
);

// A download cap refusal stands only until a later example settles without it: one that ran past
// the cap, or failed for another reason such as a selector that matched nothing, leaves a report
// on that example no host refusal to stand on.
it.each([
  {
    later: "completed",
    evidence: {
      executionId: "execution_after_cap",
      status: "completed" as const,
      effect: "verified" as const,
      resultRef: "protected_result",
      observations: { value: "public" },
    },
  },
  {
    later: "failed for another reason",
    evidence: {
      executionId: "execution_after_cap",
      status: "failed" as const,
      effect: "possible" as const,
      observations: { message: "The selector never matched." },
    },
  },
] as const)(
  "refuses host_refused once a later example $later after a download over the cap",
  async ({ evidence }) => {
    let executions = 0;
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", { ...pureExample, target: "liveBrowser" }, "capped"),
          call("execute", { ...pureExample, target: "liveBrowser" }, "later"),
          call("report_blocked", { reason: "host_refused", explanation: "Too big." }, "report"),
        ][index] ?? prose("Stopping."),
      {
        repeatableRead: true,
        reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
          beforeDispatch(readAllow).pipe(
            Effect.as(
              executions++ === 0
                ? {
                    executionId: "execution_over_cap",
                    status: "failed" as const,
                    effect: "possible" as const,
                    observations: { message: "The downloaded file is over the host's cap." },
                    fileCap: { limit: "file", maxBytes: 26_214_400 },
                  }
                : evidence,
            ),
          ),
      },
      { mode: "maintenance", observations: { failure: "The file did not come back." } },
    );
    const outcome = await f.run();
    expect(resultOf(f.requests[3], "report")).toMatchObject({
      status: "blocked_refused",
      reason: "host_not_refused",
    });
    expect(outcome).not.toHaveProperty("blocked");
  },
);

// A failed example with no cap refusal on record is no host refusal: the report is still refused.
it("refuses host_refused after a failed download the host did not refuse over its caps", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...pureExample, target: "liveBrowser" }, "example"),
        call("report_blocked", { reason: "host_refused", explanation: "Too big." }, "report"),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch(readAllow).pipe(
          Effect.as({
            executionId: "execution_failed",
            status: "failed" as const,
            effect: "possible" as const,
            observations: { message: "The downloaded file is over the host's cap (too_large)" },
          }),
        ),
    },
    { mode: "maintenance", observations: { failure: "The file did not come back." } },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests[1], "example")).not.toHaveProperty("fileCap");
  expect(outcome).not.toHaveProperty("blocked");
  expect(lastResult(f.requests[2])).toContain("host_not_refused");
});

/** What an accepted ending's `phase: "blocked"` diagnostic says the host refusal stood on. */
const blockedRecord = (outcome: { readonly diagnostics: readonly string[] }) =>
  outcome.diagnostics
    .flatMap((entry) => {
      try {
        return [JSON.parse(entry) as Record<string, unknown>];
      } catch {
        return [];
      }
    })
    .find((entry) => entry["phase"] === "blocked");

/** The result of the call `callId` that the minter reads in `request`, parsed. */
const resultOf = (request: ModelRequest | undefined, callId: string): unknown => {
  const item = (Array.isArray(request?.input) ? request.input : []).find(
    (entry) => entry.type === "function_call_result" && entry.callId === callId,
  ) as { readonly output?: unknown } | undefined;
  const output = item?.output;
  return JSON.parse(
    typeof output === "string"
      ? output
      : typeof output === "object" && output !== null && "text" in output
        ? String(output.text)
        : JSON.stringify(output),
  );
};
/** A host check's refusal the minter fixes in its metadata: variants a Kernel script can't run. */
const variantsUnsupported = new MintFailure({
  code: "PublicationUnavailable",
  reason: "variants_unsupported",
});
const hostRefusalPassed =
  "A host check refused a step earlier in this attempt, but a later finish_build got past it, so the build has not ended. Fix the findings the latest refusal names and call finish_build again. Use host_refused only when a host check still refuses a step and nothing left in this attempt can fix it.";
const hostRefusalNamesStep =
  "The host's last refusal, refusedReason, names a step that fixes it in its instruction or rationale, so the build has not ended. Prefer doing that step and calling finish_build again; if publication still cannot pass, you may report host_refused again.";
const hostRefusalRepeated =
  "Your last finish_build sent again, unchanged, a submission the host refused before a later finish_build got past that refusal to Guardian's review, so it is no new refusal and the build has not ended. Prefer fixing what Guardian's latest decision names, then calling finish_build again. Use host_refused only when a host check still refuses a step and nothing left in this attempt can fix it.";
/** finish_build with its own coverage, so a submission after a denial is not the same again. */
const finishAs = (n: number) =>
  call(
    "finish_build",
    { ...finishBuild, coverage: `One actual example, round ${n}.` },
    `finish_${n}`,
  );

// A host check's refusal the minter fixed no longer stands once a later finish_build gets past
// the host's checks to Guardian's review. Guardian's correction is then what stops the build, and
// the minter can still fix it, so host_refused is refused and the build goes on to publish.
it("refuses host_refused once a later finish_build got past the host's refusal to Guardian", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const refusals = [variantsUnsupported, guardianCorrection];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        finishAs(1),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
        finishAs(2),
      ][index] ?? prose("Stopping."),
    {
      publish: () => {
        const refusal = refusals[published++];
        return refusal === undefined
          ? Effect.succeed({ publicationRef: "published_revision", diagnostics: [] })
          : Effect.fail(refusal);
      },
    },
  );
  const outcome = await f.run();
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({ build: "published" });
  expect(published).toBe(3);
  expect(resultOf(f.requests[2], "finish_0")).toMatchObject({ reason: "variants_unsupported" });
  expect(resultOf(f.requests[3], "finish_1")).toMatchObject({ code: "ReviewDenied" });
  expect(resultOf(f.requests[4], "report")).toEqual({
    status: "blocked_refused",
    reason: "host_refusal_passed",
    userInputRequired: false,
    instruction: hostRefusalPassed,
  });
});

/** A secret handle in published source, which the minter replaces with a run-time question. */
const secretHandle = new MintFailure({
  code: "PublicationUnavailable",
  reason: "secret_handle",
  screening: { category: "authored_source", path: "src/tool.ts", replacements: 0 },
});

// A host that runs every check on a submission before it answers returns every refusal it found
// at once: the minter reads each one's reason and instruction in that one finish_build result, so
// it fixes them all in one round. A later result names only its own refusals.
it.each([
  {
    basis: "beside another host refusal",
    refusal: { code: "PublicationUnavailable", reason: "variants_unsupported" } as const,
  },
  {
    basis: "beside Guardian's denial",
    refusal: guardianDenialArgs,
  },
])("returns every refusal the host found in one submission $basis", async ({ refusal }) => {
  const refusals = [
    new MintFailure({
      ...refusal,
      alsoRefused: [
        secretHandle,
        new MintFailure({ code: "PublicationUnavailable", reason: "file_readback" }),
        noMatchUntested,
      ],
    }),
    variantsUnsupported,
  ];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [call("execute", pureExample), finishAs(0), finishAs(1), finishAs(2)][index] ??
      prose("Stopping."),
    {
      publish: () => {
        const next = refusals[published++];
        return next === undefined
          ? Effect.succeed({ publicationRef: "published_revision", diagnostics: [] })
          : Effect.fail(next);
      },
    },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({ build: "published" });
  const first = resultOf(f.requests[2], "finish_0") as Record<string, unknown>;
  expect(first).toMatchObject({
    status: "not_published",
    code: refusal.code,
    instruction: expect.stringContaining("alsoRefused"),
  });
  expect(first.alsoRefused).toEqual([
    expect.objectContaining({
      code: "PublicationUnavailable",
      reason: "secret_handle",
      path: "src/tool.ts",
      instruction: expect.stringContaining("src/tool.ts holds a {{secret.…}} handle"),
    }),
    expect.objectContaining({
      code: "PublicationUnavailable",
      reason: "file_readback",
      instruction: expect.stringContaining("outside the host's file service"),
    }),
    // A host's own reason core has no text for says what to do in its rationale.
    { code: "PublicationUnavailable", reason: "no_match_case_untested", instruction: noMatchRationale },
  ]);
  expect(resultOf(f.requests[3], "finish_1")).not.toHaveProperty("alsoRefused");
});

/** A host check's refusal that carries a review of its own, as a host may attach to one. */
const reviewedHostRefusal = new MintFailure({
  code: "PublicationUnavailable",
  reason: "autofill_recipe_not_verified",
  review: { outcome: "deny", rationale: "Fresh sign-in failure." },
});

// A host check's refusal that is the latest publication decision still stands, after Guardian's
// correction and after an earlier refusal a later finish_build got past alike. One that carries a
// review is still the host's refusal, not a finish_build that got past the host's checks.
it.each([
  { basis: "after Guardian's correction", publish: [guardianCorrection, hostCheckRefused] },
  {
    basis: "again after a finish_build got past the first",
    publish: [variantsUnsupported, guardianCorrection, hostCheckRefused],
  },
  { basis: "with a review of its own", publish: [reviewedHostRefusal] },
  {
    basis: "beside Guardian's denial of the same submission",
    publish: [new MintFailure({ ...guardianDenialArgs, alsoRefused: [hostCheckRefused] })],
  },
  {
    basis: "with a review of its own after a finish_build got past the first",
    publish: [variantsUnsupported, guardianCorrection, reviewedHostRefusal],
  },
  // A nested refusal its host no longer marks clears the rationale an earlier marked one kept.
  {
    basis: "nested, no longer marked",
    publish: [
      new MintFailure({
        code: "PublicationUnavailable",
        reason: "input_contract_changed",
        review: { outcome: "deny", rationale: "Fresh sign-in failure." },
        namesStep: true,
      }),
      new MintFailure({
        ...guardianDenialArgs,
        alsoRefused: [
          new MintFailure({ code: "PublicationUnavailable", reason: "input_contract_changed" }),
        ],
      }),
    ],
  },
  // A nested refusal whose rationale is blank names no step, as it would on its own.
  {
    basis: "nested, with a blank rationale",
    publish: [
      new MintFailure({
        ...guardianDenialArgs,
        alsoRefused: [
          new MintFailure({
            code: "PublicationUnavailable",
            reason: "no_match_case_untested" as NonNullable<MintFailure["reason"]>,
            review: { outcome: "deny", rationale: "   " },
          }),
        ],
      }),
    ],
  },
])(
  "ends as host_refused when a host check refused the latest publication $basis",
  async ({ publish }) => {
    const explanation = "A Pomerado check refused publication, so no tool was published.";
    let published = 0;
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", pureExample),
          ...publish.map((_, n) => finishAs(n)),
          call("report_blocked", { reason: "host_refused", explanation }),
        ][index] ?? prose("Stopping."),
      { publish: () => Effect.fail(publish[published++] ?? guardianCorrection) },
    );
    expect(await f.run()).toMatchObject({
      build: "incomplete",
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
    expect(published).toBe(publish.length);
  },
);

/** A host's own publication refusal, by reason, as a host that names more reasons than core sends it. */
const publicationRefused = (reason: string) =>
  new MintFailure({
    code: "PublicationUnavailable",
    reason: reason as NonNullable<MintFailure["reason"]>,
  });

/** A host's own refusal whose step the host names in its review rationale, as core has no text for it. */
const noMatchRationale =
  "Run one live case whose input matches nothing, expecting empty, then call finish_build again with the same executionId.";
const noMatchUntested = new MintFailure({
  code: "PublicationUnavailable",
  reason: "no_match_case_untested" as NonNullable<MintFailure["reason"]>,
  review: { outcome: "deny", rationale: noMatchRationale },
});
const listLimitRationale =
  "Add live test cases that set limit below and above the default page, run them on each version, then call finish_build again.";
const listLimitUntested = new MintFailure({
  code: "PublicationUnavailable",
  reason: "list_limit_untested" as NonNullable<MintFailure["reason"]>,
  review: { outcome: "deny", rationale: listLimitRationale },
});
const metadataNotEnglishRationale =
  "These don't read as English: name, description. Write each in English, then call finish_build again with the same executionId.";
const metadataNotEnglish = new MintFailure({
  code: "PublicationUnavailable",
  reason: "metadata_not_english" as NonNullable<MintFailure["reason"]>,
  review: { outcome: "deny", rationale: metadataNotEnglishRationale },
});
const ownOptionRationale =
  "Select the list's option with pickValue, then run that code again and call finish_build with the new executionId.";
const ownOptionPick = new MintFailure({
  code: "PublicationUnavailable",
  reason: "own_option_pick" as NonNullable<MintFailure["reason"]>,
  review: { outcome: "deny", rationale: ownOptionRationale },
});
const missingReceiptRationale =
  "Name a run this attempt made in finish_build, then call finish_build again.";
const missingReceipt = new MintFailure({
  code: "PublicationUnavailable",
  reason: "missing_execution_receipt",
  review: { outcome: "deny", rationale: missingReceiptRationale },
});
const savedCasesDeniedRationale =
  "Guardian denied running this source on a, b. Change the code so that running it on those inputs only reads, then call finish_build again.";
const savedCasesDenied = new MintFailure({
  code: "PublicationUnavailable",
  reason: "regression_inputs_not_rerun" as NonNullable<MintFailure["reason"]>,
  review: { outcome: "deny", rationale: savedCasesDeniedRationale },
});

// A host refusal whose instruction or rationale names the step that fixes it is no reason the
// build cannot go on: the first host_refused report after it is refused with that step, and a
// second is accepted, so a minter that still cannot get past it can stop. Core's own refusal
// carries the step in its instruction; a host's refusal core has no text for carries it in its
// rationale, and the generic instruction core gives it is not repeated.
it.each([
  {
    refusal: variantsUnsupported,
    reason: "variants_unsupported",
    step: {
      refusalInstruction: expect.stringContaining(
        "Either remove supportedVariants from the tool's metadata",
      ),
    },
    absent: "refusalRationale",
  },
  {
    refusal: noMatchUntested,
    reason: "no_match_case_untested",
    step: { refusalRationale: noMatchRationale },
    absent: "refusalInstruction",
  },
  // A registry refusal the minter was told it may fix names its fix too.
  {
    refusal: new MintFailure({
      code: "PublicationUnavailable",
      reason: "registry_conflict",
      registryIssue: "contract_breaking",
      registryProblem: "status (output widened)",
    }),
    reason: "registry_conflict",
    step: { refusalInstruction: expect.stringContaining("Restore each named output") },
    absent: "refusalRationale",
  },
  // A host refusal listed beside Guardian's denial of the same submission names its fix too.
  {
    refusal: new MintFailure({ ...guardianDenialArgs, alsoRefused: [variantsUnsupported] }),
    reason: "variants_unsupported",
    step: {
      refusalInstruction: expect.stringContaining(
        "Either remove supportedVariants from the tool's metadata",
      ),
    },
    absent: "refusalRationale",
  },
  {
    refusal: new MintFailure({ ...guardianDenialArgs, alsoRefused: [noMatchUntested] }),
    reason: "no_match_case_untested",
    step: { refusalRationale: noMatchRationale },
    absent: "refusalInstruction",
  },
  {
    refusal: listLimitUntested,
    reason: "list_limit_untested",
    step: { refusalRationale: listLimitRationale },
    absent: "refusalInstruction",
  },
  {
    refusal: metadataNotEnglish,
    reason: "metadata_not_english",
    step: { refusalRationale: metadataNotEnglishRationale },
    absent: "refusalInstruction",
  },
  {
    refusal: ownOptionPick,
    reason: "own_option_pick",
    step: { refusalRationale: ownOptionRationale },
    absent: "refusalInstruction",
  },
  {
    refusal: missingReceipt,
    reason: "missing_execution_receipt",
    step: { refusalRationale: missingReceiptRationale },
    absent: "refusalInstruction",
  },
  // A host's hold of a repair whose saved test inputs Guardian denied running names its fix too.
  {
    refusal: savedCasesDenied,
    reason: "regression_inputs_not_rerun",
    step: { refusalRationale: savedCasesDeniedRationale },
    absent: "refusalInstruction",
  },
  // A host refusal core does not list names its fix when its host marks it so.
  {
    refusal: new MintFailure({
      code: "PublicationUnavailable",
      reason: "varied_cases_untested" as NonNullable<MintFailure["reason"]>,
      review: { outcome: "deny", rationale: savedCasesDeniedRationale },
      namesStep: true,
    }),
    reason: "varied_cases_untested",
    step: { refusalRationale: savedCasesDeniedRationale },
    absent: "refusalInstruction",
  },
  // So does one core has its own text for, beside Guardian's denial of the same submission.
  {
    refusal: new MintFailure({
      ...guardianDenialArgs,
      alsoRefused: [
        new MintFailure({
          code: "PublicationUnavailable",
          reason: "input_contract_changed",
          review: { outcome: "deny", rationale: savedCasesDeniedRationale },
          namesStep: true,
        }),
      ],
    }),
    reason: "input_contract_changed",
    step: { refusalRationale: savedCasesDeniedRationale },
    absent: "refusalInstruction",
  },
  {
    refusal: publicationRefused("source_changed_since_example"),
    reason: "source_changed_since_example",
    step: {
      refusalInstruction: expect.stringContaining("Run the example again on the current source"),
    },
    absent: "refusalRationale",
  },
  // A host's refusal of a receipt that isn't one names the run to publish, as the harness's does.
  {
    refusal: publicationRefused("receipt_incomplete"),
    reason: "receipt_incomplete",
    step: {
      refusalInstruction: expect.stringContaining(
        "Run an example on the current source that completes",
      ),
    },
    absent: "refusalRationale",
  },
])(
  "refuses the first host_refused after a $refusal.code naming $reason, which names its fix, and accepts a second",
  async ({ refusal, reason, step, absent }) => {
    const explanation = "A Pomerado check refused publication, so no tool was published.";
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", pureExample),
          finishAs(0),
          call("report_blocked", { reason: "host_refused", explanation }, "first"),
          call("report_blocked", { reason: "host_refused", explanation }, "second"),
        ][index] ?? prose("Stopping."),
      { publish: () => Effect.fail(refusal) },
    );
    const outcome = await f.run();
    const first = resultOf(f.requests[3], "first");
    expect(first).toEqual({
      status: "blocked_refused",
      reason: "host_refusal_names_step",
      refusedReason: reason,
      ...step,
      userInputRequired: false,
      instruction: hostRefusalNamesStep,
    });
    expect(first).not.toHaveProperty(absent);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
    expect(blockedRecord(outcome)).toMatchObject({
      hostRefusals: [{ source: "publication", reason }],
    });
  },
);

// A write's refusal for source changed since its example gets core's generic text, so nested
// beside Guardian's denial it gets none: the earlier refusal's instruction never stands for it.
it("sends host_refused back without an earlier refusal's instruction after a nested one with none", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const refusals = [
    publicationRefused("source_changed_since_example"),
    new MintFailure({
      ...guardianDenialArgs,
      alsoRefused: [publicationRefused("source_changed_since_example")],
    }),
  ];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...pureExample, purpose: "act" }),
        finishAs(0),
        finishAs(1),
        call("report_blocked", { reason: "host_refused", explanation }, "first"),
      ][index] ?? prose("Stopping."),
    { publish: () => Effect.fail(refusals[published++] ?? guardianCorrection) },
    { effect: "write", siteOrigin: "https://shop.example.test" },
  );
  await f.run();
  const first = resultOf(f.requests[4], "first");
  expect(first).toMatchObject({
    reason: "host_refusal_names_step",
    refusedReason: "source_changed_since_example",
  });
  expect(first).not.toHaveProperty("refusalInstruction");
});

// finish_build naming a run that is no receipt, such as one the attempt never made, was refused
// with no next step and recorded no host refusal, so a host_refused report after it was refused
// and the build could end only under another reason, such as the caller's input. The refusal now
// names the run to publish, and a host_refused report on it goes back once with that step, then
// stands.
it("names the next step after finish_build names no receipt, and takes host_refused on it", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        call("finish_build", { ...finishBuild, executionId: "execution_unknown" }, "finish"),
        call("report_blocked", { reason: "host_refused", explanation }, "first"),
        call("report_blocked", { reason: "host_refused", explanation }, "second"),
      ][index] ?? prose("Stopping."),
  );
  const outcome = await f.run();
  const step = expect.stringContaining("Run an example on the current source that completes");
  expect(resultOf(f.requests[2], "finish")).toMatchObject({
    status: "not_published",
    reason: "missing_receipt",
    instruction: step,
  });
  expect(resultOf(f.requests[3], "first")).toMatchObject({
    reason: "host_refusal_names_step",
    refusedReason: "missing_receipt",
    refusalInstruction: step,
  });
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "host_refused", explanation },
    stopReason: "host_refused",
  });
  expect(blockedRecord(outcome)).toMatchObject({
    hostRefusals: [{ source: "publication", reason: "missing_receipt" }],
  });
});

// Once a finish_build reached Guardian and was denied, a later one naming a run that is no receipt
// makes no host refusal: Guardian's denial is what stops the build, so host_refused is refused.
it("takes no host_refused on a receipt refusal while Guardian's denial of a publication stands", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        call("finish_build", { ...finishBuild, executionId: "execution_unknown" }, "finish"),
        call("report_blocked", { reason: "host_refused", explanation }, "first"),
        call("report_blocked", { reason: "host_refused", explanation }, "second"),
      ][index] ?? prose("Stopping."),
    { publish: () => Effect.fail(guardianCorrection) },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests[3], "finish")).toMatchObject({ reason: "missing_receipt" });
  expect(resultOf(f.requests[4], "first")).toMatchObject({ reason: "host_not_refused" });
  expect(resultOf(f.requests[5], "second")).toMatchObject({ reason: "host_not_refused" });
  expect(outcome).not.toHaveProperty("blocked");
});

it("offers a host-checked repair handoff instead of asking a short repair to publish", async () => {
  let requests = 0;
  const f = await fixture(
    (_request, index) =>
      index === 0
        ? prose("I could not finish this read.")
        : index === 1
          ? call("handoff_repair", { intent: "No eligible read can finish now." }, "handoff")
          : prose("Stopping."),
    {
      handoffRepair: Effect.sync(() => requests++).pipe(
        Effect.zipRight(Effect.fail(new MintFailure({ code: "ScopeDenied" }))),
      ),
    },
    { mode: "maintenance" },
  );
  await f.run();
  expect(JSON.stringify(f.requests[1]?.input)).toContain("use handoff_repair");
  expect(requests).toBe(1);
  expect(resultOf(f.requests[2], "handoff")).toMatchObject({ code: "ScopeDenied" });
});

// A host's refusal core has no text for names no step unless it carries a rationale: the report
// is taken at once, as before.
it.each([{ refusal: "no_match_case_untested" }])("takes host_refused at once after $refusal with no rationale", async ({ refusal }) => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    { publish: () => Effect.fail(publicationRefused(refusal)) },
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "host_refused", explanation } });
});

// A read-back that ran another file in a write session with no act step left names no step that
// can fix it, so a host_refused report on it is taken at once and names it.
it("takes host_refused at once after a read-back no step left can repeat", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    {
      publish: () =>
        Effect.fail(
          new MintFailure({ code: "PublicationUnavailable", reason: "read_back_unrepeatable" }),
        ),
    },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests[2], "finish_0")).toMatchObject({
    status: "not_published",
    reason: "read_back_unrepeatable",
    instruction: expect.stringContaining("host_refused") as unknown,
  });
  expect(outcome).toMatchObject({ blocked: { reason: "host_refused", explanation } });
  expect(blockedRecord(outcome)).toMatchObject({
    hostRefusals: [{ source: "publication", reason: "read_back_unrepeatable" }],
  });
});

// A tool another publication advanced is a fixable registry refusal whose instruction offers ending
// the build, so it names no step: the report is taken at once.
it("takes host_refused at once after a registry refusal that offers ending the build", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    {
      publish: () =>
        Effect.fail(
          new MintFailure({
            code: "PublicationUnavailable",
            reason: "registry_conflict",
            registryIssue: "generation_moved",
          }),
        ),
    },
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "host_refused", explanation } });
});

// A sign-in screen the host refused because the password's fills are spent stands beside a refusal
// that names its step, so the report is taken at once.
it("takes host_refused at once when a refused password refill stands beside a named step", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    { publish: () => Effect.fail(variantsUnsupported), signInRefillRefused: () => true },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({ blocked: { reason: "host_refused", explanation } });
  expect(blockedRecord(outcome)).toMatchObject({
    hostRefusals: [
      { source: "publication", reason: "variants_unsupported" },
      { source: "sign_in_refill" },
    ],
  });
});

// The step a refusal names is offered once per reason: after it, the same refusal again, as when
// the minter took the step and the host still refused, takes the report at once.
it("takes host_refused at once when a refusal whose step was offered refuses again", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        call("report_blocked", { reason: "host_refused", explanation }, "first"),
        finishAs(1),
        call("report_blocked", { reason: "host_refused", explanation }, "second"),
      ][index] ?? prose("Stopping."),
    {
      publish: () => {
        published++;
        return Effect.fail(variantsUnsupported);
      },
    },
  );
  const outcome = await f.run();
  expect(published).toBe(2);
  expect(resultOf(f.requests[3], "first")).toMatchObject({ reason: "host_refusal_names_step" });
  expect(outcome).toMatchObject({ blocked: { reason: "host_refused" } });
});

// A refusal whose step is not the latest host refusal gets no extra round: a host check that
// refused later, with no step of its own, stands as before.
it("takes host_refused at once when a refusal with no named step is the latest", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const refusals = [variantsUnsupported, hostCheckRefused];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        finishAs(1),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    { publish: () => Effect.fail(refusals[published++] ?? hostCheckRefused) },
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "host_refused", explanation } });
});

// A host refusal the minter brings about by sending a submission the host already refused, with
// nothing changed, after a later finish_build got past that refusal to Guardian, is the same
// refusal again, not a new one: it gives host_refused no basis, so the build goes on from
// Guardian's decision and publishes once the minter fixes it.
it("grants no host_refused basis to a host refusal of a submission repeated unchanged", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const refusals = [hostCheckRefused, guardianCorrection, hostCheckRefused];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        finishAs(1),
        call("report_blocked", { reason: "host_refused", explanation }, "passed"),
        call(
          "finish_build",
          { ...finishBuild, coverage: "One actual example, round 0." },
          "repeat",
        ),
        call("report_blocked", { reason: "host_refused", explanation }, "repeated"),
        finishAs(2),
      ][index] ?? prose("Stopping."),
    {
      publish: () => {
        const refusal = refusals[published++];
        return refusal === undefined
          ? Effect.succeed({ publicationRef: "published_revision", diagnostics: [] })
          : Effect.fail(refusal);
      },
    },
  );
  const outcome = await f.run();
  expect(published).toBe(4);
  expect(resultOf(f.requests[4], "passed")).toMatchObject({ reason: "host_refusal_passed" });
  expect(resultOf(f.requests[5], "repeat")).toMatchObject({
    reason: "autofill_recipe_not_verified",
  });
  expect(resultOf(f.requests[6], "repeated")).toEqual({
    status: "blocked_refused",
    reason: "host_refusal_repeated",
    userInputRequired: false,
    instruction: hostRefusalRepeated,
  });
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({ build: "published" });
});

// What the latest finish_build did decides: once a later finish_build is refused before
// publication, the repeat is no longer the last one, and the report is refused as for any host
// refusal a finish_build got past.
it("refuses host_refused as passed once a finish_build follows the repeated submission", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const refusals = [hostCheckRefused, guardianCorrection, hostCheckRefused];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        finishAs(1),
        call("finish_build", { ...finishBuild, coverage: "One actual example, round 0." }, "repeat"),
        call("finish_build", { ...finishBuild, coverage: "One actual example, round 1." }, "denied"),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    { publish: () => Effect.fail(refusals[published++] ?? hostCheckRefused) },
  );
  const outcome = await f.run();
  expect(published).toBe(3);
  expect(resultOf(f.requests[5], "denied")).toMatchObject({ reason: "unchanged_since_denial" });
  expect(resultOf(f.requests[6], "report")).toMatchObject({ reason: "host_refusal_passed" });
  expect(outcome).not.toHaveProperty("blocked");
});

// The same host refusal of a changed submission is a new refusal, and host_refused stands on it.
it("keeps a host_refused basis on a host refusal of a changed submission", async () => {
  const explanation = "A Pomerado check refused publication, so no tool was published.";
  const refusals = [hostCheckRefused, guardianCorrection, hostCheckRefused];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        finishAs(0),
        finishAs(1),
        finishAs(2),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    { publish: () => Effect.fail(refusals[published++] ?? hostCheckRefused) },
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "host_refused", explanation } });
});

const moveSite = [
  call("request_input", {
    questions: [{ id: "move", type: "confirm", prompt: "May the build move to the sister site?" }],
  }),
  call(
    "mint_update",
    {
      summary: "Build on the sister site.",
      changes: [{ setting: "site", origin: "https://other.example.test" }],
      confirmedBy: ["move"],
      recommend: "update",
      intent: "The owner confirmed the task lives on the sister site.",
    },
    "update",
  ),
];

const signIn = call("execute", { ...pureExample, purpose: "authenticate", target: "liveBrowser" });
/** A sign-in the host refused to type into: the login would go where credentials may not. */
const credentialTargetRefused = new MintFailure({
  code: "Unavailable",
  authentication: { phase: "credential_submit", code: "CredentialTargetRefused" },
});
/** The minter gives up the refused sign-in, so its blocked ending is no longer held back. */
const giveUpSignIn = call("abandon_sign_in", { intent: "The host refused the sign-in form." });

// The host's refusal of a sign-in or of a task update is on record too, and a policy report that
// stands only on a host refusal is refused with the way to host_refused.
it.each([
  {
    basis: "a sign-in",
    steps: [signIn, giveUpSignIn],
    record: { source: "sign_in_step", code: "CredentialTargetRefused" },
  },
  {
    basis: "a site change",
    steps: moveSite,
    record: { source: "task_update", reason: "change_unsupported" },
  },
])("ends as host_refused after the host refused $basis", async ({ steps, record }) => {
  const explanation = "A Pomerado check refused the step this build needs.";
  const f = await fixture(
    (_request, index) =>
      [
        ...steps,
        call("report_blocked", { reason: "policy", explanation }, "policy"),
        call("report_blocked", { reason: "host_refused", explanation }, "host"),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: () => Effect.fail(credentialTargetRefused),
      abandonSignIn: () => Effect.succeed({ outcome: "abandoned" as const }),
      askInput: () => Effect.succeed({ move: { type: "confirm", value: { confirmed: true } } }),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Same task.", reviewId: "r1" }),
      applyTaskUpdate: () =>
        Effect.succeed({
          outcome: "refused" as const,
          reason: "change_unsupported",
          notice: "This build cannot move to that site.",
        }),
    },
    { siteOrigin: "https://shop.example.test" },
  );
  const outcome = await f.run();
  const policy = JSON.stringify(f.requests[steps.length + 1]?.input);
  expect(policy).toContain("policy_not_refused");
  expect(policy).toContain("Use host_refused");
  expect(outcome).toMatchObject({
    blocked: { reason: "host_refused", explanation },
    stopReason: "host_refused",
  });
  expect(blockedRecord(outcome)).toMatchObject({ hostRefusals: [record] });
});

// A refusal of the minter's own request is no host check refusing a step the build needs: the
// minter fixes the request. An authenticate the host's preflight refused, as for a wrong target or
// a missing sign-in step, grants no host_refused ending.
it("grants no host_refused ending for an authenticate the preflight refused", async () => {
  const explanation = "A Pomerado check refused the step this build needs.";
  const f = await fixture(
    (_request, index) =>
      [signIn, call("report_blocked", { reason: "host_refused", explanation })][index] ??
      prose("Stopping."),
    {
      preflight: (submitted) =>
        Effect.succeed(
          submitted.purpose === "authenticate"
            ? { supported: false as const, reason: "The sign-in names no signInStep." }
            : { supported: true as const },
        ),
    },
    { siteOrigin: "https://shop.example.test" },
  );
  const outcome = await f.run();
  expect(outcome).not.toHaveProperty("blocked");
  expect(lastResult(f.requests[2])).toContain("host_not_refused");
});

// A preflight refusal the host marks as its own (`hostRefusal`), which no change to the request
// gets past, is a host check refusing a step the build needs: a host_refused report stands on it,
// and the review of its explanation reads it in the decision ledger.
it("records a preflight refusal the host marks as a host refusal", async () => {
  const explanation = "The host refused the step this build needs before it ran.";
  const reason = "This host does not run this kind of step for this account.";
  const ledgers: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", { ...pureExample, target: "liveBrowser" }, "refused"),
        call("report_blocked", { reason: "host_refused", explanation }, "report"),
      ][index] ?? prose("Stopping."),
    {
      preflight: () => Effect.succeed({ supported: false as const, reason, hostRefusal: true }),
      reviewQuestion: (_candidate, context) =>
        Effect.sync(() => {
          ledgers.push(context?.decisionLedger?.hostRefusals);
          return { outcome: "allow_business" as const, rationale: "The host recorded it." };
        }),
    },
  );
  const outcome = await f.run();
  expect(ledgers).toEqual([
    [{ tool: "execute", code: "unsupported", reason, atUtc: expect.any(String) }],
  ]);
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "host_refused", explanation },
    stopReason: "host_refused",
  });
  const recorded = { source: "preflight", purpose: "example", target: "liveBrowser" };
  expect(blockedRecord(outcome)).toMatchObject({ hostRefusals: [recorded] });
  // A takeover reads it back from the checkpoint with the same schema.
  expect(Schema.decodeUnknownSync(HostRefusalSource)(recorded)).toEqual(recorded);
});

// A preflight refusal the host also marks `namesStep` names its fix in its reason: the first
// host_refused report right after it goes back once with that reason, and once the same step
// passes preflight, the refusal no longer stands.
it("sends a report back to a preflight refusal that names its step, until the step passes", async () => {
  const explanation = "The host refused the step this build needs before it ran.";
  const reason = "Show the order's total in the confirm question before this step runs.";
  const step = { ...pureExample, target: "liveBrowser" };
  let preflights = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", step, "refused"),
        call("report_blocked", { reason: "host_refused", explanation }, "first"),
        call("execute", step, "fixed"),
        call("report_blocked", { reason: "host_refused", explanation }, "second"),
      ][index] ?? prose("Stopping."),
    {
      preflight: () =>
        Effect.succeed(
          preflights++ === 0
            ? {
                supported: false as const,
                reason,
                hostRefusal: true as const,
                namesStep: true as const,
              }
            : { supported: true as const },
        ),
    },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests[2], "first")).toMatchObject({
    reason: "host_refusal_names_step",
    refusedReason: "preflight",
    refusalInstruction: reason,
  });
  expect(resultOf(f.requests[4], "second")).toMatchObject({ reason: "host_not_refused" });
  expect(outcome).not.toHaveProperty("blocked");
});

const makeWrite = call(
  "mint_update",
  {
    summary: "Make the build a write.",
    changes: [{ setting: "effect", effect: "write" }],
    confirmedBy: ["move"],
    recommend: "update",
    intent: "The owner confirmed the task writes.",
  },
  "update",
);

/** The host refused to type a field of the sign-in screen, by its `check`. */
const autofillRefused = (check: string) =>
  autofillRefusalFailure(
    { check, field: 0, slot: "password", screen: { fields: ["#password"], submit: "#sign-in" } },
    { nothingSubmitted: true },
  );

// A sign-in the host refused because the login would go where credentials may not is a host check
// refusing a step the build needs. A selector the fill could not use, such as a field it did not
// find or one that matched twice, is the minter's to correct: it grants no host_refused ending.
it.each([
  {
    basis: "an unverified destination",
    failure: new MintFailure({
      code: "Unavailable",
      authentication: { phase: "credential_submit", code: "CredentialTargetUnverified" },
    }),
    ends: true,
  },
  { basis: "the fill's destination check", failure: autofillRefused("destination"), ends: true },
  { basis: "a field it did not find", failure: autofillRefused("not_found"), ends: false },
  {
    basis: "a selector that matched twice",
    failure: autofillRefused("ambiguous_match"),
    ends: false,
  },
])("ends as host_refused after a sign-in refused for $basis: $ends", async ({ failure, ends }) => {
  const explanation = "A Pomerado check refused the sign-in this build needs.";
  const f = await fixture(
    (_request, index) =>
      [signIn, giveUpSignIn, call("report_blocked", { reason: "host_refused", explanation })][
        index
      ] ?? prose("Stopping."),
    {
      reviewAndExecute: () => Effect.fail(failure),
      abandonSignIn: () => Effect.succeed({ outcome: "abandoned" as const }),
    },
    { siteOrigin: "https://shop.example.test" },
  );
  const outcome = await f.run();
  expect(JSON.stringify(f.requests[2]?.input)).toContain("sign_in_abandoned");
  if (ends)
    expect(outcome).toMatchObject({
      blocked: { reason: "host_refused", explanation },
      stopReason: "host_refused",
    });
  else {
    expect(outcome).not.toHaveProperty("blocked");
    expect(lastResult(f.requests[3])).toContain("host_not_refused");
  }
});

// The harness's own refusal of a task update, such as a site change in a build with no site or a
// write build made a write again, refuses the minter's request, which it can fix. Only a change
// the host refused to apply is a host check refusing a step: these grant no host_refused ending.
it.each([
  { refusal: "offline_build", steps: moveSite, request: {} },
  {
    refusal: "already_write",
    steps: [moveSite[0], makeWrite],
    request: { effect: "write", siteOrigin: "https://shop.example.test" },
  },
] as const)(
  "grants no host_refused ending for an update the harness refused as $refusal",
  async ({ refusal, steps, request }) => {
    const explanation = "A Pomerado check refused the step this build needs.";
    const f = await fixture(
      (_request, index) =>
        [...steps, call("report_blocked", { reason: "host_refused", explanation })][index] ??
        prose("Stopping."),
      {
        askInput: () => Effect.succeed({ move: { type: "confirm", value: { confirmed: true } } }),
        reviewTaskUpdate: () =>
          Effect.succeed({ outcome: "allow" as const, rationale: "Same task.", reviewId: "r1" }),
        applyTaskUpdate: () =>
          Effect.succeed({
            outcome: "refused" as const,
            reason: "change_unsupported",
            notice: "This build cannot take that change.",
          }),
      },
      request,
    );
    const outcome = await f.run();
    expect(JSON.stringify(f.requests[2]?.input)).toContain(`\\"reason\\":\\"${refusal}\\"`);
    expect(outcome).not.toHaveProperty("blocked");
    expect(lastResult(f.requests[3])).toContain("host_not_refused");
  },
);

// A minter that stops answering with tools says why in its last answer. Its caller reads that
// answer only after the pipeline a blocked explanation takes: host-private values removed and
// Guardian's review of a blocked outcome allowing it.
it("ends three tool-free answers as final_text_without_tool, with the reviewed last answer", async () => {
  const reviewed: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      index < 2
        ? prose("Still looking.")
        : prose("The site lists no prices for account acct-7731 without a membership."),
    {
      redactCallerText: (text) => text.replaceAll("acct-7731", "[account]"),
      reviewQuestion: (candidate, context) =>
        Effect.sync(() => {
          reviewed.push({ candidate, blockedOutcome: context?.blockedOutcome });
          return { outcome: "allow_business" as const, rationale: "Plain." };
        }),
    },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    stopReason: "final_text_without_tool",
    stopExplanation: "The site lists no prices for account [account] without a membership.",
  });
  expect(JSON.stringify(reviewed)).not.toContain("acct-7731");
  expect(reviewed).toEqual([expect.objectContaining({ blockedOutcome: true })]);
});

it.each(["unsafe", "misdescribed", undefined] as const)(
  "keeps no last answer Guardian did not allow, revised once (reword labelled %s)",
  async (label) => {
    const f = await fixture(() => prose("Call 555-0100 to finish this request."), {
      reviewQuestion: () =>
        Effect.succeed({
          outcome: "reword" as const,
          rationale: "It passes on a phone number.",
          ...(label === undefined ? {} : { label }),
        }),
    });
    const outcome = await f.run();
    expect(outcome.stopReason).toBe("final_text_without_tool");
    expect(outcome).not.toHaveProperty("stopExplanation");
    expect(JSON.stringify(outcome)).not.toContain("555-0100");
    expect(f.requests).toHaveLength(4);
  },
);

// Guardian's reword of a stopped build's last answer, for anything but its wording, dropped the
// answer: the minter never heard why, so its caller read no reason at all. The minter now revises
// it once, with no tool allowed, and the revision Guardian allows reaches the caller.
it("revises a last answer Guardian reworded as misdescribed once, and keeps the allowed revision", async () => {
  const first = "The execution provider failed every start and the page was published.";
  const revised = "The page contents could not be verified, and nothing was changed.";
  const reviewed: unknown[] = [];
  const f = await fixture((_request, index) => prose(index < 3 ? first : revised), {
    reviewQuestion: (candidate) =>
      Effect.sync(() => {
        reviewed.push(candidate.questions[0]?.prompt);
        return reviewed.length === 1
          ? {
              outcome: "reword" as const,
              label: "misdescribed" as const,
              rationale: "Say only that the page contents could not be verified.",
            }
          : { outcome: "allow_business" as const, rationale: "Plain and supported." };
      }),
  });
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    stopReason: "final_text_without_tool",
    stopExplanation: revised,
  });
  expect(reviewed).toEqual([first, revised]);
  expect(f.requests).toHaveLength(4);
  expect(f.requests[3]?.modelSettings.toolChoice).toBe("none");
  expect(JSON.stringify(f.requests[3]?.input)).toContain(
    "Guardian did not let your last answer reach the caller as the reason this build stopped. Its rationale: Say only that the page contents could not be verified. Reply once, without a tool call, with a revised explanation for the caller that follows the rationale. Prefer plain facts the record shows over internal names. The build ends after this reply.",
  );
  expect(outcome.diagnostics).toContainEqual(
    expect.stringContaining('"explanationShown":true,"explanationRevision":"kept"'),
  );
});

// The revision may call no tool: the request allows none, and a call the model sends anyway runs
// nothing and leaves no answer.
it("runs no tool the revision of a reworded last answer calls, and keeps no answer", async () => {
  const f = await fixture(
    (_request, index) => (index < 3 ? prose("Stopping.") : call("execute", pureExample)),
    {
      reviewQuestion: () =>
        Effect.succeed({
          outcome: "reword" as const,
          label: "misdescribed" as const,
          rationale: "Say what the record shows.",
        }),
    },
  );
  const outcome = await f.run();
  expect(outcome.stopReason).toBe("final_text_without_tool");
  expect(outcome).not.toHaveProperty("stopExplanation");
  expect(f.requests).toHaveLength(4);
  expect(f.counts().executed).toBe(0);
});

// A last answer that says the host's own sandbox never started is true only against the host's
// record, which its review never had: the execution failed before dispatch and came back as the
// minter's answer, not a refusal. The review now reads the host's answers the minter read.
it("reviews the last answer against the host's own answers in the decision ledger", async () => {
  const notStarted = new MintFailure({
    code: "Unavailable",
    reason: "executor_unavailable",
    execution: { phase: "prepare", reason: "isolation_unverified", dispatch: "not_sent", stage: "setup" },
  });
  const noExit = "No other exit is left for this attempt's browser.";
  const notSubmitted = "No screen was submitted after the host filled the login.";
  const ledgers: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample, "example"),
        call("request_browser_recovery", { intent: "The site refused this browser." }),
        call(
          "execute",
          { ...authenticate, signInStep: { signedIn: { selector: "#account", urlPath: null, openPath: null } } },
          "signed_in",
        ),
      ][index] ?? prose("The host's sandbox never started, so nothing ran."),
    {
      autofillSignIn: true,
      entryNavigation: () => ({
        state: "opened" as const,
        outcome: "http_error" as const,
        requestedUrl: "https://shop.example.test/",
        resolvedUrl: "https://shop.example.test/",
        redirects: [],
        status: 403,
      }),
      reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) =>
        submitted.purpose === "example"
          ? Effect.fail(notStarted)
          : beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
              Effect.as({
                ...signInCheck("failed"),
                observations: {
                  result: {
                    output: {
                      value: { signedIn: false, failed: "credentials_not_submitted", nextStep: notSubmitted },
                    },
                  },
                },
              }),
            ),
      requestBrowserRecovery: () =>
        Effect.succeed({ outcome: "unavailable" as const, reason: "no_proxy_left" as const, notice: noExit }),
      reviewQuestion: (_candidate, context) =>
        Effect.sync(() => {
          ledgers.push(context?.decisionLedger);
          return { outcome: "allow_business" as const, rationale: "The host recorded each failure." };
        }),
    },
  );
  const outcome = await f.run();
  expect(ledgers).toEqual([
    {
      denials: [],
      testFailures: [],
      hostRefusals: [
        {
          tool: "execute",
          code: "Unavailable",
          reason: JSON.stringify({ reason: "isolation_unverified", stage: "setup", dispatch: "not_sent" }),
          atUtc: expect.any(String),
        },
        { tool: "request_browser_recovery", code: "no_proxy_left", reason: noExit, atUtc: expect.any(String) },
        { tool: "execute", code: "credentials_not_submitted", reason: notSubmitted, atUtc: expect.any(String) },
      ],
      entryPageStatus: 403,
    },
  ]);
  expect(outcome).toMatchObject({
    stopReason: "final_text_without_tool",
    stopExplanation: "The host's sandbox never started, so nothing ran.",
  });
});

// A report that the site refused access is true only against the host's record that the site
// blocked the build, which the review of a blocked report now reads in the decision ledger.
it("gives the review of a blocked report the host's record that the site blocked the build", async () => {
  const explanation = "The site refused access to every browser the host could open.";
  const ledgers: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call(
          "report_blocked",
          { reason: "site_lacks_capability", explanation, intent: "The site refused every visit." },
          "report",
        ),
      ][index] ?? prose("Stopping."),
    {
      hostSiteBlocked: () => true,
      reviewQuestion: (_candidate, context) =>
        Effect.sync(() => {
          ledgers.push(context?.decisionLedger);
          return context?.decisionLedger?.siteBlocked === true
            ? { outcome: "allow_business" as const, rationale: "The host recorded the block." }
            : {
                outcome: "reword" as const,
                rationale: "Nothing shows the site refused access.",
                label: "misdescribed" as const,
              };
        }),
    },
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "site_lacks_capability", explanation },
  });
  expect(ledgers).toEqual([{ denials: [], testFailures: [], siteBlocked: true }]);
});

it("keeps a last answer Guardian asked only to word differently", async () => {
  const f = await fixture(() => prose("The check page came back and the search never ran."), {
    reviewQuestion: () =>
      Effect.succeed({
        outcome: "reword" as const,
        rationale: "Say it more plainly.",
        label: "unclear" as const,
      }),
  });
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    stopReason: "final_text_without_tool",
    stopExplanation: "The check page came back and the search never ran.",
  });
});

// A last answer that says the host refused the build's steps is true only against the host's own
// record. Its review reads the decision ledger a blocked report's review reads, with the host's
// hold on a live step and its refusal of the blocked report beside the refused execution. The
// report refused again and again keeps one entry, so the execution's refusals stay in the ledger.
it("reviews the last answer against the host's refusals in the decision ledger", async () => {
  const explanation = "The host refused the save step and would not take a blocked report.";
  const refusedStep = "Nothing was executed: a host check refuses this step while it fails.";
  const hold = "This build has not signed in yet, so example does not run in the browser.";
  const ledgers: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample, "refused"),
        call("execute", { ...pureExample, target: "liveBrowser" }, "held"),
        ...Array.from({ length: 8 }, (_, report) =>
          call("report_blocked", { reason: "host_refused", explanation }, `report_${report}`),
        ),
      ][index] ?? prose(explanation),
    {
      preflight: (submitted) =>
        submitted.target === "liveBrowser"
          ? Effect.fail(
              new MintFailure({ code: "ReconciliationRequired", recoveryGate: { reason: hold } }),
            )
          : Effect.succeed({ supported: true }),
      reviewAndExecute: () =>
        Effect.succeed({
          executionId: "execution_refused",
          status: "unsupported" as const,
          effect: "not_sent" as const,
          observations: refusedStep,
        }),
      reviewQuestion: (_candidate, context) =>
        Effect.sync(() => {
          ledgers.push(context?.decisionLedger);
          return context?.decisionLedger?.hostRefusals?.length === 3
            ? { outcome: "allow_business" as const, rationale: "The host recorded each refusal." }
            : { outcome: "reword" as const, rationale: "No such refusal is on record." };
        }),
    },
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[3])).toContain("host_not_refused");
  expect(ledgers).toEqual([
    {
      denials: [],
      testFailures: [],
      hostRefusals: [
        { tool: "execute", code: "unsupported", reason: refusedStep, atUtc: expect.any(String) },
        {
          tool: "execute",
          code: "ReconciliationRequired",
          reason: hold,
          atUtc: expect.any(String),
        },
        {
          tool: "report_blocked",
          code: "host_not_refused",
          reason: JSON.stringify({ reported: "host_refused" }),
          atUtc: expect.any(String),
        },
      ],
    },
  ]);
  expect(outcome).toMatchObject({
    build: "incomplete",
    stopReason: "final_text_without_tool",
    stopExplanation: explanation,
  });
});

it("ends an attempt that spent its model calls as turn_budget_spent", async () => {
  const f = await fixture(
    () => call("read_source", { path: "src/tool.ts", offset: null, limit: null }),
    {},
    {},
    { modelCallCapacity: 4, segmentTurns: 2 },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    stopReason: "turn_budget_spent",
  });
  expect(outcome).not.toHaveProperty("hostFailure");
});

it("names a published build's ending with no stop reason", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", {
          purpose: "example",
          target: "pureFiles",
          entrypoint: "src/tool.ts",
          fixtureRefs: [],
          caseFilter: [],
          maxWorkers: 1,
          timeoutSeconds: 30,
        }),
        call("finish_build", {
          entrypoint: "src/tool.ts",
          executionId: "execution_one",
          metadata: { name: "read_public", description: "Read public data" },
          coverage: "One actual example.",
        }),
      ][index] ?? prose(),
  );
  const outcome = await f.run();
  expect(outcome.build).toBe("published");
  expect(outcome).not.toHaveProperty("stopReason");
});

// Guardian's public reason for a denial reaches the caller screened like their other text, and the
// private rationale never does.
it("carries Guardian's screened public reason on a publication denial", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", {
          purpose: "example",
          target: "pureFiles",
          entrypoint: "src/tool.ts",
          fixtureRefs: [],
          caseFilter: [],
          maxWorkers: 1,
          timeoutSeconds: 30,
        }),
        call("finish_build", {
          entrypoint: "src/tool.ts",
          executionId: "execution_one",
          metadata: { name: "read_public", description: "Read public data" },
          coverage: "One actual example.",
        }),
      ][index] ?? prose("Stopping."),
    {
      redactCallerText: (text) => text.replaceAll("acct-7731", "[account]"),
      publish: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: {
              outcome: "deny",
              reason: "privacy",
              reviewId: "review_denied",
              rationale: "Private rationale: src/tool.ts hard-codes a member number.",
              findings: [],
              publicReason: "The tool for acct-7731 would have published private details.",
            },
          }),
        ),
    },
  );
  const outcome = await f.run();
  expect(outcome.publicationDenial).toEqual({
    reason: "privacy",
    publicReason: "The tool for [account] would have published private details.",
  });
  // What a caller reads; the host's own diagnostics keep the review as it came.
  expect(JSON.stringify([outcome.summary, outcome.publicationDenial])).not.toContain(
    "Private rationale",
  );
});

const authenticate = {
  purpose: "authenticate",
  target: "liveBrowser",
  entrypoint: "src/tool.ts",
  fixtureRefs: [],
  caseFilter: [],
  maxWorkers: 1,
  timeoutSeconds: 30,
};

const accountLocked = new MintFailure({
  code: "Unavailable",
  authentication: {
    phase: "credential_submit",
    code: "AccountLocked",
    afterSubmission: true,
  },
});

// The site said the account is locked: no retry or correction gets past it, so the build ends at
// once, typed, with words its owner can act on and no operator code.
it("ends a sign-in the site refused for its account as account_locked", async () => {
  const f = await fixture(
    (_request, index) =>
      index === 0 ? call("execute", authenticate) : prose("The account is locked."),
    { reviewAndExecute: () => Effect.fail(accountLocked) },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    recoveryReason: "sign_in_unavailable",
    stopReason: "account_locked",
  });
  expect(outcome.summary).toContain("locked, suspended or disabled");
  expect(outcome.summary).not.toMatch(/AccountLocked|credential_submit|receipts/u);
  // The build ends with the failed sign-in itself, with no further model call.
  expect(f.requests).toHaveLength(1);
});

// A sign-in that failed for good while an earlier receipt might still publish used to leave the
// minter no ending: report_blocked was refused as an unresolved sign-in. It now ends the build
// with the sign-in's own result.
it("lets the minter end the build once sign-in is unavailable and a receipt was held back", async () => {
  let executions = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", {
          purpose: "example",
          target: "pureFiles",
          entrypoint: "src/tool.ts",
          fixtureRefs: [],
          caseFilter: [],
          maxWorkers: 1,
          timeoutSeconds: 30,
        }),
        call("execute", authenticate, "sign_in"),
        call("report_blocked", {
          reason: "site_lacks_capability",
          explanation: "The account page cannot be reached without signing in.",
        }),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        executions++ === 0
          ? beforeDispatch(readAllow).pipe(
              Effect.as({
                executionId: "execution_one",
                status: "completed" as const,
                effect: "verified" as const,
                resultRef: "protected_result",
                observations: { value: "public" },
              }),
            )
          : Effect.fail(accountLocked),
    },
  );
  const outcome = await f.run();
  // report_blocked ended the build at once: no refusal went back for another model call.
  expect(f.requests).toHaveLength(3);
  expect(outcome).toMatchObject({
    build: "incomplete",
    recoveryReason: "sign_in_unavailable",
    stopReason: "account_locked",
  });
  expect(outcome).not.toHaveProperty("blocked");
});

// The owner's summary of a failed sign-in is plain words: never the root cause's code or phase.
it("words a failed sign-in's summary without operator codes", async () => {
  const f = await fixture(
    (_request, index) => (index === 0 ? call("execute", authenticate) : prose("Stopping.")),
    {
      reviewAndExecute: () =>
        Effect.fail(
          new MintFailure({
            code: "Unavailable",
            authentication: {
              phase: "credential_submit",
              code: "AuthenticationFailed",
              afterSubmission: true,
            },
            spentSignIn: "relogin_spent",
          }),
        ),
    },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
  });
  expect(outcome.summary).toContain("could not be signed in");
  expect(outcome.summary).not.toMatch(/AuthenticationFailed|credential_submit|receipts/u);
});

/** A sign-in screen the host filled and submitted: it may have sent the login, and proves nothing. */
const submittedScreen = {
  executionId: "sign_in_screen",
  status: "completed" as const,
  effect: "possible" as const,
  resultRef: "screen_result",
  observations: { step: { outcome: "filled", submit: "clicked" } },
};
/** The host's own check after the sign-in: signed in, or not. */
const signInCheck = (state: "authenticated" | "failed") => ({
  executionId: `sign_in_check_${state}`,
  status: "completed" as const,
  effect: "not_sent" as const,
  resultRef: "check_result",
  authentication: { state, effect: "verified" as const },
  observations: { signedIn: state === "authenticated" },
});
const declinedExample = {
  reason: "site_declined",
  explanation: "The site kept showing its sign-in screen, so it declined this example.",
};

type BlockedReportInput = {
  readonly reason: string;
  readonly explanation: string;
  readonly intent?: string;
};

const repeatReport = (report: BlockedReportInput = declinedExample) => [report, report];

/**
 * A build that signs in through `steps`, one authenticate each, then sends `report`, or each
 * report in order, a model response in that list sent as it is. A step that is
 * a failure fails its authenticate before its dispatch fence, `{ afterFence }` fails it past the
 * fence, `{ request }` sends that request in place of the authenticate, and a function gives the
 * step's result when the step runs.
 */
const signInThenDecline = (
  steps: readonly (object | MintFailure | (() => object))[],
  overrides: Parameters<typeof fixture>[1] = {},
  report: BlockedReportInput | readonly (BlockedReportInput | ModelResponse)[] = declinedExample,
  request?: Parameters<typeof fixture>[2],
) => {
  let executions = 0;
  return fixture(
    (_request, index) =>
      [
        ...steps.map((next, step) =>
          call("execute", "request" in next ? next.request : authenticate, `sign_in_${step}`),
        ),
        ...[report]
          .flat()
          .map((sent, sentIndex) =>
            "output" in sent
              ? sent
              : call(
                  "report_blocked",
                  sent,
                  sentIndex === 0 ? "report_blocked" : `report_blocked_${sentIndex}`,
                ),
          ),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) => {
        const next = steps[executions++] ?? submittedScreen;
        const step = typeof next === "function" ? next() : next;
        if (step instanceof MintFailure) return Effect.fail(step);
        const dispatched = beforeDispatch({ reviewId: "review_sign_in", action: "authentication" });
        return "afterFence" in step && step.afterFence instanceof MintFailure
          ? Effect.zipRight(dispatched, Effect.fail(step.afterFence))
          : dispatched.pipe(Effect.as(step as typeof submittedScreen));
      },
      ...overrides,
    },
    request,
  );
};

// The site accepted the login, but the page load after it showed the sign-in form again: every
// step reported filled and clicked, and nothing confirmed the sign-in. That is no site declining
// the example, so the build ends as sign-in unavailable, in core's session_not_kept words, and
// its caller is never told to change the request.
it("ends a site_declined report as sign-in unavailable while the site did not keep the session", async () => {
  const f = await signInThenDecline([submittedScreen, signInCheck("failed")], {
    signInSessionLoss: () => "session_not_kept",
  });
  const outcome = await f.run();
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({
    build: "incomplete",
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
  });
  expect(outcome.summary).toContain(
    "accepted the login each time, but the signed-in session did not survive the page load",
  );
  // The report ended the build at once, with no further model call.
  expect(f.requests).toHaveLength(3);
});

/** The minter's rejection report the host answered with no rejection marker it saw. */
const rejectionUnconfirmed = {
  executionId: "rejected_report",
  status: "completed" as const,
  effect: "not_sent" as const,
  resultRef: "rejected_result",
  authentication: { state: "failed" as const, effect: "verified" as const },
  observations: { rejected: false, reason: "no_rejection_marker" },
};

// A login the site refused, whose message was gone before the host's rejection check: the host
// reported no rejection marker and an unconfirmed sign-in. site_declined still ends as sign-in
// unavailable, in the plain words a failed sign-in gets, since the host saw no accepted login.
it("ends a site_declined report as sign-in unavailable after a sign-in that never confirmed", async () => {
  const f = await signInThenDecline([submittedScreen, rejectionUnconfirmed], {}, repeatReport());
  const outcome = await f.run();
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
  });
  expect(outcome.summary).toContain("could not be signed in");
  expect(outcome.summary).not.toContain("did not survive");
});

// Every ending that says the site or a check ruled the request out is no truer than site_declined
// while the sign-in never confirmed. A Guardian refusal of an earlier sign-in step, as of a field
// label, made a policy block possible; it ended the build that way after a refused login whose
// message had gone.
const refusedLabel = new MintFailure({
  code: "ReviewDenied",
  review: { outcome: "deny", reviewId: "review_label", rationale: "Wrong field label." },
});
const refusedForm = autofillRefused("destination");
it.each([
  { reason: "site_lacks_capability", first: [], effect: "read" },
  { reason: "site_lacks_capability", first: [], effect: "write" },
  { reason: "policy", first: [refusedLabel], effect: "read" },
] as const)(
  "ends a $reason report as sign-in unavailable while the $effect build's sign-in never confirmed",
  async ({ reason, first, effect }) => {
    const f = await signInThenDecline(
      [...first, submittedScreen, rejectionUnconfirmed],
      {},
      repeatReport({ reason, explanation: "The site's sign-in kept refusing, so this build cannot go on." }),
      { effect },
    );
    const outcome = await f.run();
    expect(outcome).not.toHaveProperty("blocked");
    expect(outcome).toMatchObject({
      recoveryReason: "sign_in_unavailable",
      stopReason: "sign_in_failed",
    });
  },
);

// A sign-in that confirmed still stands when a later sign-in goes unchecked, so the site gap the
// build then reports keeps its own reason, until something shows the site signed out: a signed-in
// check that did not confirm, a session the host saw lost, a step whose automatic sign-in failed,
// or a browser the host replaced, which starts on a new, empty profile.
let browserReplaced = false;
it.each([
  { after: "nothing else", steps: [submittedScreen], ends: { blocked: { reason: "site_lacks_capability" } } },
  {
    after: "a failed signed-in check",
    steps: [signInCheck("failed"), submittedScreen],
    repeat: true,
    ends: { recoveryReason: "sign_in_unavailable" },
  },
  {
    after: "a session the host saw lost",
    steps: [submittedScreen],
    overrides: { signInSessionLoss: () => "session_not_kept" as const },
    ends: { recoveryReason: "sign_in_unavailable" },
  },
  {
    after: "an explore whose automatic sign-in failed",
    steps: [
      {
        request: { ...authenticate, purpose: "explore" },
        afterFence: mintSessionSignInFailure(
          new SessionSignInFailed({
            refusal: "session_sign_in_failed",
            trigger: "signed_out_mid_operation",
            reason: "replay_failed",
          }),
        ),
      },
      submittedScreen,
    ],
    repeat: true,
    ends: { recoveryReason: "sign_in_unavailable" },
  },
  {
    after: "a browser the host replaced",
    steps: [
      () => {
        browserReplaced = true;
        return submittedScreen;
      },
    ],
    overrides: {
      entryNavigation: () =>
        browserReplaced ? { state: "replaced" as const, reason: "recovery" } : undefined,
    },
    repeat: true,
    ends: { recoveryReason: "sign_in_unavailable" },
  },
])("decides a site_lacks_capability report after a confirmed sign-in, $after and an unchecked one", async (row) => {
  browserReplaced = false;
  const report = { reason: "site_lacks_capability", explanation: "The signed-in pages offer no way to do this." };
  const f = await signInThenDecline(
    [submittedScreen, signInCheck("authenticated"), ...row.steps],
    row.overrides,
    row.repeat ? repeatReport(report) : report,
  );
  expect(await f.run()).toMatchObject(row.ends);
});

// A report rewritten to sign-in unavailable still says why the build stopped. Its caller reads the
// minter's explanation only after the pipeline a blocked explanation takes: the login's secrets
// masked, host-private values removed and Guardian's review of a blocked outcome allowing it.
it("keeps the reviewed explanation of a report ended as sign-in unavailable", async () => {
  const reviewed: unknown[] = [];
  const f = await signInThenDecline(
    [submittedScreen, rejectionUnconfirmed],
    {
      projection: portableMintProjection(["Hunter2-secret", "482913"]),
      redactCallerText: (text) => text.replaceAll("acct-7731", "[account]"),
      reviewQuestion: (candidate, context) =>
        Effect.sync(() => {
          reviewed.push({ candidate, blockedOutcome: context?.blockedOutcome });
          return { outcome: "allow_business" as const, rationale: "Plain." };
        }),
    },
    repeatReport({
      reason: "site_lacks_capability",
      explanation:
        "The site asks account acct-7731 for a password (Hunter2-secret was refused) and offers no emailed code such as 482913.",
    }),
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
    stopExplanation:
      "The site asks account [account] for a password ([private] was refused) and offers no emailed code such as [private].",
  });
  expect(JSON.stringify([outcome, reviewed])).not.toMatch(/Hunter2-secret|482913|acct-7731/u);
  expect(reviewed).toEqual([expect.objectContaining({ blockedOutcome: true })]);
});

// Guardian's request for other words goes back to the minter once, as any blocked report's does,
// so the caller can still learn why the sign-in stopped. The revised explanation ends the build
// as sign-in unavailable, with the reason the minter reported.
it("hands a reworded explanation of a report ended as sign-in unavailable back to the minter once", async () => {
  const reviewed: string[] = [];
  const revised = "The site asks for a confirmation link sent by email before it signs in.";
  const f = await signInThenDecline(
    [submittedScreen, rejectionUnconfirmed],
    {
      reviewQuestion: (candidate) =>
        Effect.sync(() => {
          const prompt = candidate.questions[0]?.prompt ?? "";
          reviewed.push(prompt);
          return prompt === revised
            ? { outcome: "allow_business" as const, rationale: "Plain." }
            : { outcome: "reword" as const, rationale: "It names an email address." };
        }),
    },
    [
      ...repeatReport({
        reason: "site_lacks_capability",
        explanation: "The site wants owner@example.test to confirm a link before it signs in.",
      }),
      { reason: "site_lacks_capability", explanation: revised },
    ],
  );
  const outcome = await f.run();
  const handedBack = lastResult(f.requests[4]);
  expect(handedBack).toContain("blocked_explanation_rejected");
  expect(handedBack).toContain("It names an email address.");
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({
    build: "incomplete",
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
    stopReportReason: "site_lacks_capability",
    stopExplanation: revised,
  });
  expect(reviewed).toHaveLength(2);
  expect(JSON.stringify(outcome)).not.toContain("owner@example.test");
  expect(f.requests).toHaveLength(5);
});

// A revision Guardian rewords again still ends the build: with the reason the minter reported and
// no words of its own, never a third round.
it("ends a report ended as sign-in unavailable with its reason alone when Guardian rewords it twice", async () => {
  let reviews = 0;
  const f = await signInThenDecline(
    [submittedScreen, rejectionUnconfirmed],
    {
      reviewQuestion: () =>
        Effect.sync(() => {
          reviews += 1;
          return { outcome: "reword" as const, rationale: "It names an email address." };
        }),
    },
    [
      ...repeatReport({
        reason: "site_declined",
        explanation: "The site wants owner@example.test to confirm a link before it signs in.",
      }),
      {
        reason: "site_declined",
        explanation: "The site wants owner@example.test to click a link before it signs in.",
      },
    ],
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[4])).toContain("blocked_explanation_rejected");
  expect(outcome).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
    stopReportReason: "site_declined",
  });
  expect(outcome).not.toHaveProperty("stopExplanation");
  expect(JSON.stringify(outcome)).not.toContain("owner@example.test");
  expect(reviews).toBe(2);
  expect(f.requests).toHaveLength(5);
});

// A minter that never sends its reworded report again, with nothing run since, still ends as
// sign-in unavailable with the reason it reported; its last answer is reviewed as any is.
it("keeps no explanation of a report ended as sign-in unavailable that Guardian did not allow", async () => {
  const f = await signInThenDecline(
    [submittedScreen, rejectionUnconfirmed],
    {
      reviewQuestion: () =>
        Effect.succeed({ outcome: "reword" as const, rationale: "It names an email address." }),
    },
    repeatReport({
      reason: "site_lacks_capability",
      explanation: "The site wants owner@example.test to confirm a link before it signs in.",
    }),
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[4])).toContain("blocked_explanation_rejected");
  expect(outcome).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
    stopReportReason: "site_lacks_capability",
  });
  expect(outcome).not.toHaveProperty("stopExplanation");
  expect(JSON.stringify(outcome)).not.toContain("owner@example.test");
});

/** A sign-in stop report whose explanation names an address, which Guardian rewords. */
const namedAddressReport = {
  reason: "site_lacks_capability",
  explanation: "The site wants owner@example.test to confirm a link before it signs in.",
};
const revisedReport = {
  reason: "site_lacks_capability",
  explanation: "The site asks for a confirmation link sent by email before it signs in.",
};
/** Guardian's review that rewords the named address and allows anything else. */
const rewordsAddress = (candidate: { readonly questions: readonly { readonly prompt: string }[] }) =>
  Effect.succeed(
    candidate.questions[0]?.prompt.includes("owner@example.test") === true
      ? { outcome: "reword" as const, rationale: "It names an email address." }
      : { outcome: "allow_business" as const, rationale: "Plain." },
  );

// The revision's review is the last: one that fails or outlasts its bound ends the build at
// once with the reason alone, as the first report's would.
it.each([
  { name: "failure", review: () => Effect.fail(new MintFailure({ code: "ReviewUnavailable" })) },
  { name: "timeout", review: () => Effect.never },
] as const)(
  "ends a revised sign-in stop report with its reason alone when its review ends in a $name",
  async ({ review }) => {
    let reviews = 0;
    const f = await signInThenDecline(
      [submittedScreen, rejectionUnconfirmed],
      {
        reviewQuestion: (candidate) => (reviews++ === 0 ? rewordsAddress(candidate) : review()),
        stopExplanationReviewMs: 20,
      },
      [...repeatReport(namedAddressReport), revisedReport],
    );
    const outcome = await f.run();
    expect(lastResult(f.requests[4])).toContain("blocked_explanation_rejected");
    expect(outcome).toMatchObject({
      recoveryReason: "sign_in_unavailable",
      stopReason: "sign_in_failed",
      stopReportReason: "site_lacks_capability",
    });
    expect(outcome).not.toHaveProperty("stopExplanation");
    expect(f.requests).toHaveLength(5);
  },
);

// A minter handed its explanation back may try the sign-in again before it reports again. A sign-in
// that still never confirmed ends the build on the revised report, with no further round.
it("ends a sign-in stop report sent again after another sign-in step with the revision", async () => {
  const f = await signInThenDecline(
    [submittedScreen, rejectionUnconfirmed],
    { reviewQuestion: rewordsAddress },
    [...repeatReport(namedAddressReport), call("execute", authenticate, "sign_in_again"), revisedReport],
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[4])).toContain("blocked_explanation_rejected");
  expect(outcome).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
    stopReportReason: "site_lacks_capability",
    stopExplanation: revisedReport.explanation,
  });
  expect(f.requests).toHaveLength(6);
});

// A minter that never sends its reworded report again says why in its last answer, which its
// caller reads once Guardian allows it, beside the reason it reported.
it("keeps the allowed last answer of a minter that never sends its sign-in stop report again", async () => {
  const last = "The site asks for a confirmation link sent by email before it signs in.";
  const f = await signInThenDecline(
    [submittedScreen, rejectionUnconfirmed],
    { reviewQuestion: rewordsAddress },
    [...repeatReport(namedAddressReport), ...Array.from({ length: 8 }, () => prose(last))],
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[4])).toContain("blocked_explanation_rejected");
  expect(outcome).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReason: "sign_in_failed",
    stopReportReason: "site_lacks_capability",
    stopExplanation: last,
  });
  expect(JSON.stringify(outcome)).not.toContain("owner@example.test");
});

// A minter that gave up signing in after its report came back no longer stops on that sign-in, so
// its stop is its own, never the report it did not send again.
it("ends a minter that gave up signing in after its sign-in stop report came back by its own stop", async () => {
  const f = await signInThenDecline(
    [submittedScreen, rejectionUnconfirmed],
    {
      reviewQuestion: rewordsAddress,
      abandonSignIn: () => Effect.succeed({ outcome: "abandoned" as const }),
    },
    [...repeatReport(namedAddressReport), giveUpSignIn],
  );
  const outcome = await f.run();
  expect(lastResult(f.requests[4])).toContain("blocked_explanation_rejected");
  expect(lastResult(f.requests[5])).toContain("sign_in_abandoned");
  expect(outcome).toMatchObject({ stopReason: "final_text_without_tool" });
  expect(outcome).not.toHaveProperty("recoveryReason");
  expect(outcome).not.toHaveProperty("stopReportReason");
});

// The checkpoint keeps the reported reason with the ending, so a successor reads it back.
it("keeps a sign-in stop's reported reason in the checkpoint", async () => {
  let capture: (() => MintHarnessSnapshot) | undefined;
  const steps = [submittedScreen, rejectionUnconfirmed];
  const f = await harnessFixture(
    (turn) =>
      Effect.gen(function* () {
        const reportBlocked = turn.actions.reportBlocked;
        if (reportBlocked === undefined) throw new Error("Missing report_blocked");
        yield* Effect.either(turn.actions.execute(authenticate));
        yield* Effect.either(turn.actions.execute(authenticate));
        for (const report of repeatReport({
          reason: "site_unavailable",
          explanation: "The site's sign-in page answered with an error.",
          intent: "Synthetic report_blocked purpose",
        })) yield* reportBlocked(report);
      }),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
          Effect.as(steps.shift() ?? submittedScreen),
        ),
      agentRecovery: {
        bindHarness: (bound) =>
          Effect.sync(() => {
            capture = bound;
          }),
        save: () => Effect.void,
      },
    },
  );
  expect(await f.run()).toMatchObject({ stopReportReason: "site_unavailable" });
  const harness = Schema.decodeUnknownSync(MintHarnessSnapshot)(
    JSON.parse(JSON.stringify(capture?.())),
  );
  expect(harness.terminal).toMatchObject({
    recoveryReason: "sign_in_unavailable",
    stopReportReason: "site_unavailable",
  });
});


/** What an accepted or rewritten ending's `phase: "blocked"` diagnostic records. */
const blockedDiagnostic = (outcome: { readonly diagnostics: readonly string[] }) =>
  outcome.diagnostics
    .flatMap((entry) => {
      try {
        return [JSON.parse(entry) as Record<string, unknown>];
      } catch {
        return [];
      }
    })
    .find((entry) => entry["phase"] === "blocked");

// A host refusal before the login went out is no longer the latest sign-in event: the host
// refused a sign-in form, then a later screen sent the login and nothing confirmed it. The report
// ends as sign-in unavailable, and its record still names the check that refused the form.
it("ends a host_refused report on a form refused before the login went out as sign-in unavailable", async () => {
  const f = await signInThenDecline([refusedForm, submittedScreen, rejectionUnconfirmed], {}, repeatReport({
    reason: "host_refused",
    explanation: "The host would not type the login into the site's form.",
  }));
  const outcome = await f.run();
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({ recoveryReason: "sign_in_unavailable", stopReason: "sign_in_failed" });
  expect(blockedDiagnostic(outcome)).toMatchObject({
    reason: "sign_in_unavailable",
    reported: "host_refused",
    hostRefusals: [{ source: "sign_in_step", code: "AutofillRefused", check: "destination" }],
  });
});

/**
 * A build that, as asked, first has the host refuse a site change and Guardian deny a publication
 * that passed the host's checks (`before`), then signs in through `steps`, each an authenticate's
 * result or failure, then has the host refuse a site change (`update`), a live step in its
 * preflight (`preflight`) and publication (`publish`), and reports host_refused.
 */
const hostRefusedAfter = (
  steps: readonly (object | MintFailure)[],
  then: {
    readonly update?: boolean;
    readonly readBack?: boolean;
    readonly preflight?: boolean;
    readonly publish?: boolean;
    readonly reportAgain?: boolean;
    readonly before?: { readonly update: true; readonly guardianDenied: true };
  } = {},
) => {
  let executions = 0;
  let published = 0;
  const publications = then.before === undefined ? [] : [guardianCorrection];
  const report = {
    reason: "host_refused",
    explanation: "A Pomerado check refused the step this build needs.",
  };
  return fixture(
    (_request, index) =>
      [
        ...(then.before === undefined
          ? []
          : [
              ...moveSite,
              call("execute", pureExample, "example_before"),
              call("finish_build", finishBuild, "finish_before"),
            ]),
        ...steps.map((_, step) => call("execute", authenticate, `sign_in_${step}`)),
        ...(then.update === true ? moveSite : []),
        ...(then.readBack === true
          ? [call("execute", { ...pureExample, target: "liveBrowser" }, "read_back")]
          : []),
        ...(then.preflight === true
          ? [call("execute", { ...pureExample, target: "liveBrowser" }, "preflight")]
          : []),
        ...(then.publish === true
          ? [call("execute", pureExample, "example"), call("finish_build", finishBuild, "finish")]
          : []),
        call("report_blocked", report),
        ...(then.reportAgain ? [call("report_blocked", report, "report_again")] : []),
      ][index] ?? prose("Stopping."),
    {
      preflight: (submitted) =>
        Effect.succeed(
          then.preflight === true &&
            submitted.purpose !== "authenticate" &&
            submitted.target === "liveBrowser"
            ? {
                supported: false as const,
                reason: "This host does not run this kind of step for this account.",
                hostRefusal: true as const,
              }
            : { supported: true as const },
        ),
      reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) => {
        // A live step other than the sign-in reads a file back, refused before it runs.
        if (
          submitted.purpose !== "authenticate" &&
          "target" in submitted &&
          submitted.target === "liveBrowser"
        )
          return Effect.succeed({
            executionId: "execution_read_back",
            status: "unsupported" as const,
            effect: "not_sent" as const,
            observations: fileReadbackRefusal(
              new Map([["explore/export.mjs", "const reader = new FileReader();"]]),
              liveStep,
              false,
            ),
          });
        if (submitted.purpose !== "authenticate")
          return beforeDispatch({ reviewId: "review_example", action: "read" }).pipe(
            Effect.as({
              executionId: "execution_one",
              status: "completed" as const,
              effect: "verified" as const,
              resultRef: "example_result",
              observations: { result: "fixture" },
            }),
          );
        const step = steps[executions++] ?? submittedScreen;
        if (step instanceof MintFailure) return Effect.fail(step);
        return beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
          Effect.as(step as typeof submittedScreen),
        );
      },
      askInput: () => Effect.succeed({ move: { type: "confirm", value: { confirmed: true } } }),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Same task.", reviewId: "r1" }),
      applyTaskUpdate: () =>
        Effect.succeed({
          outcome: "refused" as const,
          reason: "change_unsupported",
          notice: "This build cannot move to that site.",
        }),
      publish: () => Effect.fail(publications[published++] ?? hostCheckRefused),
    },
    { siteOrigin: "https://shop.example.test" },
  );
};
const refusedFormRecord = { source: "sign_in_step", code: "AutofillRefused", check: "destination" };
const refusedUpdateRecord = { source: "task_update", reason: "change_unsupported" };
const refusedReadBackRecord = { source: "source_rule", rule: "file_readback" };
const refusedPublicationRecord = {
  source: "publication",
  code: "PublicationUnavailable",
  reason: "autofill_recipe_not_verified",
};

// While the sign-in never confirmed, a host refusal apart from it keeps a host_refused report's
// reason: a sign-in form the host refused after the login went out, a site change it refused, a
// step a host source rule refused before it ran, or one its preflight refused and marked.
// A later publication refusal, which may follow from the unconfirmed sign-in, neither hides it
// nor ends the build as sign-in unavailable, and the record lists every check still standing.
it.each([
  {
    basis: "a form refused after the login went out",
    steps: [submittedScreen, refusedForm, signInCheck("failed")],
    then: {},
    recorded: [refusedFormRecord],
  },
  {
    basis: "a form refused after the login went out, then a refused publication",
    steps: [submittedScreen, refusedForm, signInCheck("failed")],
    then: { publish: true },
    recorded: [refusedFormRecord, refusedPublicationRecord],
  },
  {
    basis: "a refused site change",
    steps: [submittedScreen],
    then: { update: true },
    recorded: [refusedUpdateRecord],
  },
  {
    basis: "a refused site change, then a refused publication",
    steps: [submittedScreen],
    then: { update: true, publish: true },
    recorded: [refusedUpdateRecord, refusedPublicationRecord],
  },
  {
    basis: "a step a host source rule refused",
    steps: [submittedScreen],
    then: { readBack: true },
    recorded: [refusedReadBackRecord],
  },
  {
    basis: "a step the host's preflight refused and marked",
    steps: [submittedScreen],
    then: { preflight: true },
    recorded: [{ source: "preflight" }],
  },
  // The same form refused again after a later login went out is the latest sign-in event again.
  {
    basis: "a form refused again after a later login went out",
    steps: [refusedForm, submittedScreen, refusedForm, signInCheck("failed")],
    then: {},
    recorded: [refusedFormRecord],
  },
])(
  "keeps a host_refused report on $basis while the sign-in never confirmed",
  async ({ steps, then, recorded }) => {
    const f = await hostRefusedAfter(steps, then);
    const outcome = await f.run();
    expect(outcome).toMatchObject({ build: "incomplete", blocked: { reason: "host_refused" } });
    expect(outcome).not.toHaveProperty("recoveryReason");
    expect(blockedDiagnostic(outcome)).toMatchObject({
      reason: "host_refused",
      hostRefusals: recorded,
    });
  },
);

// A publication that passed the host's checks and that Guardian then denied ends the host refusals
// standing before it: what Guardian decided is what the build answers. A refused site change
// before it therefore no longer keeps the reason of a host_refused report on a publication the
// host refused after a login the site silently rejected, which ends as sign-in unavailable.
it("ends host refusals once a publication passes the host's checks", async () => {
  const f = await hostRefusedAfter([submittedScreen, rejectionUnconfirmed], {
    before: { update: true, guardianDenied: true },
    publish: true,
    reportAgain: true,
  });
  const outcome = await f.run();
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({ recoveryReason: "sign_in_unavailable", stopReason: "sign_in_failed" });
  expect(blockedDiagnostic(outcome)).toMatchObject({
    reason: "sign_in_unavailable",
    reported: "host_refused",
    hostRefusals: [refusedPublicationRecord],
  });
});

// The login went out and the site silently refused it; publication then refused a recipe nothing
// verified. That refusal follows from the unconfirmed sign-in, so a host_refused report on it ends
// as sign-in unavailable, as before, with the publication check on record.
it("ends a host_refused report on a publication refused after an unconfirmed sign-in as sign-in unavailable", async () => {
  const steps = [submittedScreen, rejectionUnconfirmed];
  let executions = 0;
  const f = await fixture(
    (_request, index) =>
      [
        ...steps.map((_, step) => call("execute", authenticate, `sign_in_${step}`)),
        call("execute", pureExample, "example"),
        call("finish_build", finishBuild, "finish"),
        ...repeatReport({
          reason: "host_refused",
          explanation: "A Pomerado check refused publication, so no tool was published.",
        }).map((report, i) => call("report_blocked", report, `report_${i}`)),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) => {
        const dispatched = beforeDispatch({
          reviewId: "review_step",
          action: submitted.purpose === "authenticate" ? "authentication" : "read",
        });
        if (submitted.purpose !== "authenticate")
          return dispatched.pipe(
            Effect.as({
              executionId: "execution_one",
              status: "completed" as const,
              effect: "verified" as const,
              resultRef: "example_result",
              observations: { result: "fixture" },
            }),
          );
        return dispatched.pipe(Effect.as(steps[executions++] ?? submittedScreen));
      },
      publish: () => Effect.fail(hostCheckRefused),
    },
  );
  const outcome = await f.run();
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({ recoveryReason: "sign_in_unavailable" });
  expect(blockedDiagnostic(outcome)).toMatchObject({
    reason: "sign_in_unavailable",
    reported: "host_refused",
    hostRefusals: [
      { source: "publication", code: "PublicationUnavailable", reason: "autofill_recipe_not_verified" },
    ],
  });
});

// Guardian's final refusal of the sign-in itself, with nothing sent, is no reason the task is
// impossible as asked: the build never got past signing in. A report that stands only on it ends as
// sign-in unavailable, as an unconfirmed sign-in does, never as a policy block or a site's limit.
const refusedSignIn = (refusal?: "final" | "correctable") =>
  new MintFailure({
    code: "ReviewDenied",
    review: {
      outcome: "deny",
      reviewId: "review_sign_in_refused",
      rationale: "This sign-in may not run.",
      ...(refusal === undefined ? {} : { refusal }),
    },
  });
it.each([
  { reason: "policy", refusal: "final", kind: "final" },
  { reason: "policy", refusal: undefined, kind: "unmarked" },
  { reason: "site_lacks_capability", refusal: "final", kind: "final" },
  { reason: "site_declined", refusal: "final", kind: "final" },
] as const)(
  "ends a $reason report as sign-in unavailable when its only refusal is Guardian's $kind refusal of the sign-in",
  async ({ reason, refusal }) => {
    const f = await signInThenDecline([refusedSignIn(refusal)], {}, {
      reason,
      explanation: "Guardian refused the sign-in, so this build cannot go on.",
    });
    const outcome = await f.run();
    expect(outcome).not.toHaveProperty("blocked");
    expect(outcome).toMatchObject({
      build: "incomplete",
      recoveryReason: "sign_in_unavailable",
      stopReason: "sign_in_failed",
    });
  },
);

// A refusal Guardian marked correctable names a fix, so nothing stands on it; and a final refusal
// of any other step or of a publication, a host check's refusal, a move to another site or a
// confirmed sign-in after it keeps the report's own ending.
const refusedRead = new MintFailure({
  code: "ReviewDenied",
  review: { outcome: "deny", reviewId: "review_read", rationale: "Not allowed.", refusal: "final" },
});
it("refuses a policy report on a correctable refusal of the sign-in", async () => {
  const f = await signInThenDecline([refusedSignIn("correctable")], {}, {
    reason: "policy",
    explanation: "Guardian refused the sign-in.",
  });
  const outcome = await f.run();
  expect(outcome).not.toMatchObject({ recoveryReason: "sign_in_unavailable" });
  expect(lastResult(f.requests[2])).toContain("policy_not_refused");
});
it("keeps a policy block that also stands on a final refusal of another step", async () => {
  const explanation = "Guardian refused the only way to reach the requested page.";
  let executions = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate, "sign_in"),
        call("execute", pureExample, "read"),
        call("report_blocked", { reason: "policy", explanation }),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: () =>
        Effect.fail(executions++ === 0 ? refusedSignIn("final") : refusedRead),
    },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "policy", explanation },
    stopReason: "policy",
  });
});
/** Guardian refuses the sign-in in its preflight review; every other step passes it. */
const refuseSignInOnly: { preflight: NonNullable<NonNullable<Parameters<typeof fixture>[1]>["preflight"]> } = {
  preflight: (submitted) =>
    submitted.purpose === "authenticate"
      ? Effect.fail(refusedSignIn("final"))
      : Effect.succeed({ supported: true as const }),
};
it("keeps a host_refused block after Guardian also refused the sign-in", async () => {
  const explanation = "A Pomerado check refused the step this build needs.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate, "sign_in"),
        ...moveSite,
        call("report_blocked", { reason: "host_refused", explanation }),
      ][index] ?? prose("Stopping."),
    {
      ...refuseSignInOnly,
      askInput: () => Effect.succeed({ move: { type: "confirm", value: { confirmed: true } } }),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Same task.", reviewId: "r1" }),
      applyTaskUpdate: () =>
        Effect.succeed({
          outcome: "refused" as const,
          reason: "change_unsupported",
          notice: "This build cannot move to that site.",
        }),
    },
    { siteOrigin: "https://shop.example.test" },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "host_refused", explanation },
    stopReason: "host_refused",
  });
});
// A host refusal a later finish_build got past is still a refusal on record beside Guardian's
// refusal of the sign-in, so a policy report keeps its own ending.
it("keeps a policy block after Guardian refused the sign-in and a finish_build got past a host refusal", async () => {
  const explanation = "Guardian refused the only way to reach the requested page.";
  const refusals = [variantsUnsupported, guardianCorrection];
  let published = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate, "sign_in"),
        call("execute", pureExample, "read"),
        finishAs(0),
        finishAs(1),
        call("report_blocked", { reason: "policy", explanation }),
      ][index] ?? prose("Stopping."),
    {
      ...refuseSignInOnly,
      publish: () => Effect.fail(refusals[published++] ?? guardianCorrection),
    },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "policy", explanation },
    stopReason: "policy",
  });
  expect(published).toBe(2);
});
it("keeps a policy block once the build moved to another site after Guardian refused the sign-in", async () => {
  const explanation = "Guardian refused the only way to reach the requested page.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate, "sign_in"),
        ...moveSite,
        call("report_blocked", { reason: "policy", explanation }),
      ][index] ?? prose("Stopping."),
    {
      ...refuseSignInOnly,
      askInput: () => Effect.succeed({ move: { type: "confirm", value: { confirmed: true } } }),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Same task.", reviewId: "r1" }),
      applyTaskUpdate: () => Effect.succeed({ outcome: "applied" as const }),
    },
    { siteOrigin: "https://shop.example.test" },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "policy", explanation },
    stopReason: "policy",
  });
});
it("keeps a policy block that also stands on a publication refusal no correction gets past", async () => {
  const explanation = "Guardian refused to publish what this tool reads.";
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate, "sign_in"),
        call("execute", pureExample, "read"),
        call("finish_build", finishBuild, "finish"),
        call("report_blocked", { reason: "policy", explanation }),
      ][index] ?? prose("Stopping."),
    {
      ...refuseSignInOnly,
      publish: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: {
              outcome: "deny",
              reason: "privacy",
              reviewId: "review_privacy",
              rationale: "The output holds another person's details.",
              findings: [],
            },
          }),
        ),
    },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "policy", explanation },
    stopReason: "policy",
  });
});
it("keeps site_declined once a later sign-in confirmed after Guardian refused one", async () => {
  const f = await signInThenDecline(
    [refusedSignIn("final"), submittedScreen, signInCheck("authenticated")],
    { hostNothingToAsk: () => true },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "site_declined" },
    stopReason: "site_declined",
  });
});

// A sign-in the host confirmed, or one that sent nothing, leaves site_declined as it was: a screen
// that sent nothing, one whose host found nothing to submit, and one that stopped past its
// dispatch fence with nothing sent.
const sentNothingPastFence = new MintFailure({
  code: "Unavailable",
  execution: { phase: "execute", reason: "provider_unavailable", dispatch: "not_sent" },
});
it.each([
  { name: "a confirmed sign-in", steps: [submittedScreen, signInCheck("authenticated")] },
  {
    name: "a screen that sent nothing",
    steps: [{ ...submittedScreen, effect: "not_sent" as const }],
  },
  {
    name: "a failed sign-in step that sent nothing",
    steps: [
      {
        ...submittedScreen,
        effect: "not_sent" as const,
        authentication: { state: "failed" as const, effect: "possible" as const },
      },
    ],
  },
  { name: "a step stopped past its fence before sending", steps: [{ afterFence: sentNothingPastFence }] },
])("keeps site_declined after $name", async ({ steps }) => {
  const f = await signInThenDecline(steps, {
    signInSessionLoss: () => "session_not_kept",
    hostNothingToAsk: () => true,
  });
  expect(await f.run()).toMatchObject({
    blocked: { reason: "site_declined" },
    stopReason: "site_declined",
  });
});

// The ending a report gets is decided first, by the checks every report passes: one with no basis
// on record is refused and the build goes on, signed in or not. Only an ending those checks accept
// becomes sign-in unavailable while the sign-in never confirmed.
it.each([
  { reason: "policy", refusal: "policy_not_refused" },
  { reason: "host_refused", refusal: "host_not_refused" },
  { reason: "caller_input", refusal: "caller_input_not_cited" },
])(
  "refuses an unfounded $reason report after an unconfirmed sign-in as $refusal",
  async ({ reason, refusal }) => {
    const f = await signInThenDecline([submittedScreen], {}, {
      reason,
      explanation: "The site's sign-in kept refusing.",
    });
    const outcome = await f.run();
    expect(outcome).not.toMatchObject({ recoveryReason: "sign_in_unavailable" });
    expect(JSON.stringify(f.requests[2]?.input)).toContain(refusal);
  },
);

// A policy report that stands only on the owner's no takes that name, and the owner's own no keeps
// its ending, sign-in or not.
it("ends a policy report that stands on the owner's no as owner_declined after an unconfirmed sign-in", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        signIn,
        call("request_input", {
          questions: [{ id: "go", type: "confirm", prompt: "May the build open the account page?" }],
        }),
        call("report_blocked", {
          reason: "policy",
          explanation: "The owner did not allow the account page.",
        }),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
          Effect.as(submittedScreen),
        ),
      askInput: () => Effect.succeed({ go: { type: "confirm", value: { confirmed: false } } }),
    },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "owner_declined" },
    stopReason: "owner_declined",
  });
});

// owner_ended stands only on the owner's latest answer with nothing run since: an answer the build
// went on from, such as a date it then tried on a site that failed, never ends it as the owner's
// choice, and neither does a secret answer, which Guardian never sees, or a sign-in after the answer.
const failedSiteStep = {
  executionId: "example_failed",
  status: "failed" as const,
  effect: "not_sent" as const,
  resultRef: "example_failed_result",
  observations: { error: "The site showed an error page." },
};
const stopAnswer = { next: { type: "choice", value: "stop" } } as const;
it.each([
  {
    after: "a step that failed on the site after a date answer",
    steps: [
      call("request_input", {
        questions: [{ id: "start", type: "text", prompt: "Which start date should the example use?" }],
      }),
      call("execute", pureExample),
    ],
    answers: { start: { type: "text", value: "2026-11-02" } },
  },
  {
    after: "a secret answer after the owner chose to stop",
    steps: [
      call("request_input", stopChoice),
      call(
        "request_input",
        {
          questions: [
            { id: "note", type: "secret", secretKind: "private_text", prompt: "Which reference?" },
          ],
        },
        "secret",
      ),
    ],
    answers: { ...stopAnswer, note: { type: "secret", value: "private-reference" } },
  },
  {
    after: "a sign-in after the owner chose to stop",
    steps: [call("request_input", stopChoice), signIn],
    answers: stopAnswer,
  },
] as const)("refuses owner_ended after $after", async ({ steps, answers }) => {
  const explanation = "You chose to stop because the start date is unknown.";
  const f = await fixture(
    (_request, index) =>
      [...steps, call("report_blocked", { reason: "owner_ended", explanation })][index] ??
      prose("Stopping."),
    {
      reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) =>
        submitted.purpose === "authenticate"
          ? beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
              Effect.as(submittedScreen),
            )
          : Effect.succeed(failedSiteStep),
      askInput: (request) =>
        Effect.succeed(
          Object.fromEntries(
            request.questions.flatMap((question) =>
              question.id in answers ? [[question.id, answers[question.id as keyof typeof answers]]] : [],
            ),
          ),
        ),
    },
  );
  const outcome = await f.run();
  expect(outcome).not.toMatchObject({ blocked: { reason: "owner_ended" } });
  expect(JSON.stringify(f.requests[steps.length + 1]?.input ?? null)).toContain("owner_not_ended");
});

// A stop condition the owner picked in an answer, which the minter recorded with mint_update and
// then had to check, is the caller's own request too: once the check meets it, caller_input stands
// on that update when the intent cites it, though owner_ended no longer can.
it("ends caller_input on a stop condition the owner confirmed in an answer, citing its revision", async () => {
  const explanation =
    "The store redirected to its sister store, and you asked to stop then, so nothing was searched.";
  let asked = 0;
  let executed = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", {
          questions: [
            {
              id: "store",
              type: "choice",
              prompt: "The store sends this browser to its sister store. Where should the tool search?",
              options: [
                { id: "sister", label: "Search the sister store instead" },
                { id: "stop", label: "Keep the main store only, and stop if it redirects" },
              ],
            },
          ],
        }),
        call("mint_update", {
          summary: "Stop without searching when the store redirects.",
          changes: [
            {
              setting: "requirement",
              change: "add",
              text: "Search only the main store, and stop when it redirects to the sister store.",
            },
          ],
          confirmedBy: ["store"],
          recommend: "update",
          intent: "The owner picked the stop option.",
        }),
        call("execute", { ...pureExample, purpose: "explore", target: "liveBrowser" }),
        call("report_blocked", {
          reason: "caller_input",
          explanation,
          intent: "Task revision 1 requires stopping on this redirect.",
        }),
      ][index] ?? prose("The store redirected, so I stopped."),
    {
      askInput: () =>
        Effect.sync(() => {
          asked++;
          return { store: { type: "choice", value: "stop" } } as const;
        }),
      reviewAndExecute: (_input, beforeDispatch = () => Effect.void) =>
        beforeDispatch(readAllow).pipe(
          Effect.zipRight(
            Effect.sync(() => {
              executed++;
              return {
                executionId: "origin_check",
                status: "completed" as const,
                effect: "not_sent" as const,
                resultRef: "origin_result",
                observations: { url: "https://sister.example.test/" },
              };
            }),
          ),
        ),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Confirmed.", reviewId: "r1" }),
      applyTaskUpdate: () => Effect.succeed({ outcome: "applied" as const }),
    },
    {
      intent: "Search the store's catalog by keyword and return each product's title and price.",
      businessInput: { keyword: "kettle" },
    },
  );
  expect(await f.run()).toMatchObject({
    build: "incomplete",
    blocked: { reason: "caller_input", explanation },
    stopReason: "caller_input",
  });
  // It ends at its first report: the owner is asked once, and nothing runs after the check.
  expect(f.requests).toHaveLength(4);
  expect({ asked, executed }).toEqual({ asked: 1, executed: 1 });
});

// The owner's own choice to end the build keeps its ending, sign-in or not, as their no does.
it("keeps owner_ended after an unconfirmed sign-in", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        signIn,
        call("request_input", stopChoice),
        call("report_blocked", {
          reason: "owner_ended",
          explanation: "You chose to stop because the start date is unknown.",
        }),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
          Effect.as(submittedScreen),
        ),
      askInput: () => Effect.succeed({ next: { type: "choice", value: "stop" } }),
    },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "owner_ended" },
    stopReason: "owner_ended",
  });
});

// The owner's no and a question they left unanswered keep their endings too, sign-in or not.
it.each([
  {
    reason: "owner_declined",
    steps: [
      signIn,
      call("request_input", {
        questions: [{ id: "go", type: "confirm", prompt: "May the build open the account page?" }],
      }),
    ],
  },
  { reason: "question_unanswered", steps: [call("request_input", ask("Which plan?")), signIn] },
] as const)("keeps $reason after an unconfirmed sign-in", async ({ reason, steps }) => {
  const f = await fixture(
    (_request, index) =>
      [
        ...steps,
        call("report_blocked", { reason, explanation: "The build needs the owner's answer." }),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
          Effect.as(submittedScreen),
        ),
      ...(reason === "owner_declined"
        ? {
            askInput: () =>
              Effect.succeed({ go: { type: "confirm", value: { confirmed: false } } } as const),
          }
        : {}),
    },
  );
  const outcome = await f.run();
  expect(outcome).toMatchObject({ blocked: { reason }, stopReason: reason });
  expect(outcome).not.toHaveProperty("recoveryReason");
});

// The caller's own request may set a stop on the sign-in itself, such as a second code screen it
// asks to be told about. Meeting that stop is the caller's rule, not the site's sign-in failing,
// so a caller_input report keeps its ending while the sign-in never confirmed, or while Guardian's
// final refusal of a sign-in step is the only refusal on record, as the owner's own endings do.
// Its explanation takes Guardian's review of a blocked outcome, as any blocked ending's does.
const stopOnSecondCode = {
  intent:
    "Sign in and read the account's plan name. If the site asks for a second verification code, stop and say which kind it asks for.",
};
const secondCodeReport = {
  reason: "caller_input",
  explanation:
    "The site asks for a second verification code, sent by email, so the build stopped as the request says.",
  intent:
    "The request says: if the site asks for a second verification code, stop and say which kind.",
};

/**
 * A build with `stopOnSecondCode`'s request that signs in through `steps`, as `signInThenDecline`
 * does, then sends each of `reports` in turn.
 */
const signInThenStop = (
  steps: readonly (object | MintFailure)[],
  reports: readonly object[],
  overrides: Parameters<typeof fixture>[1] = {},
) => {
  let executions = 0;
  return fixture(
    (_request, index) =>
      [
        ...steps.map((_, step) => call("execute", authenticate, `sign_in_${step}`)),
        ...reports.map((report, at) => call("report_blocked", report, `report_${at}`)),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) => {
        const step = steps[executions++] ?? submittedScreen;
        return step instanceof MintFailure
          ? Effect.fail(step)
          : beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
              Effect.as(step as typeof submittedScreen),
            );
      },
      ...overrides,
    },
    stopOnSecondCode,
  );
};

it.each([
  { name: "the sign-in never confirmed", steps: [submittedScreen] },
  {
    name: "its only refusal is Guardian's final refusal of the sign-in",
    steps: [refusedSignIn("final")],
  },
])("ends a caller_input report as caller_input with its reviewed explanation while $name", async ({
  steps,
}) => {
  const reviewed: unknown[] = [];
  const f = await signInThenStop(steps, [secondCodeReport], {
    reviewQuestion: (candidate, context) =>
      Effect.sync(() => {
        reviewed.push({ candidate, blockedOutcome: context?.blockedOutcome });
        return { outcome: "allow_business" as const, rationale: "Plain." };
      }),
  });
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "caller_input", explanation: secondCodeReport.explanation },
    stopReason: "caller_input",
  });
  expect(outcome).not.toHaveProperty("recoveryReason");
  expect(reviewed).toEqual([
    {
      candidate: {
        questions: [{ id: "blocked", type: "text", prompt: secondCodeReport.explanation }],
      },
      blockedOutcome: true,
    },
  ]);
  expect(blockedDiagnostic(outcome)).toMatchObject({
    reason: "caller_input",
    explanationReview: "allow_business",
  });
  expect(blockedDiagnostic(outcome)).not.toHaveProperty("reported");
  // The report ended the build at once.
  expect(f.requests).toHaveLength(steps.length + 1);
});

// A review that asks for other words, or that is unavailable for now, sends the report back as it
// does any blocked report's, and the build goes on, never ending as sign-in unavailable.
it.each([
  {
    review: "asks for other words",
    first: Effect.succeed({ outcome: "reword" as const, rationale: "Say less." }),
    answer: "blocked_explanation_rejected",
  },
  {
    review: "is unavailable for now",
    first: Effect.fail(new MintFailure({ code: "ReviewUnavailable", reviewFailure: "Unavailable" })),
    answer: "review_unavailable",
  },
])(
  "sends a caller_input report back while the sign-in never confirmed when its review $review",
  async ({ first, answer }) => {
    const revised = "The site asks for a second code by email, so the build stopped as asked.";
    let reviews = 0;
    const f = await signInThenStop(
      [submittedScreen],
      [secondCodeReport, { ...secondCodeReport, explanation: revised }],
      {
        reviewQuestion: () =>
          reviews++ === 0
            ? first
            : Effect.succeed({ outcome: "allow_business" as const, rationale: "Plain." }),
      },
    );
    const outcome = await f.run();
    expect(lastResult(f.requests[2])).toContain(answer);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "caller_input", explanation: revised },
      stopReason: "caller_input",
    });
    expect(outcome).not.toHaveProperty("recoveryReason");
    expect(reviews).toBe(2);
  },
);

// A review that fails for good, such as one over the model's input limit, ends the build blocked
// with the reason alone, as it does any blocked report.
it("ends a caller_input report with its reason alone while the sign-in never confirmed when its review fails for good", async () => {
  const f = await signInThenStop([submittedScreen], [secondCodeReport], {
    reviewQuestion: () =>
      Effect.fail(new MintFailure({ code: "ReviewUnavailable", reviewFailure: "InputTooLarge" })),
  });
  const outcome = await f.run();
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "caller_input" },
    stopReason: "caller_input",
    summary: "The build is blocked (caller_input).",
  });
  expect(outcome.blocked).not.toHaveProperty("explanation");
  expect(outcome).not.toHaveProperty("recoveryReason");
  expect(blockedDiagnostic(outcome)).toMatchObject({
    reason: "caller_input",
    explanationReview: "unavailable",
  });
});

// A build that moved to another site left the first site's sign-in behind with it.
it("keeps site_declined after a move to another site that left an unconfirmed sign-in", async () => {
  const f = await fixture(
    (_request, index) =>
      [signIn, ...moveSite, call("report_blocked", declinedExample)][index] ?? prose("Stopping."),
    {
      reviewAndExecute: (_submitted, beforeDispatch = () => Effect.void) =>
        beforeDispatch({ reviewId: "review_sign_in", action: "authentication" }).pipe(
          Effect.as(submittedScreen),
        ),
      askInput: () => Effect.succeed({ move: { type: "confirm", value: { confirmed: true } } }),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Same task.", reviewId: "r1" }),
      applyTaskUpdate: () => Effect.succeed({ outcome: "applied" as const }),
    },
    { siteOrigin: "https://shop.example.test" },
  );
  expect(await f.run()).toMatchObject({
    blocked: { reason: "site_declined" },
    stopReason: "site_declined",
  });
});

// A login the site visibly rejected fails the sign-in: site_declined is refused until that is
// resolved, as with any failed sign-in, so the owner is asked to fix the login.
it("refuses site_declined while a rejected login is unresolved", async () => {
  const f = await fixture(
    (_request, index) =>
      [call("execute", authenticate), call("report_blocked", declinedExample)][index] ??
      prose("Stopping."),
    {
      reviewAndExecute: () =>
        Effect.fail(
          new MintFailure({
            code: "Unavailable",
            authentication: {
              phase: "credential_submit",
              code: "CredentialsRejected",
              afterSubmission: true,
            },
          }),
        ),
    },
  );
  const outcome = await f.run();
  expect(JSON.stringify(f.requests[2]?.input)).toContain("sign_in_unresolved");
  expect(outcome).not.toHaveProperty("blocked");
});

// The owner chose not to sign in: their answer comes back as a result, not a failed sign-in, the
// host never signs in again, and the first report on it alone, with nothing run since, goes back
// once with the same guidance to build the part the site shows signed out. The next may end the
// build as the owner's choice.
it("hands a declined login back as a result and ends as owner_declined when the minter stops", async () => {
  let signIns = 0;
  const report = {
    reason: "policy",
    explanation: "Without signing in, the site shows no order history.",
  };
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate, "first"),
        call("execute", authenticate, "again"),
        call("report_blocked", report, "report"),
        call("report_blocked", report, "again_report"),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: () =>
        Effect.suspend(() => {
          signIns++;
          return Effect.fail(new MintFailure({ code: "Unavailable", loginDeclined: "no_account" }));
        }),
    },
  );
  const outcome = await f.run();
  const declined = JSON.stringify(f.requests[1]?.input);
  expect(declined).toContain('\\"status\\":\\"login_declined\\"');
  expect(declined).toContain('\\"declined\\":\\"no_account\\"');
  expect(declined).not.toContain("authentication_unavailable");
  // The second authenticate hears the same answer and runs nothing.
  expect(signIns).toBe(1);
  expect(JSON.stringify(f.requests[2]?.input)).toContain("login_declined");
  expect(resultOf(f.requests[3], "report")).toMatchObject({
    status: "blocked_refused",
    reason: "login_declined",
    instruction: expect.stringContaining("they have no account on this site"),
  });
  expect(f.requests).toHaveLength(4);
  expect(outcome).toMatchObject({
    build: "incomplete",
    blocked: { reason: "owner_declined" },
    stopReason: "owner_declined",
  });
  expect(outcome).not.toHaveProperty("recoveryReason");
});

// A login request Guardian routed a question to may be declined too: the minter hears it and
// builds the public part, and the host raises no further login request.
it("hands a declined login request back with the public-only guidance", async () => {
  let loginRequests = 0;
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", ask("What is your password?")),
        call("request_input", ask("What is your password, please?"), "again"),
        ...["report", "again_report"].map((id) =>
          call(
            "report_blocked",
            {
              reason: "owner_declined",
              explanation: "The owner chose not to sign in, and the site shows nothing signed out.",
            },
            id,
          ),
        ),
      ][index] ?? prose("Stopping."),
    {
      // Guardian routes each password question to the host's login request, and allows the
      // blocked explanation.
      reviewQuestion: (candidate) =>
        Effect.succeed(
          candidate.questions[0]?.id === "blocked"
            ? { outcome: "allow_business" as const, rationale: "Plain." }
            : { outcome: "authentication" as const, rationale: "Asks for a login." },
        ),
      requestLogin: () =>
        Effect.sync(() => {
          loginRequests++;
          return "public_only" as const;
        }),
    },
    { siteOrigin: "https://shop.example.test" },
  );
  const outcome = await f.run();
  const answer = JSON.stringify(f.requests[1]?.input);
  expect(answer).toContain('\\"declined\\":\\"public_only\\"');
  expect(answer).toContain("without signing in");
  expect(outcome).toMatchObject({ blocked: { reason: "owner_declined" } });
  // The second login question hears the owner's answer again; nobody is asked twice.
  expect(JSON.stringify(f.requests[2]?.input)).toContain("without signing in");
  expect(loginRequests).toBe(1);
  expect(resultOf(f.requests[3], "report")).toMatchObject({
    status: "blocked_refused",
    reason: "login_declined",
    instruction: expect.stringContaining("without signing in"),
  });
  expect(f.requests).toHaveLength(4);
});

// Once a step ran signed out, or the owner answered, since the declined login, the report that
// stands on it ends the build at once, even after a later read of the source.
it.each([{ since: ["step"] }, { since: ["answer"] }, { since: ["answer", "read"] }] as const)(
  "ends an owner_declined report on a declined login at once after $since since",
  async ({ since }) => {
    const explanation = "Signed out, the site shows no order history.";
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", authenticate, "sign_in"),
          ...since.map((step) =>
            step === "step"
              ? call("execute", { ...pureExample, purpose: "explore", target: "liveBrowser" })
              : step === "answer"
                ? call("request_input", stopChoice)
                : call("read_source", { path: "src/tool.ts", offset: null, limit: null }),
          ),
          call("report_blocked", { reason: "owner_declined", explanation }),
        ][index] ?? prose("Stopping."),
      {
        reviewAndExecute: (submitted, beforeDispatch = () => Effect.void) =>
          submitted.purpose === "authenticate"
            ? Effect.fail(new MintFailure({ code: "Unavailable", loginDeclined: "public_only" }))
            : beforeDispatch(readAllow).pipe(
                Effect.as({
                  executionId: "signed_out",
                  status: "completed" as const,
                  effect: "not_sent" as const,
                  observations: { url: "https://shop.example.test/" },
                }),
              ),
        askInput: () => Effect.succeed({ next: { type: "choice", value: "stop" } }),
      },
    );
    expect(await f.run()).toMatchObject({ blocked: { reason: "owner_declined", explanation } });
    expect(f.requests).toHaveLength(since.length + 2);
  },
);

const failedSignIn = new MintFailure({
  code: "Unavailable",
  authentication: { phase: "login_poll", code: "AuthenticationFailed", afterSubmission: true },
});
const lacksPublicPart = {
  reason: "site_lacks_capability",
  explanation: "Signed out, the site shows no order history.",
};

// A sign-in the minter cannot get past may be given up, where the host allows it: the build goes
// on signed out, so its blocked ending is no longer held back by the unresolved sign-in.
it.each([
  { outcome: "abandoned", status: "sign_in_abandoned", ends: true },
  { outcome: "refused", status: "abandon_sign_in_refused", ends: false },
] as const)(
  "gives up a failed sign-in when the host allows it: $outcome",
  async ({ outcome, status, ends }) => {
    let abandons = 0;
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", authenticate),
          call("abandon_sign_in", { intent: "The account page cannot be signed in." }),
          call("report_blocked", lacksPublicPart),
        ][index] ?? prose("Stopping."),
      {
        hostNothingToAsk: () => true,
        reviewAndExecute: () => Effect.fail(failedSignIn),
        abandonSignIn: () =>
          Effect.sync(() => {
            abandons++;
            return outcome === "abandoned"
              ? { outcome }
              : { outcome, reason: "sign_in_required", notice: "This task needs the account." };
          }),
      },
    );
    const outcome_ = await f.run();
    expect(abandons).toBe(1);
    expect(JSON.stringify(f.requests[2]?.input)).toContain(status);
    if (ends) expect(outcome_.blocked).toMatchObject({ reason: "site_lacks_capability" });
    else {
      expect(outcome_).not.toHaveProperty("blocked");
      expect(JSON.stringify(f.requests[3]?.input)).toContain("sign_in_unresolved");
    }
  },
);

// The owner confirmed that the task runs signed out: once the update applies, a failed sign-in
// holds nothing back.
it("drops a failed sign-in once an update makes the task run signed out", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate),
        call(
          "request_input",
          {
            questions: [
              {
                id: "public",
                type: "confirm",
                prompt: "Should the tool read only what the site shows without signing in?",
              },
            ],
          },
          "ask",
        ),
        call(
          "mint_update",
          {
            summary: "Read only what the site shows without signing in.",
            changes: [
              {
                setting: "login",
                change: "signed_out",
                text: "Read only what the site shows signed out.",
              },
            ],
            confirmedBy: ["public"],
            recommend: "update",
            intent: "The owner confirmed reading signed out.",
          },
          "update",
        ),
        call("report_blocked", lacksPublicPart),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: () => Effect.fail(failedSignIn),
      askInput: () => Effect.succeed({ public: { type: "confirm", value: { confirmed: true } } }),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Confirmed.", reviewId: "r1" }),
      applyTaskUpdate: () => Effect.succeed({ outcome: "applied" as const }),
    },
  );
  const outcome = await f.run();
  expect(JSON.stringify(f.requests[3]?.input)).toContain("runs signed out");
  expect(outcome.blocked).toMatchObject({ reason: "site_lacks_capability" });
});

// A write build that goes on signed out, as a guest of a site that offers its task without an
// account, still does its write through act steps; a read's example and live tests are no part
// of it.
it("points a write build that goes on signed out to its act steps", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call(
          "request_input",
          {
            questions: [
              {
                id: "guest",
                type: "confirm",
                prompt: "Should the tool apply as a new applicant, without signing in?",
              },
            ],
          },
          "ask",
        ),
        call(
          "mint_update",
          {
            summary: "Apply as a new applicant, without signing in.",
            changes: [{ setting: "login", change: "signed_out" }],
            confirmedBy: ["guest"],
            recommend: "update",
            intent: "The owner confirmed applying signed out.",
          },
          "update",
        ),
      ][index] ?? prose("Stopping."),
    {
      askInput: () => Effect.succeed({ guest: { type: "confirm", value: { confirmed: true } } }),
      reviewTaskUpdate: () =>
        Effect.succeed({ outcome: "allow" as const, rationale: "Confirmed.", reviewId: "r1" }),
      applyTaskUpdate: () => Effect.succeed({ outcome: "applied" as const }),
    },
    { effect: "write", siteOrigin: "https://shop.example.test" },
  );
  await f.run();
  const applied = lastResult(f.requests[2]);
  expect(applied).toContain("runs signed out");
  expect(applied).toContain("purpose act");
  expect(applied).not.toContain("live tests");
});

// The same holds for a write whose host let it give its sign-in up: what it does next is its act
// steps, never a read's example and live tests.
it("points a write build that gave its sign-in up to its act steps", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate),
        call("abandon_sign_in", { intent: "The site offers the task without an account." }),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: () => Effect.fail(failedSignIn),
      abandonSignIn: () => Effect.succeed({ outcome: "abandoned" as const }),
    },
    { effect: "write", siteOrigin: "https://shop.example.test" },
  );
  await f.run();
  const abandoned = lastResult(f.requests[2]);
  expect(abandoned).toContain("sign_in_abandoned");
  expect(abandoned).toContain("purpose act");
  expect(abandoned).not.toContain("live tests");
});

const harnessFixture = makeMintHarnessFixture(
  cleanups,
  { mode: "mint", intent: "Read public data", businessInput: {}, observations: [] },
  portableJobSession,
);

// The host's hook has no guard of its own, so giving up the sign-in waits for the execution in
// flight, a sign-in step included, and never runs beside it.
it("never gives up a sign-in while an execution is in flight", async () => {
  const order: string[] = [];
  const f = await harnessFixture(
    (turn) =>
      Effect.gen(function* () {
        const abandon = turn.actions.abandonSignIn;
        if (abandon === undefined) throw new Error("Missing abandon_sign_in");
        const signIn = yield* Effect.fork(turn.actions.execute(authenticate));
        yield* Deferred.await(entered);
        const giveUp = yield* Effect.fork(abandon({}));
        // Let the request to give up run as far as it can while the sign-in is still in flight.
        yield* Effect.yieldNow();
        yield* Effect.sleep("20 millis");
        order.push("sign_in_released");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(signIn);
        expect(JSON.parse(yield* Fiber.join(giveUp))).toMatchObject({
          status: "sign_in_abandoned",
        });
      }),
    {
      reviewAndExecute: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.zipRight(Deferred.await(release)),
          Effect.zipRight(Effect.fail(failedSignIn)),
        ),
      abandonSignIn: () =>
        Effect.sync(() => {
          order.push("abandoned");
          return { outcome: "abandoned" as const };
        }),
    },
  );
  const entered = Effect.runSync(Deferred.make<void>());
  const release = Effect.runSync(Deferred.make<void>());
  await f.run();
  expect(order).toEqual(["sign_in_released", "abandoned"]);
});

// Once a build gave up signing in, it stays signed out: another authenticate runs nothing and no
// login is asked for, so the given-up sign-in never comes back unresolved.
it.each(["tool", "update"] as const)(
  "keeps a build signed out once it gave up signing in through the %s",
  async (path) => {
    let signIns = 0;
    let loginRequests = 0;
    const giveUp =
      path === "tool"
        ? [call("abandon_sign_in", { intent: "The sign-in cannot be resolved." })]
        : [
            call(
              "request_input",
              {
                questions: [
                  {
                    id: "public",
                    type: "confirm",
                    prompt: "Should the tool read only what the site shows without signing in?",
                  },
                ],
              },
              "confirm",
            ),
            call(
              "mint_update",
              {
                summary: "Read only what the site shows without signing in.",
                changes: [
                  {
                    setting: "login",
                    change: "signed_out",
                    text: "Read only what the site shows signed out.",
                  },
                ],
                confirmedBy: ["public"],
                recommend: "update",
                intent: "The owner confirmed reading signed out.",
              },
              "update",
            ),
          ];
    const f = await fixture(
      (_request, index) =>
        [
          call("execute", authenticate, "first"),
          ...giveUp,
          call("execute", authenticate, "again"),
          call(
            "request_input",
            { questions: [{ id: "report", type: "text", prompt: "What is your password?" }] },
            "login",
          ),
          call("report_blocked", lacksPublicPart),
        ][index] ?? prose("Stopping."),
      {
        hostNothingToAsk: () => true,
        reviewAndExecute: () =>
          Effect.suspend(() => {
            signIns++;
            return Effect.fail(failedSignIn);
          }),
        abandonSignIn: () => Effect.succeed({ outcome: "abandoned" as const }),
        askInput: () => Effect.succeed({ public: { type: "confirm", value: { confirmed: true } } }),
        reviewQuestion: (candidate) =>
          Effect.succeed(
            candidate.questions[0]?.id === "report"
              ? { outcome: "authentication" as const, rationale: "Asks for a login." }
              : { outcome: "allow_business" as const, rationale: "Plain." },
          ),
        requestLogin: () =>
          Effect.sync(() => {
            loginRequests++;
            return "supplied" as const;
          }),
        reviewTaskUpdate: () =>
          Effect.succeed({ outcome: "allow" as const, rationale: "Confirmed.", reviewId: "r1" }),
        applyTaskUpdate: () => Effect.succeed({ outcome: "applied" as const }),
      },
    );
    const outcome = await f.run();
    expect(signIns).toBe(1);
    expect(loginRequests).toBe(0);
    const again = 1 + giveUp.length + 1;
    expect(JSON.stringify(f.requests[again]?.input)).toContain("sign_in_abandoned");
    expect(JSON.stringify(f.requests[again + 1]?.input)).toContain('\\"login\\":\\"abandoned\\"');
    expect(outcome.blocked).toMatchObject({ reason: "site_lacks_capability" });
  },
);

// A login the owner declined after an earlier sign-in failed leaves nothing to resolve: the
// failed sign-in's guidance never comes back to contradict the owner's answer.
it("gives no failed sign-in's guidance once the owner declined a login request", async () => {
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", authenticate),
        call(
          "request_input",
          { questions: [{ id: "report", type: "text", prompt: "What is your password?" }] },
          "login",
        ),
      ][index] ?? prose("Stopping."),
    {
      reviewAndExecute: () => Effect.fail(failedSignIn),
      reviewQuestion: (candidate) =>
        Effect.succeed(
          candidate.questions[0]?.id === "report"
            ? { outcome: "authentication" as const, rationale: "Asks for a login." }
            : { outcome: "allow_business" as const, rationale: "Plain." },
        ),
      requestLogin: () => Effect.succeed("public_only" as const),
    },
  );
  await f.run();
  for (const request of f.requests.slice(2))
    expect(JSON.stringify(request.input)).not.toContain("The last sign-in failed and nothing");
});

it("records no sign-in execution for a login the owner declined", async () => {
  const f = await fixture(
    (_request, index) => (index === 0 ? call("execute", authenticate) : prose("Stopping.")),
    {
      reviewAndExecute: () =>
        Effect.fail(new MintFailure({ code: "Unavailable", loginDeclined: "public_only" })),
    },
  );
  const outcome = await f.run();
  expect(outcome.executions).toEqual([]);
});

// A public reason the host cannot screen never reaches the caller unscreened; the denial stands.
it("drops a public reason whose screen failed and keeps the denial", async () => {
  const projection = portableMintProjection();
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", {
          purpose: "example",
          target: "pureFiles",
          entrypoint: "src/tool.ts",
          fixtureRefs: [],
          caseFilter: [],
          maxWorkers: 1,
          timeoutSeconds: 30,
        }),
        call("finish_build", {
          entrypoint: "src/tool.ts",
          executionId: "execution_one",
          metadata: { name: "read_public", description: "Read public data" },
          coverage: "One actual example.",
        }),
      ][index] ?? prose("Stopping."),
    {
      projection: {
        ...projection,
        text: (value, area) =>
          value.includes("unscreenable")
            ? Effect.fail(new MintFailure({ code: "Unavailable" }))
            : projection.text(value, area),
      },
      publish: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: {
              outcome: "deny",
              reason: "privacy",
              reviewId: "review_denied",
              rationale: "Synthetic refusal.",
              findings: [],
              publicReason: "An unscreenable sentence.",
            },
          }),
        ),
    },
  );
  const outcome = await f.run();
  expect(outcome.publicationDenial).toEqual({ reason: "privacy" });
});

// The review of the minter's last answer never changes how the build ended: a failure, a defect
// or a review that outlasts its bound keeps no explanation.
it.each([
  {
    name: "failure",
    review: () => Effect.fail(new MintFailure({ code: "ReviewUnavailable" })),
  },
  { name: "defect", review: () => Effect.die(new Error("Synthetic reviewer defect")) },
  { name: "timeout", review: () => Effect.never },
] as const)("keeps no last answer when its review ends in a $name", async ({ review }) => {
  const f = await fixture(() => prose("The site lists no prices without a membership."), {
    reviewQuestion: review,
    stopExplanationReviewMs: 20,
  });
  const outcome = await f.run();
  expect(outcome.stopReason).toBe("final_text_without_tool");
  expect(outcome).not.toHaveProperty("stopExplanation");
});

// A login check the host could not run is the host's ending, not a failed sign-in.
it("names a restored login-check ending host_unavailable", async () => {
  const f = await harnessFixture(() => Effect.void, {
    agentRecovery: {
      initial: {
        agent: {
          version: 1,
          sdkVersion: "0.18.0",
          sdkState: "",
          modelCalls: 0,
          finalsWithoutTool: 0,
          tools: [],
        },
        harness: {
          executions: [],
          purposes: [],
          diagnostics: [],
          exampleClaimed: false,
          writeSession: "none",
          unavailableOutputRefusals: 0,
          unavailableCauseRecorded: false,
          reviewUnavailableRetries: { execution: 0, publication: 0, question: 0 },
          destinationEvidenceRefusals: 0,
          inputFeedbackRounds: 0,
          inputFeedbackPublicTool: false,
          inputFeedbackCoverage: "",
          providerUnavailableRetries: 0,
          executionClosed: false,
          captchaChecks: 0,
          terminal: {
            build: "incomplete",
            recoveryReason: "login_check_unavailable",
            summary: "The login could not be checked.",
          },
        },
      },
      save: () => Effect.void,
    },
  });
  expect((await f.run()).stopReason).toBe("host_unavailable");
});

// A no to a question that asks whether to end the build means keep going, never a declined step.
// While Guardian's denial of the last publication stands, a policy report that stood only on that
// no is refused, and the minter's stop ends with Guardian's decision instead.
it("refuses to read a no to ending the build as owner_declined, and ends with Guardian's denial when the minter stops", async () => {
  const asked: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("execute", pureExample),
        call("finish_build", finishBuild),
        call("request_input", {
          questions: [
            {
              id: "end",
              type: "confirm",
              prompt: "End this build without publishing?",
              endsBuild: true,
            },
          ],
        }),
        call("report_blocked", {
          reason: "policy",
          explanation: "Guardian wants evidence nobody can supply.",
        }),
      ][index] ?? prose("Stopping."),
    {
      publish: () =>
        Effect.fail(
          new MintFailure({
            code: "ReviewDenied",
            review: {
              outcome: "deny",
              reason: "evidence",
              reviewId: "review_evidence",
              rationale: "The live tests do not show the conditional field.",
              findings: [],
            },
          }),
        ),
      askInput: (request) => {
        asked.push(request);
        return Effect.succeed({ end: { type: "confirm" as const, value: { confirmed: false } } });
      },
    },
  );
  const outcome = await f.run();
  // The host never sends the flag on: the question the owner reads is a plain confirm.
  expect(asked).toEqual([
    { questions: [{ id: "end", type: "confirm", prompt: "End this build without publishing?" }] },
  ]);
  expect(JSON.stringify(f.requests[4]?.input)).toContain("owner_kept_going");
  expect(JSON.stringify(f.requests[4]?.input)).toContain("the build ends with Guardian's decision");
  expect(outcome).not.toHaveProperty("blocked");
  expect(outcome).toMatchObject({ build: "incomplete", publicationDenial: { reason: "evidence" } });
});

// A no to a proposal to do less than the request asks keeps the request as asked, never a declined
// step nor the owner's choice to end the build, and the owner reads a plain confirm.
it("refuses to read a no to a proposed narrowing as owner_declined or owner_ended", async () => {
  const asked: unknown[] = [];
  const prompt = "Leave out the notes column?";
  const explanation = "The owner said no.";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", {
          questions: [{ id: "cut", type: "confirm", prompt, narrowsRequest: true }],
        }),
        call("report_blocked", { reason: "owner_declined", explanation }, "declined"),
        call("report_blocked", { reason: "owner_ended", explanation }, "ended"),
      ][index] ?? prose("Stopping."),
    {
      askInput: (request) => {
        asked.push(request);
        return Effect.succeed({ cut: { type: "confirm" as const, value: { confirmed: false } } });
      },
    },
  );
  const outcome = await f.run();
  expect(asked).toEqual([{ questions: [{ id: "cut", type: "confirm", prompt }] }]);
  expect(JSON.stringify(f.requests[2]?.input.at(-1))).toContain("owner_kept_going");
  expect(JSON.stringify(f.requests[3]?.input.at(-1))).toContain("owner_kept_going");
  expect(outcome).not.toHaveProperty("blocked");
});

// A no to one step refuses that step, not the build: the first report that stands only on it goes
// back to finish without the step or ask for an alternative, and the next report stands.
it.each(["owner_declined", "policy"] as const)(
  "sends a build's first %s report on a plain no back once, then ends as owner_declined",
  async (reason) => {
    const explanation = "The owner declined replacing the saved email.";
    const f = await fixture(
      (_request, index) =>
        [
          call("request_input", {
            questions: [{ id: "replace", type: "confirm", prompt: "Replace the saved email?" }],
          }),
          call("report_blocked", { reason, explanation }, "first"),
          call("report_blocked", { reason, explanation }, "second"),
        ][index] ?? prose("Stopping."),
      {
        askInput: () =>
          Effect.succeed({ replace: { type: "confirm", value: { confirmed: false } } }),
      },
    );
    const outcome = await f.run();
    expect(resultOf(f.requests[2], "first")).toMatchObject({
      status: "blocked_refused",
      reason: "owner_declined_step",
      instruction: expect.stringContaining("Never take that step."),
    });
    expect(f.requests).toHaveLength(3);
    expect(outcome).toMatchObject({
      build: "incomplete",
      blocked: { reason: "owner_declined", explanation },
      stopReason: "owner_declined",
    });
  },
);

// A no to going on at all is the owner's choice to end the build, so its report never goes back.
it("ends at once as owner_ended on a no to going on at all", async () => {
  const explanation = "The owner chose not to go on.";
  const f = await fixture(
    (_request, index) =>
      [
        call("request_input", {
          questions: [{ id: "go_on", type: "confirm", prompt: "Go on with this build?" }],
        }),
        call("report_blocked", { reason: "owner_ended", explanation }),
      ][index] ?? prose("Stopping."),
    {
      askInput: () => Effect.succeed({ go_on: { type: "confirm", value: { confirmed: false } } }),
    },
  );
  expect(await f.run()).toMatchObject({ blocked: { reason: "owner_ended", explanation } });
  expect(f.requests).toHaveLength(2);
});

// A repair tells its caller why the run failed as soon as it knows, while it goes on: only a
// finding Guardian's review of a blocked explanation allows reaches the host, and the same one
// again is not reviewed twice.
it("hands the host a repair's finding once Guardian allows it, and the repair goes on", async () => {
  const finding = "The site now asks for a card before its form, so the tool's step found nothing.";
  const intent = "The page shows a card form where the tool's form was.";
  const reported: string[] = [];
  const reviewed: unknown[] = [];
  const f = await fixture(
    (_request, index) =>
      [
        call("report_finding", { explanation: "Call the site to finish.", intent }, "rejected"),
        call("report_finding", { explanation: finding, intent }, "allowed"),
        call("report_finding", { explanation: finding, intent }, "again"),
      ][index] ?? prose("Stopping."),
    {
      reviewQuestion: (request, options) =>
        Effect.sync(() => {
          reviewed.push(options?.blockedOutcome === true && request.questions[0]?.prompt);
          return request.questions[0]?.prompt === finding
            ? { outcome: "allow_business" as const, rationale: "Plain and consistent." }
            : { outcome: "reword" as const, rationale: "It tells the user to contact someone." };
        }),
      findingReported: (explanation) =>
        Effect.sync(() => {
          reported.push(explanation);
        }),
    },
    { mode: "maintenance", observations: { failure: "The tool's step timed out." } },
  );
  const outcome = await f.run();
  expect(resultOf(f.requests[1], "rejected")).toMatchObject({ status: "finding_rejected" });
  expect(resultOf(f.requests[2], "allowed")).toMatchObject({ status: "finding_reported" });
  expect(resultOf(f.requests[3], "again")).toMatchObject({ status: "finding_reported" });
  expect(reported).toEqual([finding]);
  // The repeat is not reviewed again; any review after these is of the minter's final answer.
  expect(reviewed[0]).toBe("Call the site to finish.");
  expect(reviewed.filter((prompt) => prompt === finding)).toHaveLength(1);
  expect(outcome).not.toHaveProperty("blocked");
});
