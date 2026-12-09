// Independent security review of `dropPermittedForeignOrigins`: negative cases the patch's own
// tests leave out, on a sign-in's screens. Local only (branch review/security-tests). The
// libraries are built by hand, as a tampered or hand-made one would be, so pages no recorder
// writes still reach the check.
import { Effect, Either, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { SignInStates, StateEntry } from "../../src/destinations/sign-in-states.js";
import {
  checkSignInScreens,
  dropPermittedForeignOrigins,
  type SignInScreens,
} from "../../src/mint/sign-in-version.js";
import { trustedUrl } from "../../src/runtime/sign-in-origins.js";
import { admitAuthenticationOrigins } from "../../src/standalone/request-context.js";

const site = "https://www.example.com";
const idp = "https://login.identity.example";
/** Where a published sign-in starts: the site's own login route, which redirects to the provider. */
const siteEntry = `${site}/sso`;

const state = (index: number, step: Record<string, unknown>): StateEntry =>
  ({
    format: 1,
    kind: "state",
    key: index.toString(16).padStart(32, "0"),
    source: "recorded",
    fingerprint: { top: idp, boxes: [], submit: true },
    step,
  }) as unknown as StateEntry;

const screensOf = (
  steps: readonly Record<string, unknown>[],
  entryUrl = siteEntry,
  header: { readonly workspace?: { readonly parent: string } } = {},
): SignInScreens => ({
  entryUrl,
  states: {
    ...header,
    states: steps.map((step, index) => state(index, step)),
    transitions: [],
    signedIn: [
      {
        format: 1,
        kind: "signed_in",
        key: "f".repeat(32),
        selector: "[data-testid=account-menu]",
        openPath: "/account",
      },
    ],
  } as SignInStates,
});

const screens = (page: string, entryUrl = siteEntry, popup?: string) =>
  screensOf(
    [
      {
        page,
        fields: [{ selector: "#password", slot: "password" }],
        submit: "#sign-in",
        ...(popup === undefined ? {} : { popup: { opener: "primary", origin: popup } }),
      },
    ],
    entryUrl,
  );
const check = (s: SignInScreens) =>
  checkSignInScreens({ siteOrigin: site, screens: s, signedOutSnapshots: [] });
const kept = (s: SignInScreens, origins: readonly string[]) =>
  dropPermittedForeignOrigins(check(s), s, origins);
const pagePart = "states.states[0].step.page";

describe("review: declared origins that are not canonical are ignored (fail closed)", () => {
  for (const declared of [
    "https://LOGIN.identity.example", // uppercase
    "https://login.identity.example:443", // explicit default port
    "https://login.identity.example.", // trailing dot
    "https://user@login.identity.example", // userinfo
    "https://bücher.example", // IDN in Unicode form, not punycode
    " https://login.identity.example", // whitespace
    "https://*.identity.example", // wildcard
  ])
    it(`ignores ${JSON.stringify(declared)}`, () => {
      const s = screens(`${idp}/sso/login`);
      expect(kept(s, [declared])).toEqual(check(s));
    });
});

describe("review: pages that only look like a declared origin keep their finding", () => {
  for (const page of [
    "https://login.identity.example./sso/login", // trailing dot: another origin to WHATWG
    "https://login.identity.example:8443/sso/login", // another port
    "https://login.identity.example.evil.example/sso/login", // suffix extension
    "https://evil.example/login.identity.example/sso/login", // origin in the path
    "https://login.identity.example%2e/sso/login", // percent-encoded trailing dot
    "blob:https://login.identity.example/7c5e", // blob: carries the origin but is not https
    "about:blank",
    "data:text/html,<form>",
    "/sso/login", // a bare path
  ])
    it(`keeps ${JSON.stringify(page)}`, () => {
      const s = screens(page);
      const before = check(s).filter((f) => f.part === pagePart);
      const after = kept(s, [idp]).filter((f) => f.part === pagePart);
      expect(after).toEqual(before);
    });
});

describe("review: equivalent spellings of the declared origin are dropped (same origin)", () => {
  for (const page of [
    "https://LOGIN.Identity.Example/sso/login",
    "https://login.identity.example:443/sso/login",
    "https:\\\\login.identity.example\\sso\\login",
  ])
    it(`drops ${JSON.stringify(page)}`, () => {
      expect(kept(screens(page), [idp])).toEqual([]);
    });
  it("matches an IDN page to its punycode origin", () => {
    const puny = new URL("https://bücher.example").origin;
    expect(kept(screens("https://bücher.example/login"), [puny])).toEqual([]);
  });
});

describe("review: the entry URL", () => {
  it("never drops the entry URL's foreign_origin, with or without a return parameter", () => {
    for (const entry of [
      `${idp}/sso/login`,
      `${idp}/sso/login?returnUrl=https%3A%2F%2Fother-rp.example%2Fcallback`,
      `${idp}/idp/SSO?TARGET=https://other-rp.example/`,
    ])
      expect(kept(screens(`${idp}/sso/login`, entry), [idp]), entry).toEqual([
        { rule: "foreign_origin", part: "entryUrl" },
      ]);
  });
  it("still refuses an entry URL with userinfo on the declared origin (url_credentials)", () => {
    const s = screens(`${idp}/sso/login`, "https://bob:pw@login.identity.example/sso/login");
    expect(kept(s, [idp])).toContainEqual({ rule: "url_credentials", part: "entryUrl" });
    expect(kept(s, [idp])).toContainEqual({ rule: "foreign_origin", part: "entryUrl" });
  });
});

describe("review: userinfo on a state's page or popup", () => {
  it("keeps the finding of a state page with userinfo on the declared origin (fixed by the tightening)", () => {
    // checkSignInScreens has no url_credentials rule for state pages, so the drop itself keeps it.
    // The runtime's trustedUrl refuses typing on such a URL too.
    for (const page of [
      "https://bob:pw@login.identity.example/sso/login",
      "https://bob@login.identity.example/sso/login",
      "https://:pw@login.identity.example/sso/login",
    ]) {
      expect(kept(screens(page), [idp]), page).toEqual([{ rule: "foreign_origin", part: pagePart }]);
      expect(trustedUrl(site, [idp], page)).toBe(false);
    }
  });
  it("keeps the finding of a popup whose origin carries userinfo", () => {
    const s = screens(`${idp}/sso/login`, siteEntry, "https://bob@login.identity.example");
    expect(kept(s, [idp])).toEqual([{ rule: "foreign_origin", part: "states.states[0].step.popup.origin" }]);
  });
});

describe("review: the opt-in never drops a non-foreign_origin finding on a declared origin", () => {
  it("keeps insecure_origin, page_names_contact, wildcard_placement, sign_out and one_time_url", () => {
    const s = screensOf(
      [
        { page: "http://login.identity.example/sso/login", fields: [{ selector: "#e", accepts: ["email"] }], submit: "#n" },
        { page: `${idp}/users/***-***-1234/sign-out`, fields: [{ selector: "#p", slot: "password" }], submit: "#s" },
        { page: `${idp}/team/*/password`, anySegments: [1], fields: [{ selector: "#q", slot: "password" }], submit: "#t" },
      ],
      `${idp}/oauth2/authorize?client_id=web&state=Zm9vYmFyMTIzNDU2Nzg5MA`,
      { workspace: { parent: "example.com" } },
    );
    const findings = check(s);
    const after = kept(s, [idp]);
    const rules = new Set(after.map((f) => f.rule));
    expect(findings).not.toContainEqual({ rule: "invalid_recipe", part: "states.states" });
    // Exactly the https declared-origin foreign_origin findings go; every other finding survives.
    const key = (f: { rule: string; part: string }) => `${f.rule}@${f.part}`;
    const dropped = findings.filter((f) => !after.map(key).includes(key(f)));
    expect(dropped.length).toBeGreaterThan(0);
    expect(dropped.every((f) => f.rule === "foreign_origin" && f.part !== "entryUrl")).toBe(true);
    expect(after).toContainEqual({ rule: "foreign_origin", part: pagePart });
    expect(after).toContainEqual({ rule: "foreign_origin", part: "entryUrl" });
    for (const rule of ["insecure_origin", "one_time_url", "page_names_contact", "sign_out", "wildcard_placement"])
      expect(rules.has(rule as never), rule).toBe(true);
  });
});

describe("review: a popup on a declared origin over a page off it", () => {
  it("drops only the popup's finding, not the undeclared page's", () => {
    expect(kept(screens("https://evil.example/login", siteEntry, idp), [idp])).toEqual([
      { rule: "foreign_origin", part: pagePart },
    ]);
  });
});

describe("review: a step-up state's page is treated as any other state's", () => {
  it("drops it only on the declared origin", () => {
    const declared = screens(`${idp}/sso/verify`);
    const stepUp: SignInScreens = {
      ...declared,
      states: {
        ...declared.states,
        states: declared.states.states.map((entry) => ({ ...entry, stepUp: true as const })),
      },
    };
    expect(kept(stepUp, [idp])).toEqual([]);
    const elsewhere = screens("https://verify.other.example/sso/verify");
    expect(kept(elsewhere, [idp])).toEqual([{ rule: "foreign_origin", part: pagePart }]);
  });
});

describe("review: run-time trust matches publication's notion of the origin", () => {
  it("trusts exactly the declared origin and refuses the look-alikes", () => {
    expect(trustedUrl(site, [idp], `${idp}/sso/login`)).toBe(true);
    for (const url of [
      "https://login.identity.example./sso/login",
      "https://login.identity.example:8443/sso/login",
      "https://login.identity.example.evil.example/",
      "http://login.identity.example/sso/login",
      "https://other.identity.example/",
    ])
      expect(trustedUrl(site, [idp], url), url).toBe(false);
  });
  it("a declared http origin, which trustedUrl alone would trust, is refused at the request (fixed by the tightening)", () => {
    expect(trustedUrl(site, ["http://login.identity.example"], "http://login.identity.example/x")).toBe(true);
    const admitted = Effect.runSync(
      Effect.either(admitAuthenticationOrigins({ authenticationOrigins: ["http://login.identity.example"] })),
    );
    expect(Either.isLeft(admitted)).toBe(true);
  });
});

describe("review: the MCP mint tool's schema has no allowSignInOnAuthenticationOrigins", () => {
  it("strips the flag silently (fail closed): only the library API can set it", async () => {
    const { Deployment } = await import("../../src/standalone/artifact-files.js");
    const MintRequest = Schema.Struct({
      name: Deployment.fields.name,
      ...Deployment.fields.request.fields,
      input: Schema.optional(Schema.Unknown),
    });
    const decoded = Schema.decodeUnknownSync(MintRequest)({
      name: "read_account",
      url: "https://www.example.com/",
      intent: "Read",
      effect: "read",
      authenticationOrigins: [idp],
      allowSignInOnAuthenticationOrigins: true,
    });
    expect("allowSignInOnAuthenticationOrigins" in decoded).toBe(false);
  });
});
