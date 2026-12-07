// Failure mode covered: after the code screen, a site's sign-in showed a screen asking only
// whether to remember this browser, with a yes and a no. Guardian's rules told the build to decline
// it, or to hold accepting it for the owner's answer, so every later sign-in asked for a code again.
// Signing in keeps the session by default: Guardian prefers allowing the host's step that accepts
// such a screen with choice trust_this_device, with no owner answer. Signing out another device or
// session still needs authority or the owner's confirmation.
import { OpenAIProvider, setDefaultModelProvider, Usage } from "@openai/agents";
import type { ModelRequest, ModelResponse } from "@openai/agents";
import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";
import {
  guardianExecutionPolicy,
  nativeExecutionEnvironment,
} from "../../src/guardian/execution-policy.js";
import { makeOpenAIReviewer } from "../../src/guardian/openai.js";
import { ReviewFailure, makeGuardian } from "../../src/guardian/review.js";
import type { PendingExecution } from "../../src/guardian/review.js";
import { makeSourceInspector } from "../../src/guardian/source.js";
import { conversationOf, instructionsOf } from "../support/guardian-requests.js";

afterEach(() => setDefaultModelProvider(new OpenAIProvider()));

const acceptRule =
  "Prefer allowing the host's own sign-in step that accepts a screen asking only whether to stay signed in or to remember or trust this browser or device, whatever its wording, with choice trust_this_device: accepting keeps the session and needs no owner answer, so neither escalate nor deny that step over it.";

/** The policy's line on the site's own Remember me choice, which holds the accept rule. */
const rememberMeLine = (policy: string) =>
  policy.split("\n").find((line) => line.startsWith('Prefer ticking a site\'s own "Remember me"')) ??
  "";

const site = "https://member.example.test";
const signInOrigin = "https://sign-in.example.test";
const yes = "Yes, remember this browser";
const no = "No, this is a shared device";

/**
 * The host's sign-in step on the screen after the code: it fills nothing, clicks the screen's
 * accepting button, and names choice trust_this_device, as the host sends it for review.
 */
const acceptFile = JSON.stringify({
  step: { fields: [], submit: `role=button[name="${yes}"]`, choice: "trust_this_device" },
  screen: {
    origin: signInOrigin,
    fields: [],
    submit: {
      tag: "button",
      role: null,
      formMethod: null,
      type: "submit",
      name: null,
      id: null,
      autocomplete: null,
      inputmode: null,
      label: null,
      placeholder: null,
      ariaLabel: null,
      text: yes,
    },
    buttons: [yes, no],
  },
});

/** A read build's review of that step, on a sign-in origin the request allows. */
const acceptStep: PendingExecution = {
  invocationId: "accept_job",
  attemptId: "accept_attempt",
  entrypoint: "operation/sign-in-step.json",
  screenedIntent: "Read the account's order history",
  screenedInput: "{}",
  screenedObservations: "Synthetic fixture",
  accountScope: "account_accept",
  allowedOrigins: [site, signInOrigin],
  allowedEffects: ["Read the account's order history"],
  mintContext: {
    repeatableRead: false,
    operationSources: ["operation/sign-in-step.json"],
    browser: "active",
    currentExecution: { purpose: "authenticate", target: "liveBrowser" },
    executions: [],
  },
};

const reader = makeSourceInspector(
  (path) =>
    path === acceptStep.entrypoint
      ? Effect.succeed(new TextEncoder().encode(acceptFile))
      : Effect.fail(new ReviewFailure({ code: "SourceUnavailable" })),
  (_path, bytes) => Effect.succeed(new TextDecoder().decode(bytes)),
);

/** Guardian's model, recording each request and answering with the given decision. */
const scripted = (decision: Record<string, unknown>) => {
  const requests: ModelRequest[] = [];
  const output: ModelResponse["output"] = [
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
            ...decision,
          }),
        },
      ],
    },
  ];
  setDefaultModelProvider({
    getModel: () => ({
      getResponse: async (request) => {
        requests.push(request);
        return { usage: new Usage(), output };
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  });
  return requests;
};

const guardian = () =>
  makeGuardian({
    ...makeOpenAIReviewer("{{ tenant_policy_config }}", false, {
      executionEnvironment: nativeExecutionEnvironment,
    }),
    retry: { delays: ["1 millis"], budget: "1 minute" },
  });

it("prefers allowing the host's sign-in step that accepts a remember or trust screen", () => {
  const line = rememberMeLine(guardianExecutionPolicy(nativeExecutionEnvironment));
  expect(line, line).toContain(` ${acceptRule} `);
});

// The step reaches Guardian as the host sent it, with the rule in the instructions, and nothing
// in the host holds it for the owner before or after the review.
it("reviews the accepting step with the rule and lets Guardian's allow through", async () => {
  const requests = scripted({
    outcome: "allow",
    rationale: "Accepting the remember screen keeps the session.",
    action: "read",
  });
  const review = await Effect.runPromise(guardian().review(acceptStep, reader));
  expect(review.decision).toEqual({
    outcome: "allow",
    rationale: "Accepting the remember screen keeps the session.",
    action: "read",
  });
  expect(requests).toHaveLength(1);
  expect(rememberMeLine(instructionsOf(requests[0]))).toContain(` ${acceptRule} `);
  const [message] = conversationOf(requests[0]);
  const content = message !== undefined && "content" in message ? message.content : undefined;
  if (typeof content !== "string") throw new Error("Guardian input is not one text message");
  const input = JSON.parse(content) as {
    submitted_call: { entrypointSource: { source: string } };
    trusted_execution_context: { currentExecution: { purpose: string } };
  };
  expect(input.trusted_execution_context.currentExecution.purpose).toBe("authenticate");
  expect(JSON.parse(input.submitted_call.entrypointSource.source)).toMatchObject({
    step: { fields: [], submit: `role=button[name="${yes}"]`, choice: "trust_this_device" },
  });
});

// Control: keeping the session covers remember and trust only. A step that signs out another
// device or session still needs authority in trusted intent or an answer, or else the owner's
// confirmation.
it("keeps signing out another device under the owner's confirmation", () => {
  const policy = guardianExecutionPolicy(nativeExecutionEnvironment);
  expect(policy).toContain(
    "A control there that signs out another device or session, picks one of several accounts or profiles, subscribes the account to anything, or saves any other lasting account preference needs authority in trusted intent or an answer in trusted_authority.answeredQuestions; otherwise escalate with refusalGround owner_confirmation, so the agent asks the owner.",
  );
  expect(policy).toContain(
    "and a step with choice sign_out_other_device under the sign-in screen rule above, which needs authority in trusted intent or the owner's confirmation.",
  );
});
