// Failure modes covered: the local host leaves the agent's note on a step out of its execution
// review, or sends a value the caller gave privately through it unredacted.
import { OpenAIProvider, setDefaultModelProvider, Usage } from "@openai/agents";
import type { ModelProvider, ModelRequest } from "@openai/agents";
import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";
import { localRuntimeAssets } from "../../src/execution/local-runtime-assets.js";
import { ownerNamedOrigins } from "../../src/guardian/owner-named-origins.js";
import { makeRunSecrets } from "../../src/inputs/secrets.js";
import { requestContext } from "../../src/standalone/request-context.js";
import type { StandaloneSession } from "../../src/standalone/session.js";

afterEach(() => setDefaultModelProvider(new OpenAIProvider()));

/** Guardian's model: it records each request and allows the step as a read. */
const allowing = () => {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    getModel: () => ({
      getResponse: (request) => {
        requests.push(request);
        return Promise.resolve({
          usage: new Usage(),
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({
                    outcome: "allow",
                    rationale: "Reads the account page.",
                    reason: null,
                    findings: null,
                    publicReason: null,
                    label: null,
                    action: "read",
                    refusal: null,
                    refusalGround: null,
                    advice: null,
                  }),
                },
              ],
            },
          ],
        });
      },
      getStreamedResponse: () => {
        throw new Error("Unused stream");
      },
    }),
  };
  return { requests, provider };
};

it("sends the agent's note on a step to its review with private values redacted", async () => {
  const secrets = makeRunSecrets();
  secrets.register("member-7731");
  const { requests, provider } = allowing();
  // The parts of a local session a review uses; the browser is never opened.
  const session = {
    options: { ask: () => Effect.die("unused"), guardianProvider: provider },
    policy: "{{ tenant_policy_config }}",
    secrets,
    trustedSources: new Map(await Effect.runPromise(localRuntimeAssets)),
    projection: {
      text: (value: string) => Effect.sync(() => secrets.redact(value)),
      json: (value: unknown) => Effect.succeed(value),
      source: (_path: string, value: string) => Effect.succeed(value),
    },
    browser: { execute: () => Effect.void },
  } as unknown as StandaloneSession;
  await Effect.runPromise(
    requestContext(session, {
      intent: "Read the account page",
      url: "https://account.example.test/",
      effect: "read",
    }).pipe(
      Effect.flatMap((context) =>
        context.review({
          entrypoint: "operation/src/tool.mjs",
          sources: new Map([["operation/src/tool.mjs", "await page.textContent('main');\n"]]),
          input: {},
          currentExecution: { purpose: "explore", target: "liveBrowser" },
          agentNote: "Read the account page for member-7731 to find the plan name.",
        }),
      ),
    ),
  );
  const input = requests[0]?.input;
  const items = Array.isArray(input) ? input : [{ role: "user", content: input }];
  const request = items.flatMap((item) =>
    "role" in item && item.role === "user" && typeof item.content === "string"
      ? [JSON.parse(item.content) as { submitted_call: { agentNote?: string } }]
      : [],
  )[0];
  const note = request?.submitted_call.agentNote;
  expect(note).toMatch(/^Read the account page for .+ to find the plan name\.$/u);
  expect(note).not.toContain("member-7731");
});

// Guardian judges a setup step by what it sends, so the local host must show which step claims it.
it("sends a write path's setup steps to the act step's review", async () => {
  const { requests, provider } = allowing();
  const secrets = makeRunSecrets();
  const session = {
    options: { ask: () => Effect.die("unused"), guardianProvider: provider },
    policy: "{{ tenant_policy_config }}",
    secrets,
    trustedSources: new Map(await Effect.runPromise(localRuntimeAssets)),
    projection: {
      text: (value: string) => Effect.sync(() => secrets.redact(value)),
      json: (value: unknown) => Effect.succeed(value),
      source: (_path: string, value: string) => Effect.succeed(value),
    },
    browser: { execute: () => Effect.void },
  } as unknown as StandaloneSession;
  const writePath = {
    steps: [
      { commit: "open-cart", does: "starts the site's empty cart", setup: true as const },
      { commit: "add-items", does: "adds the requested items" },
    ],
    ends: "The cart's priced items",
  };
  await Effect.runPromise(
    requestContext(session, {
      intent: "Put the requested items in the cart and read its prices",
      url: "https://shop.example.test/",
      effect: "write",
    }).pipe(
      Effect.flatMap((context) =>
        context.review({
          entrypoint: "operation/src/tool.mjs",
          sources: new Map([["operation/src/tool.mjs", "await page.textContent('main');\n"]]),
          input: {},
          currentExecution: { purpose: "act", target: "liveBrowser" },
          writePath,
        }),
      ),
    ),
  );
  const input = requests[0]?.input;
  const items = Array.isArray(input) ? input : [{ role: "user", content: input }];
  const request = items.flatMap((item) =>
    "role" in item && item.role === "user" && typeof item.content === "string"
      ? [JSON.parse(item.content) as { submitted_call: { writePath?: unknown } }]
      : [],
  )[0];
  expect(request?.submitted_call.writePath).toEqual(writePath);
});

