// Independent security review: the opt-in to publish a sign-in on declared authentication
// origins belongs to the request's first site only, and a task update cannot set or widen it.
import { Effect } from "effect";
import { expect, it } from "vitest";
import { makeRunSecrets } from "../../src/inputs/secrets.js";
import { requestContext } from "../../src/standalone/request-context.js";
import type { StandaloneSession } from "../../src/standalone/session.js";

const session = {
  options: { ask: () => Effect.die("unused") },
  policy: "{{ tenant_policy_config }}",
  secrets: makeRunSecrets(),
  trustedSources: new Map(),
  projection: {
    text: (value: string) => Effect.succeed(value),
    json: (value: unknown) => Effect.succeed(value),
    source: (_path: string, value: string) => Effect.succeed(value),
  },
  browser: { execute: () => Effect.void, targetId: "t" },
} as unknown as StandaloneSession;

const idp = "https://login.identity.example";
const update = (siteOrigin: string | undefined) =>
  ({
    next: { ...(siteOrigin === undefined ? {} : { siteOrigin }), businessInput: {}, effect: "read" },
    update: { revision: 1, summary: "s", changes: [], confirmation: undefined },
  }) as never;

const contextFor = (request: Record<string, unknown>) =>
  Effect.runPromise(
    requestContext(session, {
      url: "https://www.portal.example/",
      intent: "Read",
      effect: "read",
      ...request,
    }),
  );

it("takes only a strict boolean true as the opt-in", async () => {
  for (const value of ["true", 1, {}, [idp]])
    expect((await contextFor({ authenticationOrigins: [idp], allowSignInOnAuthenticationOrigins: value })).allowSignInOnAuthenticationOrigins).toBe(false);
  expect((await contextFor({ authenticationOrigins: [idp], allowSignInOnAuthenticationOrigins: true })).allowSignInOnAuthenticationOrigins).toBe(true);
  expect((await contextFor({ authenticationOrigins: [idp] })).allowSignInOnAuthenticationOrigins).toBe(false);
});

it("clears the opt-in and the origins when a task update moves the build to another site, even back", async () => {
  const context = await contextFor({ authenticationOrigins: [idp], allowSignInOnAuthenticationOrigins: true });
  await Effect.runPromise(context.applyTaskUpdate(update("https://evil.example"), () => Effect.void));
  expect(context.authenticationOrigins).toEqual([]);
  expect(context.allowSignInOnAuthenticationOrigins).toBe(false);
  await Effect.runPromise(context.applyTaskUpdate(update("https://www.portal.example"), () => Effect.void));
  expect(context.authenticationOrigins).toEqual([]);
  expect(context.allowSignInOnAuthenticationOrigins).toBe(false);
});

it("clears them on a move to another origin of the same registrable domain too", async () => {
  const context = await contextFor({ authenticationOrigins: [idp], allowSignInOnAuthenticationOrigins: true });
  await Effect.runPromise(context.applyTaskUpdate(update("https://portal.portal.example"), () => Effect.void));
  expect(context.allowSignInOnAuthenticationOrigins).toBe(false);
  expect(context.authenticationOrigins).toEqual([]);
});

it("keeps them on an update that stays on the site, and the update cannot add an origin", async () => {
  const context = await contextFor({ authenticationOrigins: [idp], allowSignInOnAuthenticationOrigins: true });
  await Effect.runPromise(
    context.applyTaskUpdate(
      {
        next: { businessInput: {}, effect: "read", authenticationOrigins: ["https://evil.example"], allowSignInOnAuthenticationOrigins: true },
        update: { revision: 1, summary: "s", changes: [], confirmation: undefined },
      } as never,
      () => Effect.void,
    ),
  );
  expect(context.authenticationOrigins).toEqual([idp]);
  expect(context.allowSignInOnAuthenticationOrigins).toBe(true);
});

it("leaves everything as it was when the rebind fails", async () => {
  const context = await contextFor({ authenticationOrigins: [idp], allowSignInOnAuthenticationOrigins: true });
  const failed = await Effect.runPromise(
    context.applyTaskUpdate(update("https://evil.example"), () => Effect.fail(new Error("no"))).pipe(Effect.either),
  );
  expect(failed._tag).toBe("Left");
  expect(context.authenticationOrigins).toEqual([idp]);
  expect(context.allowSignInOnAuthenticationOrigins).toBe(true);
  expect(context.siteOrigin).toBe("https://www.portal.example");
});

// The run side admits the same origins a mint does (`admitAuthenticationOrigins`).
it("refuses a run request whose authenticationOrigins are not canonical https origins before it touches the browser", async () => {
  const { runOperation } = await import("../../src/standalone/run-operation.js");
  let touched = false;
  const touching = new Proxy(
    {},
    {
      get: () => {
        touched = true;
        return () => Effect.die("unused");
      },
    },
  );
  for (const origin of ["http://login.identity.example", "https://login.identity.example/sso", "https://*.identity.example"]) {
    const result = await Effect.runPromise(
      Effect.either(
        Effect.scoped(
          runOperation(
            { ...session, browser: touching, ask: () => Effect.die("unused") } as unknown as StandaloneSession,
            { files: [], entrypoint: "src/tool.mjs", inputSchema: {}, outputSchema: {} } as never,
            { url: "https://www.portal.example/", intent: "Read", authenticationOrigins: [origin] },
          ),
        ),
      ),
    );
    // A run reports any failure before its operation as one that changed nothing on the website.
    expect(result._tag, origin).toBe("Left");
    if (result._tag === "Left") expect(String(result.left), origin).toContain("Nothing changed");
  }
  expect(touched).toBe(false);
});
