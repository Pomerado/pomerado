// Failure modes covered: a version one account's sign-in recorded publishes a selector, page, entry
// URL or marker that names that account, in a path or a host label, or copies a masked contact or
// number; a marker a signed-out page shows, or a URL path alone that a sign-in page has, passes; a
// step, or an account page the marker opens, that signs out passes; an entry URL that is one
// authorization request, or carries credentials, passes; an entry URL, page or popup on another
// site or over http, or a workspace step without a workspace relation for the site, passes; a
// recipe no host reads, such as one with no steps or a workspace page that names a host, passes; a
// workspace step under a valid relation is refused; a one-time entry URL the host already asked
// about is refused, for its spent values too; a step page, selector or marker holding the
// `[private]` mask passes when the caller passes no identity values; a step page whose every
// segment is written as `*` passes; a URL path marker on a sign-in screen whose page writes a
// segment as `*` passes. The same checks on a sign-in's screens: a state's step or any marker the
// library ships that names an account, signs out or leaves the site passes; a workspace step in a
// library whose relation names another domain passes; screens with no state or no marker pass.
import { describe, expect, it } from "vitest";
import {
  appendSignInStates,
  signInStatesOf,
  type SignInStates,
} from "../../src/destinations/sign-in-states.js";
import {
  checkSignInScreens,
  checkSignInVersion,
  dropPermittedForeignOrigins,
  type SignInScreens,
  type SignInVersion,
  type SignInVersionInput,
} from "../../src/mint/sign-in-version.js";

const site = "https://www.example.com";

const version: SignInVersion = {
  entryUrl: "https://www.example.com/login",
  recipe: {
    version: 1,
    steps: [
      {
        page: "https://www.example.com/login",
        fields: [{ selector: "#email", accepts: ["email"] }],
        submit: "button[type=submit]",
      },
      {
        page: "https://login.example.com/password",
        fields: [{ selector: "#password", slot: "password" }],
        submit: "#sign-in",
      },
    ],
    signedIn: { selector: "[data-testid=account-menu]", openPath: "/account" },
  },
};

/** A version whose sign-in continues on each login's own workspace host on the site's domain. */
const workspaceVersion: SignInVersion = {
  ...version,
  recipe: {
    version: 4,
    workspace: { parent: "example.com" },
    steps: [
      version.recipe.steps[0]!,
      {
        origin: "workspace",
        page: "/password",
        fields: [{ selector: "#password", slot: "password" }],
        submit: "#next",
      },
    ],
    signedIn: version.recipe.signedIn,
  },
};

const signedOut = {
  url: "https://www.example.com/login?return=%2Faccount",
  dom: '<!doctype html><html><body><form><input id="email"><button type="submit">Next</button></form></body></html>',
};

const input = (
  change: (base: SignInVersion) => SignInVersion = (base) => base,
  extra: Partial<SignInVersionInput> = {},
): SignInVersionInput => ({
  siteOrigin: site,
  version: change(version),
  signedOutSnapshots: [signedOut],
  ...extra,
});

/** The version with one step's parts replaced. */
const withStep = (
  index: number,
  parts: Partial<SignInVersion["recipe"]["steps"][number]>,
): ((base: SignInVersion) => SignInVersion) => (base) => ({
  ...base,
  recipe: {
    ...base.recipe,
    steps: base.recipe.steps.map((step, at) => (at === index ? { ...step, ...parts } : step)),
  } as SignInVersion["recipe"],
});

const withMarker =
  (signedIn: SignInVersion["recipe"]["signedIn"]) =>
  (base: SignInVersion): SignInVersion => ({ ...base, recipe: { ...base.recipe, signedIn } });