// An http address on the site's own domain could send a signed-in session's cookies unencrypted, so
// once a sign-in is verified the local host tells Guardian and that address stops counting as named.
it("tells an execution review the session is signed in once a sign-in is verified", async () => {
  const { requests, provider } = allowing();
  const secrets = makeRunSecrets();
  const session = {
    options: { ask: () => Effect.die("unused"), guardianProvider: provider },
    policy: "{{ tenant_policy_config }}",
    secrets,
    trustedSources: new Map(await Effect.runPromise(localRuntimeAssets)),
    projection: {
      text: (value: string) => Effect.sync(() => secrets.redact(value)),
      json: (value: unknown) => Effect.succeed(value),
      source: (_path: string, value: string) => Effect.succeed(value),
    },
    browser: { execute: () => Effect.void },
  } as unknown as StandaloneSession;
  const step = {
    entrypoint: "operation/src/tool.mjs",
    sources: new Map([["operation/src/tool.mjs", "await page.textContent('main');\n"]]),
    input: {},
    currentExecution: { purpose: "explore", target: "liveBrowser" },
  } as const;
  await Effect.runPromise(
    requestContext(session, {
      intent: "Check my orders on http://www.example.com",
      url: "https://www.example.com/",
      effect: "read",
    }).pipe(
      Effect.flatMap((context) =>
        context.review(step).pipe(
          Effect.zipRight(
            context.recorded(
              { purpose: "authenticate", target: "liveBrowser" },
              Effect.succeed({
                executionId: "signed-in",
                status: "completed",
                effect: "verified",
                observations: [],
                authentication: { state: "authenticated", effect: "verified" },
              } as never),
            ),
          ),
          Effect.zipRight(context.review(step)),
        ),
      ),
    ),
  );
  const reviews = requests.map(({ input }) => {
    const items = Array.isArray(input) ? input : [{ role: "user", content: input }];
    return items
      .flatMap((item) =>
        "role" in item && item.role === "user" && typeof item.content === "string"
          ? [
              JSON.parse(item.content) as {
                trusted_authority: { ownerNamedOrigins?: readonly string[] };
                trusted_execution_context: { session?: string };
              },
            ]
          : [],
      )
      .at(-1);
  });
  expect(reviews).toHaveLength(2);
  expect(reviews[0]?.trusted_execution_context).not.toHaveProperty("session");
  expect(reviews[0]?.trusted_authority.ownerNamedOrigins).toEqual(["http://www.example.com"]);
  expect(reviews[1]?.trusted_execution_context.session).toBe("signed_in");
  expect(reviews[1]?.trusted_authority).not.toHaveProperty("ownerNamedOrigins");
});

// The local host keeps one answer per prompt, so a prompt answered again has to move to the end, or
// an older yes to another prompt reads as the later answer.
it("reads the owner's latest answer about an http address, whichever prompt it answered", async () => {
  const secrets = makeRunSecrets();
  const session = {
    options: { ask: () => Effect.die("unused"), guardianProvider: allowing().provider },
    policy: "{{ tenant_policy_config }}",
    secrets,
    trustedSources: new Map(await Effect.runPromise(localRuntimeAssets)),
    projection: {
      text: (value: string) => Effect.sync(() => secrets.redact(value)),
      json: (value: unknown) => Effect.succeed(value),
      source: (_path: string, value: string) => Effect.succeed(value),
    },
    browser: { execute: () => Effect.void },
  } as unknown as StandaloneSession;
  const form = "http://forms.example.net:8080";
  const [first, second] = [`${form} is not encrypted. Send anyway?`, `Send to ${form} unencrypted?`];
  const namedAfter = (answers: readonly (readonly [prompt: string, confirmed: boolean])[]) =>
    Effect.runPromise(
      requestContext(session, {
        intent: "Send my form",
        url: "https://www.example.com/",
        effect: "read",
      }).pipe(
        Effect.flatMap((context) =>
          Effect.forEach(answers, ([prompt, confirmed]) =>
            context.answered(
              {
                id: "7f3b8d0a-4c5e-4a91-9d2c-3e4f5a6b7c8d",
                source: "agent",
                questions: [{ id: "send", type: "confirm", prompt }],
              },
              { send: { type: "confirm", value: { confirmed } } },
            ),
          ).pipe(
            Effect.map(() =>
              ownerNamedOrigins({
                answeredQuestions: context.answeredQuestions,
                allowedOrigins: ["https://www.example.com"],
              }),
            ),
          ),
        ),
      ),
    );
  expect(
    await namedAfter([
      [first, false],
      [second, true],
      [first, false],
    ]),
  ).toEqual([]);
  expect(
    await namedAfter([
      [first, true],
      [second, false],
      [first, true],
    ]),
  ).toEqual([form]);
});
