// A mint or run request's authenticationOrigins must each be a canonical https origin
// (`SignInOrigin`); anything else is refused before any page loads, so an http origin, a path, a
// user name or a non-canonical spelling is never trusted for typing or publishing.
import { Effect, Either } from "effect";
import { describe, expect, it } from "vitest";
import { makeRunSecrets } from "../../src/inputs/secrets.js";
import { admitAuthenticationOrigins, requestContext } from "../../src/standalone/request-context.js";
import type { StandaloneSession } from "../../src/standalone/session.js";

const admitted = (origins: readonly string[]) =>
  Either.isRight(Effect.runSync(Effect.either(admitAuthenticationOrigins({ authenticationOrigins: origins }))));

describe("admitAuthenticationOrigins", () => {
  it("admits canonical https origins, none, and an IDN in punycode", () => {
    expect(admitted([])).toBe(true);
    expect(Either.isRight(Effect.runSync(Effect.either(admitAuthenticationOrigins({}))))).toBe(true);
    expect(admitted(["https://login.identity.example"])).toBe(true);
    expect(admitted(["https://login.example:8443", "https://xn--bcher-kva.example"])).toBe(true);
  });
  for (const origin of [
    "http://login.identity.example",
    "https://login.identity.example/",
    "https://login.identity.example/sso/login",
    "https://LOGIN.identity.example",
    "https://login.identity.example:443",
    "https://user@login.identity.example",
    "https://user:pw@login.identity.example",
    " https://login.identity.example",
    "https://*.identity.example",
    "https://bücher.example",
    "login.identity.example",
    "",
  ])
    it(`refuses ${JSON.stringify(origin)}`, () => {
      expect(admitted([origin])).toBe(false);
      expect(admitted(["https://login.identity.example", origin])).toBe(false);
    });
});

describe("requestContext", () => {
  it("refuses a request with an http authentication origin before it opens the site", async () => {
    let opened = false;
    const session = {
      options: { ask: () => Effect.die("unused") },
      secrets: makeRunSecrets(),
      browser: {
        execute: () => {
          opened = true;
          return Effect.void;
        },
      },
    } as unknown as StandaloneSession;
    const result = await Effect.runPromise(
      Effect.either(
        requestContext(session, {
          url: "https://www.example.com/",
          intent: "Read",
          effect: "read",
          authenticationOrigins: ["http://login.example.com"],
          allowSignInOnAuthenticationOrigins: true,
        }),
      ),
    );
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) expect(String(result.left)).toContain("https origin");
    expect(opened).toBe(false);
  });
});

describe("plainSignInOrigin", () => {
  it("is the one rule the request check and the publication drop share", async () => {
    const { plainSignInOrigin } = await import("../../src/runtime/sign-in-origins.js");
    expect(plainSignInOrigin("https://login.identity.example")).toBe(true);
    expect(plainSignInOrigin("https://login.identity.example:8443")).toBe(true);
    for (const origin of ["https://*.identity.example", "https://login_id.identity.example", "http://login.identity.example", "https://login.identity.example/"])
      expect(plainSignInOrigin(origin), origin).toBe(false);
  });
});