describe("checkSignInVersion", () => {
  it("passes a version every account can replay", () => {
    expect(checkSignInVersion(input())).toEqual([]);
  });

  it.each([
    [
      "a method selector copying a masked phone number",
      withStep(1, {
        methods: [
          { method: "sms", selector: "text=Text ***-***-1234" },
          { method: "email", selector: "text=Email me a code" },
        ],
      }),
      [{ rule: "selector_names_contact", part: "recipe.steps[1].methods[0].selector" }],
    ],
    [
      "a field selector holding a long number",
      withStep(0, { fields: [{ selector: "input[name=member-84731922]", accepts: ["email"] }] }),
      [{ rule: "selector_names_contact", part: "recipe.steps[0].fields[0].selector" }],
    ],
    [
      "a rejection marker copying a masked address",
      withStep(0, { rejectedMarkers: [{ slot: "email", selector: "text=j•••@example.com not found" }] }),
      [{ rule: "selector_names_contact", part: "recipe.steps[0].rejectedMarkers[0].selector" }],
    ],
    [
      "a page path holding an account number",
      withStep(1, { page: "https://login.example.com/members/84731922/password" }),
      [{ rule: "page_names_contact", part: "recipe.steps[1].page" }],
    ],
    [
      "a marker holding a masked account",
      withMarker({ selector: "text=Checking ••1234" }),
      [{ rule: "indicator_holds_identity", part: "recipe.signedIn.selector" }],
    ],
  ] as const)("refuses %s", (_name, change, findings) => {
    expect(checkSignInVersion(input(change))).toEqual(findings);
  });

  it("refuses every part naming the recording account's identity, plain or percent-encoded", () => {
    const named = (base: SignInVersion): SignInVersion => ({
      ...withStep(0, { page: "https://www.example.com/login/jane%40example.com" })(base),
      entryUrl: "https://www.example.com/login?hint=jane%40example.com",
    });
    expect(
      checkSignInVersion(
        input(
          (base) => withMarker({ selector: "text=Jane Doe", openPath: "/account" })(named(base)),
          { identities: ["jane@example.com", "Jane Doe", "JD"] },
        ),
      ),
    ).toEqual([
      { rule: "page_names_contact", part: "entryUrl" },
      { rule: "page_names_contact", part: "recipe.steps[0].page" },
      { rule: "indicator_holds_identity", part: "recipe.signedIn.selector" },
    ]);
  });

  it.each([
    [
      "a step page",
      withStep(0, { page: "https://www.example.com/login?email=[private]" }),
      [{ rule: "page_names_contact", part: "recipe.steps[0].page" }],
    ],
    [
      "a submit",
      withStep(0, { submit: "text=Continue as [private]" }),
      [{ rule: "selector_names_contact", part: "recipe.steps[0].submit" }],
    ],
    [
      "a signed-in marker",
      withMarker({ selector: "text=Hi, [private]", openPath: "/account" }),
      [{ rule: "indicator_holds_identity", part: "recipe.signedIn.selector" }],
    ],
  ] as const)("refuses %s holding the [private] mask", (_name, change, findings) => {
    expect(checkSignInVersion(input(change))).toEqual(findings);
  });

  it("checks the masked pattern past the origin only, so a port is not a number", () => {
    const ported: SignInVersion = {
      ...version,
      entryUrl: "https://www.example.com:8443/login",
      recipe: {
        ...version.recipe,
        steps: [{ ...version.recipe.steps[0]!, page: "https://www.example.com:8443/login" }],
      },
    };
    expect(checkSignInVersion(input(() => ported))).toEqual([]);
  });

  it.each([
    [
      "a marker a signed-out page shows",
      withMarker({ selector: "#email" }),
      [{ rule: "marker_matches_signed_out_page", part: "recipe.signedIn" }],
    ],
    [
      "a URL path marker on the sign-in page",
      withMarker({ urlPath: "/login" }),
      [
        { rule: "marker_is_login_path", part: "recipe.signedIn.urlPath" },
        { rule: "marker_matches_signed_out_page", part: "recipe.signedIn" },
      ],
    ],
    [
      "a URL path marker on a later sign-in screen",
      withMarker({ urlPath: "/password" }),
      [{ rule: "marker_is_login_path", part: "recipe.signedIn.urlPath" }],
    ],
    [
      "an empty marker",
      withMarker({ openPath: "/account" }),
      [{ rule: "marker_missing", part: "recipe.signedIn" }],
    ],
  ] as const)("refuses %s", (_name, change, findings) => {
    expect(checkSignInVersion(input(change))).toEqual(findings);
  });

  it.each([
    ["a submit that signs out", withStep(1, { submit: "#signOutButton" }), "recipe.steps[1].submit"],
    ["a submit that logs off", withStep(1, { submit: "text=Log off" }), "recipe.steps[1].submit"],
    [
      "a method that signs out",
      withStep(1, { methods: [{ method: "sms", selector: "a.sign-out" }] }),
      "recipe.steps[1].methods[0].selector",
    ],
    ["a logout page", withStep(1, { page: "https://login.example.com/logout" }), "recipe.steps[1].page"],
  ] as const)("refuses %s", (_name, change, part) => {
    expect(checkSignInVersion(input(change))).toEqual([{ rule: "sign_out", part }]);
  });

  it("keeps a sign-out marker and a word that only contains log", () => {
    expect(
      checkSignInVersion(
        input((base) =>
          withMarker({ selector: "button:has-text('Sign out')" })(
            withStep(0, { submit: ".catalog-offers button" })(base),
          ),
        ),
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "an authorization request",
      "https://login.example.com/oauth2/authorize?client_id=web&state=Zm9vYmFyMTIzNDU2Nzg5MA",
      [{ rule: "one_time_url", part: "entryUrl" }],
    ],
    [
      "credentials",
      "https://user:secret@www.example.com/login",
      [{ rule: "url_credentials", part: "entryUrl" }],
    ],
    [
      "another site's origin",
      "https://www.example.org/login",
      [{ rule: "foreign_origin", part: "entryUrl" }],
    ],
    [
      "the site's host over http",
      "http://www.example.com/login",
      [{ rule: "insecure_origin", part: "entryUrl" }],
    ],
    [
      "another site's host over http",
      "http://www.example.org/login",
      [
        { rule: "insecure_origin", part: "entryUrl" },
        { rule: "foreign_origin", part: "entryUrl" },
      ],
    ],
  ] as const)("refuses an entry URL with %s", (_name, entryUrl, findings) => {
    expect(checkSignInVersion(input((base) => ({ ...base, entryUrl })))).toEqual(findings);
  });

  it("passes a one-time entry URL only once the host asked about it", () => {
    const authorize = (base: SignInVersion): SignInVersion => ({
      ...base,
      entryUrl:
        "https://login.example.com/oauth2/authorize?client_id=web&state=Zm9vYmFyMTIzNDU2Nzg5MA",
    });
    expect(checkSignInVersion(input(authorize, { entryUrlAsked: true }))).toEqual([]);
    expect(checkSignInVersion(input(authorize, { entryUrlAsked: false }))).toEqual([
      { rule: "one_time_url", part: "entryUrl" },
    ]);
  });

  it("reads an asked one-time entry URL's path alone for masked numbers", () => {
    const asked = (entryUrl: string) =>
      checkSignInVersion(input((base) => ({ ...base, entryUrl }), { entryUrlAsked: true }));
    // A random state of hex digits often holds four digits in a row.
    expect(asked("https://www.example.com/login?state=8f14e45fceea1670")).toEqual([]);
    expect(asked("https://www.example.com/login#state=8f14e45fceea1670")).toEqual([]);
    // A number in the path is still refused, and so is an identity value anywhere past the origin.
    const refused = [{ rule: "page_names_contact", part: "entryUrl" }];
    expect(asked("https://www.example.com/members/84731922/login?state=8f14e45fceea1670")).toEqual(
      refused,
    );
    const named = (base: SignInVersion): SignInVersion => ({
      ...base,
      entryUrl: "https://www.example.com/login?state=8f14e45fceea1670&u=jane",
    });
    expect(
      checkSignInVersion(input(named, { entryUrlAsked: true, identities: ["jane"] })),
    ).toEqual(refused);
  });

  it("refuses a step page over http under its own rule, apart from another site's origin", () => {
    expect(
      checkSignInVersion(input(withStep(1, { page: "http://login.example.com/password" }))),
    ).toEqual([{ rule: "insecure_origin", part: "recipe.steps[1].page" }]);
  });

  it("refuses a step page on another site's origin", () => {
    expect(
      checkSignInVersion(input(withStep(1, { page: "https://id.provider.example/sign-in" }))),
    ).toEqual([{ rule: "foreign_origin", part: "recipe.steps[1].page" }]);
  });

  it("passes a workspace step under the site's own workspace relation", () => {
    expect(checkSignInVersion(input(() => workspaceVersion))).toEqual([]);
  });

  it("refuses a workspace step without a workspace relation for the site", () => {
    const { workspace: _workspace, ...unrelated } = workspaceVersion.recipe as Extract<
      SignInVersion["recipe"],
      { version: 4 }
    >;
    // A recipe with no relation at all is one no host reads.
    expect(checkSignInVersion(input(() => ({ ...workspaceVersion, recipe: unrelated })))).toEqual([
      { rule: "invalid_recipe", part: "recipe" },
    ]);
    expect(
      checkSignInVersion(
        input(() => ({
          ...workspaceVersion,
          recipe: { ...unrelated, workspace: { parent: "example.org" } },
        })),
      ),
    ).toEqual([
      { rule: "workspace_parent", part: "recipe.workspace" },
      { rule: "foreign_origin", part: "recipe.steps[1].page" },
    ]);
  });

  it("checks a key-submit version's workspace relation as version 4's", () => {
    const keySubmit = (parent: string): SignInVersion => ({
      ...workspaceVersion,
      recipe: {
        version: 5,
        workspace: { parent },
        steps: [
          workspaceVersion.recipe.steps[0]!,
          {
            origin: "workspace",
            page: "/code",
            fields: [{ selector: "#code", slot: "code" }],
            submitKey: "Enter",
          },
        ],
        signedIn: version.recipe.signedIn,
      },
    });
    expect(checkSignInVersion(input(() => keySubmit("example.com")))).toEqual([]);
    expect(checkSignInVersion(input(() => keySubmit("example.org")))).toEqual([
      { rule: "workspace_parent", part: "recipe.workspace" },
      { rule: "foreign_origin", part: "recipe.steps[1].page" },
    ]);
  });

  it("refuses a recipe its schema refuses before any other check", () => {
    // Joined to a workspace origin, this page would land on another site's host.
    const hostInPath = withStep(1, { page: ".evil.test/x" })(workspaceVersion);
    const noSteps: SignInVersion = { ...version, recipe: { ...version.recipe, steps: [] } };
    for (const refused of [hostInPath, noSteps])
      expect(checkSignInVersion(input(() => refused))).toEqual([
        { rule: "invalid_recipe", part: "recipe" },
      ]);
  });

  it("refuses an account page the marker opens that signs out", () => {
    expect(
      checkSignInVersion(input(withMarker({ selector: "#account-menu", openPath: "/logout" }))),
    ).toEqual([{ rule: "sign_out", part: "recipe.signedIn.openPath" }]);
  });

  it("refuses an identity value in a host label below the site's domain", () => {
    const named: SignInVersion = {
      entryUrl: "https://jane.example.com/login",
      recipe: {
        version: 2,
        steps: [
          { ...version.recipe.steps[0]!, page: "https://jane.example.com/login" },
          {
            ...version.recipe.steps[1]!,
            popup: { opener: "primary", origin: "https://jane-sso.example.com" },
          },
        ],
        signedIn: version.recipe.signedIn,
      },
    };
    expect(checkSignInVersion(input(() => named, { identities: ["jane"] }))).toEqual([
      { rule: "page_names_contact", part: "entryUrl" },
      { rule: "page_names_contact", part: "recipe.steps[0].page" },
      { rule: "page_names_contact", part: "recipe.steps[1].popup.origin" },
    ]);
    // The site's own domain names no account, even when it shares a value's letters.
    expect(checkSignInVersion(input(() => named, { identities: ["example"] }))).toEqual([]);
  });

  it("refuses a popup on another site's origin", () => {
    const popup: SignInVersion = {
      ...version,
      recipe: {
        version: 2,
        steps: [
          {
            ...version.recipe.steps[0]!,
            popup: { opener: "primary", origin: "https://accounts.provider.example" },
          },
        ],
        signedIn: version.recipe.signedIn,
      },
    };
    expect(checkSignInVersion(input(() => popup))).toEqual([
      { rule: "foreign_origin", part: "recipe.steps[0].popup.origin" },
    ]);
  });

  it("passes a segment written as * on the site's own origin or a workspace step, and refuses one on another origin or on the page the entry URL opens", () => {
    const listed = (page: string, entryUrl = version.entryUrl): SignInVersion => ({
      entryUrl,
      recipe: {
        version: 7,
        workspace: { parent: "example.com" },
        steps: [
          version.recipe.steps[0]!,
          { ...version.recipe.steps[1]!, page, anySegments: [1] },
          {
            origin: "workspace",
            page: "/team/*/code",
            anySegments: [1],
            fields: [{ selector: "#code", slot: "code" }],
          },
        ],
        signedIn: version.recipe.signedIn,
      },
    });
    expect(checkSignInVersion(input(() => listed("https://www.example.com/team/*/password")))).toEqual([]);
    expect(checkSignInVersion(input(() => listed("https://login.example.com/team/*/password")))).toEqual([
      { rule: "wildcard_placement", part: "recipe.steps[1].anySegments" },
    ]);
    // Another site's sign-in keeps its exact page, even for a host that drops `foreign_origin`.
    expect(checkSignInVersion(input(() => listed("https://accounts.provider.example/team/*/password")))).toEqual([
      { rule: "foreign_origin", part: "recipe.steps[1].page" },
      { rule: "wildcard_placement", part: "recipe.steps[1].anySegments" },
    ]);
    // The first step's page is where a run starts: the recipe that lists it is refused as it decodes.
    const first = listed("https://www.example.com/team/*/password");
    const firstListed: SignInVersion = {
      ...first,
      recipe: {
        ...first.recipe,
        steps: first.recipe.steps.map((step, at) =>
          at === 0 ? { ...step, page: "https://www.example.com/*/login", anySegments: [0] } : step,
        ),
      } as SignInVersion["recipe"],
    };
    expect(checkSignInVersion(input(() => firstListed))).toEqual([
      { rule: "invalid_recipe", part: "recipe" },
    ]);
    expect(
      checkSignInVersion(
        input(() =>
          listed("https://www.example.com/team/*/password", "https://www.example.com/team/a/password"),
        ),
      ),
    ).toEqual([{ rule: "wildcard_placement", part: "recipe.steps[1].anySegments" }]);
  });

  /** The version whose second step's page writes the listed segments as `*`, and a third on the workspace host. */
  const wildcard = (page: string, anySegments: readonly number[], signedIn = version.recipe.signedIn) =>
    input(() => ({
      ...version,
      recipe: {
        version: 7,
        workspace: { parent: "example.com" },
        steps: [
          version.recipe.steps[0]!,
          { ...version.recipe.steps[1]!, page: `${site}${page}`, anySegments },
          {
            origin: "workspace",
            page: "/team/*/code",
            anySegments: [1],
            fields: [{ selector: "#code", slot: "code" }],
          },
        ],
        signedIn,
      },
    }));

  it("refuses a step page with no literal segment left, which would match any page with as many segments", () => {
    expect(checkSignInVersion(wildcard("/*", [0]))).toEqual([{ rule: "invalid_recipe", part: "recipe" }]);
    expect(checkSignInVersion(wildcard("/*/*", [0, 1]))).toEqual([
      { rule: "invalid_recipe", part: "recipe" },
    ]);
    expect(checkSignInVersion(wildcard("/*/password", [0]))).toEqual([]);
    expect(checkSignInVersion(wildcard("/team/*/password", [1]))).toEqual([]);
  });

  it("refuses a URL path marker on a sign-in screen whose page writes a segment as *", () => {
    const refused = [{ rule: "marker_is_login_path", part: "recipe.signedIn.urlPath" }];
    expect(checkSignInVersion(wildcard("/team/*/password", [1], { urlPath: "/team/b/password" }))).toEqual(
      refused,
    );
    expect(checkSignInVersion(wildcard("/team/*/password", [1], { urlPath: "/team/b/code/" }))).toEqual(
      refused,
    );
    expect(checkSignInVersion(wildcard("/team/*/password", [1], { urlPath: "/team/b/home" }))).toEqual([]);
  });
});

describe("checkSignInScreens", () => {
  const email = { top: site, boxes: [{ frame: site, kind: "identifier" as const }], submit: true };
  const password = {
    top: "https://login.example.com",
    boxes: [{ frame: "https://login.example.com", kind: "password" as const }],
    submit: true,
  };
  /** A library one sign-in recorded through the version's two screens, then `more` markers. */
  const library = (
    steps = version.recipe.steps,
    header: { readonly workspace?: { readonly parent: string } } = {},
    more: readonly SignInVersion["recipe"]["signedIn"][] = [],
  ): SignInStates =>
    [version.recipe.signedIn, ...more].reduce<SignInStates>(
      (current, signedIn, index) => {
        const appended = appendSignInStates(current, {
          states: index === 0 ? steps.map((step, at) => ({ fingerprint: at === 0 ? email : password, step })) : [],
          signedIn,
        });
        if ("refused" in appended) throw new Error(appended.refused);
        return appended.library;
      },
      signInStatesOf(header, []),
    );
  const screens = (states: SignInStates, entryUrl = version.entryUrl) =>
    checkSignInScreens({ siteOrigin: site, screens: { entryUrl, states }, signedOutSnapshots: [signedOut] });

  it("passes screens every account can replay", () => {
    expect(screens(library())).toEqual([]);
  });

  it("refuses a state's step or any marker the screens ship by the rules a recipe's go through", () => {
    const [first, second] = version.recipe.steps;
    const states = library(
      [
        { ...first!, fields: [{ selector: "input[name=member-84731922]", accepts: ["email"] }] },
        { ...second!, page: "https://accounts.provider.example/password", submit: "#sign-out" },
      ],
      {},
      [{ urlPath: "/login" }, { selector: "text=j•••@example.com" }],
    );
    expect(screens(states)).toEqual([
      { rule: "selector_names_contact", part: "states.states[0].step.fields[0].selector" },
      { rule: "sign_out", part: "states.states[1].step.submit" },
      { rule: "foreign_origin", part: "states.states[1].step.page" },
      { rule: "marker_is_login_path", part: "states.signedIn[1].urlPath" },
      { rule: "marker_matches_signed_out_page", part: "states.signedIn[1]" },
      { rule: "indicator_holds_identity", part: "states.signedIn[2].selector" },
    ]);
    expect(screens(library(), "https://www.example.com/login?state=8f3a9c2d7e1b4a60")).toEqual([
      { rule: "one_time_url", part: "entryUrl" },
    ]);
  });

  it("refuses a workspace step whose library relation names another domain", () => {
    const steps = workspaceVersion.recipe.steps;
    expect(screens(library(steps, { workspace: { parent: "example.com" } }))).toEqual([]);
    expect(screens(library(steps, { workspace: { parent: "provider.example" } }))).toEqual([
      { rule: "workspace_parent", part: "states.workspace" },
      { rule: "foreign_origin", part: "states.states[1].step.page" },
    ]);
  });

  it("refuses screens with no state or no marker", () => {
    expect(screens(signInStatesOf({}, []))).toEqual([{ rule: "invalid_recipe", part: "states.states" }]);
    const unmarked = { ...library(), signedIn: [] };
    expect(screens(unmarked)).toEqual([{ rule: "marker_missing", part: "states.signedIn" }]);
  });
});

// A host that opted in to sign-in on declared authentication origins drops only the
// `foreign_origin` findings of state pages and popups exactly on those origins. The entry URL's
// finding always stays: a published sign-in starts on the site and follows its own redirect.
describe("dropPermittedForeignOrigins", () => {
  const identity = "https://login.identity.example";
  type Step = SignInVersion["recipe"]["steps"][number];
  /** A library one sign-in recorded through `steps`, each state's look on its own page's origin. */
  const library = (
    steps: readonly Step[],
    header: { readonly workspace?: { readonly parent: string } } = {},
  ): SignInStates => {
    const appended = appendSignInStates(signInStatesOf(header, []), {
      states: steps.map((step, at) => {
        const top = "origin" in step && step.origin === "workspace" ? site : new URL(step.page).origin;
        return {
          fingerprint: {
            top,
            boxes: [{ frame: top, kind: at === 0 ? ("identifier" as const) : ("password" as const) }],
            submit: true,
          },
          step,
        };
      }),
      signedIn: { selector: "[data-testid=account-menu]", openPath: "/account" },
    });
    if ("refused" in appended) throw new Error(appended.refused);
    return appended.library;
  };
  const hostedSteps: readonly Step[] = [
    {
      page: `${identity}/sso/login`,
      fields: [{ selector: "#email", accepts: ["email"] }],
      submit: "#next",
    },
    {
      page: `${identity}/sso/password`,
      fields: [{ selector: "#password", slot: "password" }],
      submit: "#sign-in",
      popup: { opener: "primary", origin: identity },
    },
  ];
  /** A sign-in entered from the site's own login route, whose screens are on a hosted identity provider. */
  const hosted: SignInScreens = { entryUrl: `${site}/sso`, states: library(hostedSteps) };
  const check = (screens: SignInScreens) =>
    checkSignInScreens({ siteOrigin: site, screens, signedOutSnapshots: [] });
  const withEntry = (entryUrl: string): SignInScreens => ({ ...hosted, entryUrl });
  const withPage = (page: string): SignInScreens => ({
    ...hosted,
    states: library([{ ...hostedSteps[0]!, page }]),
  });

  it("refuses the hosted sign-in as foreign_origin without a permitted origin (the default)", () => {
    const findings = check(hosted);
    expect(findings).toEqual([
      { rule: "foreign_origin", part: "states.states[0].step.page" },
      { rule: "foreign_origin", part: "states.states[1].step.page" },
      { rule: "foreign_origin", part: "states.states[1].step.popup.origin" },
    ]);
    expect(dropPermittedForeignOrigins(findings, hosted, [])).toEqual(findings);
  });

  it("drops the state pages' and popup's foreign_origin findings on a declared origin, exactly", () => {
    expect(dropPermittedForeignOrigins(check(hosted), hosted, [identity])).toEqual([]);
  });

  it("drops a step-up state's finding on a declared origin like any other state's", () => {
    const appended = appendSignInStates(hosted.states, {
      states: [
        {
          fingerprint: {
            top: identity,
            boxes: [{ frame: identity, kind: "code" as const }],
            submit: true,
          },
          step: {
            page: `${identity}/sso/verify`,
            fields: [{ selector: "#code", slot: "code" }],
            submit: "#verify",
          },
        },
      ],
      signedIn: { selector: "[data-testid=account-menu]", openPath: "/account" },
      stepUp: true,
    });
    if ("refused" in appended) throw new Error(appended.refused);
    const stepUp: SignInScreens = { ...hosted, states: appended.library };
    expect(check(stepUp)).toContainEqual({ rule: "foreign_origin", part: "states.states[2].step.page" });
    expect(dropPermittedForeignOrigins(check(stepUp), stepUp, [identity])).toEqual([]);
  });

  it("never drops the entry URL's finding: an entry URL on the declared origin is still refused", () => {
    for (const entry of [
      `${identity}/sso/login`,
      `${identity}/sso/login?returnUrl=https%3A%2F%2Fother-rp.example%2Fcallback`,
      `${identity}/idp/SSO?TARGET=https://other-rp.example/`,
    ]) {
      const screens = withEntry(entry);
      expect(dropPermittedForeignOrigins(check(screens), screens, [identity]), entry).toContainEqual({
        rule: "foreign_origin",
        part: "entryUrl",
      });
    }
  });

  it("never drops a state page or popup whose URL carries a user name or password", () => {
    for (const page of [
      "https://bob:pw@login.identity.example/sso/login",
      "https://bob@login.identity.example/sso/login",
      "https://:pw@login.identity.example/sso/login",
    ]) {
      const screens = withPage(page);
      expect(dropPermittedForeignOrigins(check(screens), screens, [identity]), page).toContainEqual({
        rule: "foreign_origin",
        part: "states.states[0].step.page",
      });
    }
    // A popup origin with a user name: kept even when the library holds one as typed.
    const [first] = hosted.states.states;
    const popup: SignInScreens = {
      ...hosted,
      states: {
        ...hosted.states,
        states: [
          { ...first!, step: { ...first!.step, popup: { opener: "primary", origin: "https://bob@login.identity.example" } } },
        ],
      },
    };
    expect(dropPermittedForeignOrigins(check(popup), popup, [identity])).toContainEqual({
      rule: "foreign_origin",
      part: "states.states[0].step.popup.origin",
    });
  });

  it("keeps them on an undeclared origin, another port, a parent or sibling host, or http", () => {
    for (const declared of [
      "https://other.identity.example",
      `${identity}:8443`,
      "https://identity.example",
      "https://www.login.identity.example",
      "http://login.identity.example",
      `${identity}/`,
      "login.identity.example",
    ])
      expect(dropPermittedForeignOrigins(check(hosted), hosted, [declared]), declared).toEqual(check(hosted));
  });

  it("keeps a foreign_origin on an undeclared page beside a declared one", () => {
    const mixed: SignInScreens = {
      ...hosted,
      states: library([
        hostedSteps[0]!,
        { ...hostedSteps[1]!, page: "https://evil.example.net/password", popup: undefined },
      ]),
    };
    expect(dropPermittedForeignOrigins(check(mixed), mixed, [identity])).toEqual([
      { rule: "foreign_origin", part: "states.states[1].step.page" },
    ]);
  });

  it("keeps insecure_origin: an http page on the declared host is still refused", () => {
    const insecure = withPage("http://login.identity.example/sso/login");
    const kept = dropPermittedForeignOrigins(check(insecure), insecure, [identity]);
    expect(kept).toContainEqual({ rule: "insecure_origin", part: "states.states[0].step.page" });
    expect(kept).toContainEqual({ rule: "foreign_origin", part: "states.states[0].step.page" });
  });

  it("keeps every other rule on a declared origin, such as a one-time entry URL or a sign-out", () => {
    const oneTime = withEntry(`${identity}/oauth2/authorize?client_id=web&state=Zm9vYmFyMTIzNDU2Nzg5MA`);
    expect(dropPermittedForeignOrigins(check(oneTime), oneTime, [identity])).toEqual([
      { rule: "foreign_origin", part: "entryUrl" },
      { rule: "one_time_url", part: "entryUrl" },
    ]);
    const signOut = withPage(`${identity}/logout`);
    expect(dropPermittedForeignOrigins(check(signOut), signOut, [identity])).toContainEqual({
      rule: "sign_out",
      part: "states.states[0].step.page",
    });
  });

  it("never drops a workspace step's finding, which is about its workspace relation", () => {
    const elsewhere: SignInScreens = {
      entryUrl: version.entryUrl,
      states: library(workspaceVersion.recipe.steps, { workspace: { parent: "example.org" } }),
    };
    const findings = check(elsewhere);
    expect(findings).toContainEqual({ rule: "foreign_origin", part: "states.states[1].step.page" });
    expect(dropPermittedForeignOrigins(findings, elsewhere, [site, identity, "https://example.org"])).toEqual(
      findings,
    );
  });

  it("keeps the findings of screens with no state", () => {
    const empty: SignInScreens = { ...hosted, states: signInStatesOf({}, []) };
    const findings = [{ rule: "foreign_origin", part: "states.states[0].step.page" }] as const;
    expect(dropPermittedForeignOrigins(findings, empty, [identity])).toEqual(findings);
  });
});

// Defense in depth: the drop applies the request's own rule (`plainSignInOrigin`) to each permitted
// origin, so a host that skipped the request check still permits nothing a request could not name.
describe("dropPermittedForeignOrigins and non-plain permitted origins", () => {
  const screensOn = (origin: string): SignInScreens => ({
    entryUrl: `${site}/sso`,
    states: {
      states: [
        {
          format: 1,
          kind: "state",
          key: "0".repeat(32),
          source: "recorded",
          fingerprint: { top: origin, boxes: [], submit: true },
          step: { page: `${origin}/sso/login`, fields: [{ selector: "#password", slot: "password" }], submit: "#go" },
        },
      ],
      transitions: [],
      signedIn: [{ format: 1, kind: "signed_in", key: "f".repeat(32), selector: "#account" }],
    } as unknown as SignInStates,
  });
  for (const origin of ["https://*.identity.example", "https://login_id.identity.example", "https://login.identity.example:8443"])
    it(`${origin === "https://login.identity.example:8443" ? "drops" : "keeps"} a page on ${origin} it names exactly`, () => {
      const screens = screensOn(origin);
      const findings = checkSignInScreens({ siteOrigin: site, screens, signedOutSnapshots: [] });
      expect(findings).toContainEqual({ rule: "foreign_origin", part: "states.states[0].step.page" });
      expect(dropPermittedForeignOrigins(findings, screens, [origin])).toEqual(
        origin.endsWith(":8443") ? [] : findings,
      );
    });
});

// A workspace step's pop-up names an absolute origin, not one under the relation: it is dropped
// exactly as any pop-up is, while the step's page keeps its own finding.
describe("dropPermittedForeignOrigins on a workspace step's pop-up", () => {
  const identity = "https://login.identity.example";
  const withPopup = (parent: string): SignInScreens => ({
    entryUrl: version.entryUrl,
    states: {
      workspace: { parent },
      states: [
        {
          format: 1,
          kind: "state",
          key: "0".repeat(32),
          source: "recorded",
          fingerprint: { top: site, boxes: [], submit: true },
          step: {
            origin: "workspace",
            page: "/sign-in",
            fields: [{ selector: "#password", slot: "password" }],
            submit: "#go",
            popup: { opener: "primary", origin: identity },
          },
        },
      ],
      transitions: [],
      signedIn: [{ format: 1, kind: "signed_in", key: "f".repeat(32), selector: "#account" }],
    } as unknown as SignInStates,
  });
  const check = (screens: SignInScreens) =>
    checkSignInScreens({ siteOrigin: site, screens, signedOutSnapshots: [] });

  it("drops the pop-up's finding on a declared origin under a valid relation", () => {
    const screens = withPopup("example.com");
    expect(check(screens)).toEqual([{ rule: "foreign_origin", part: "states.states[0].step.popup.origin" }]);
    expect(dropPermittedForeignOrigins(check(screens), screens, [identity])).toEqual([]);
    expect(dropPermittedForeignOrigins(check(screens), screens, ["https://other.identity.example"])).toEqual(
      check(screens),
    );
  });

  it("keeps the step page's finding when the relation names another domain", () => {
    const screens = withPopup("example.org");
    expect(dropPermittedForeignOrigins(check(screens), screens, [identity])).toEqual([
      { rule: "workspace_parent", part: "states.workspace" },
      { rule: "foreign_origin", part: "states.states[0].step.page" },
    ]);
  });
});

describe("refuseEntryQuery", () => {
  const states = (): SignInStates => {
    const appended = appendSignInStates(signInStatesOf({}, []), {
      states: version.recipe.steps.map((step, at) => ({
        fingerprint: { top: new URL(step.page).origin, boxes: [{ frame: new URL(step.page).origin, kind: at === 0 ? ("identifier" as const) : ("password" as const) }], submit: true },
        step,
      })),
      signedIn: version.recipe.signedIn,
    });
    if ("refused" in appended) throw new Error(appended.refused);
    return appended.library;
  };
  const check = (entryUrl: string, refuseEntryQuery?: boolean) =>
    checkSignInScreens({ siteOrigin: site, screens: { entryUrl, states: states() }, signedOutSnapshots: [], refuseEntryQuery });
  it("refuses an entry URL with a query or fragment only when the host sets it", () => {
    for (const entry of ["https://www.example.com/login?returnUrl=%2F", "https://www.example.com/login?", "https://www.example.com/login#next"]) {
      expect(check(entry, true), entry).toEqual([{ rule: "entry_query", part: "entryUrl" }]);
      expect(check(entry), entry).toEqual([]);
    }
    expect(check("https://www.example.com/login", true)).toEqual([]);
  });
});
