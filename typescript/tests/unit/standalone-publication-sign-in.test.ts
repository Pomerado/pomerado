// Failure modes covered: a local build's publication ships its recipe beside or instead of its
// screens; a sign-in whose screen the recorder could not read, or that recorded no screens,
// publishes; screens that fail the sign-in version check publish; a one-time login URL the host
// already asked about is refused again as screens; with the opt-in to sign in on declared origins, a
// login URL with a query or fragment that could name another relying party publishes.
import { Effect, Either } from "effect";
import { expect, it } from "vitest";
import { appendSignInStates, signInStatesOf, type SignInStates } from "../../src/destinations/sign-in-states.js";
import type { SignInRecipe } from "../../src/destinations/sign-in-recipe.js";
import { shippedSignIn } from "../../src/standalone/mint-publication.js";

const site = "https://www.example.com";
const step = {
  page: "https://www.example.com/login",
  fields: [{ selector: "#email", accepts: ["email" as const] }, { selector: "#password", slot: "password" as const }],
  submit: "button[type=submit]",
};
const recipe: SignInRecipe = { version: 1, steps: [step], signedIn: { selector: "#account-menu" } };
const screens = (submit = step.submit): SignInStates => {
  const appended = appendSignInStates(signInStatesOf({}, []), {
    states: [
      {
        fingerprint: {
          top: site,
          boxes: [
            { frame: site, kind: "identifier" },
            { frame: site, kind: "password" },
          ],
          submit: true,
        },
        step: { ...step, submit },
      },
    ],
    signedIn: recipe.signedIn,
  });
  if ("refused" in appended) throw new Error(appended.refused);
  return appended.library;
};
const entryUrl = "https://www.example.com/login";
const ship = (signIn: Parameters<typeof shippedSignIn>[0], asked: ReadonlySet<string> = new Set()) =>
  Effect.runPromise(Effect.either(shippedSignIn(signIn, site, asked)));

it("ships a sign-in's screens and its entry URL, never its recipe", async () => {
  const states = screens();
  expect(await ship({ recipe, states, entryUrl })).toEqual(Either.right({ entryUrl, states }));
});

it("refuses a sign-in with no screens, as one whose screen could not be read, and never ships its recipe", async () => {
  const refusal = Either.left(
    expect.objectContaining({
      code: "PublicationUnavailable",
      reason: "sign_in_version_refused",
      publicationFeedback: { signInFindings: [{ rule: "invalid_recipe", part: "states.states" }] },
    }),
  );
  expect(await ship({ recipe, entryUrl, unreadable: true })).toEqual(refusal);
  expect(await ship({ recipe, entryUrl })).toEqual(refusal);
});

it("refuses screens the sign-in version check refuses, every time, naming each part", async () => {
  const signIn = { recipe, states: screens("#sign-out"), entryUrl };
  for (const attempt of [1, 2])
    expect(await ship(signIn), `attempt ${attempt}`).toEqual(
      Either.left(
        expect.objectContaining({
          reason: "sign_in_version_refused",
          publicationFeedback: { signInFindings: [{ rule: "sign_out", part: "states.states[0].step.submit" }] },
        }),
      ),
    );
});

it("passes a one-time login URL the host already asked about, and refuses it unasked", async () => {
  const oneTime = "https://www.example.com/login?state=af0ifjsldkj81d2c9b7e";
  const signIn = { recipe, states: screens(), entryUrl: oneTime };
  expect(await ship(signIn)).toMatchObject(
    Either.left({ publicationFeedback: { signInFindings: [{ rule: "one_time_url", part: "entryUrl" }] } }),
  );
  expect(Either.isRight(await ship(signIn, new Set([oneTime])))).toBe(true);
});

// With the opt-in (`permittedOrigins` given), a login URL with a query or fragment is refused, so a
// plain return parameter on the site's own login route can't send a ticket to another relying party.
// Without it, the upstream rules apply unchanged.
const identity = "https://login.identity.example";
const hosted = (): SignInStates => {
  const appended = appendSignInStates(signInStatesOf({}, []), {
    states: [
      {
        fingerprint: { top: identity, boxes: [{ frame: identity, kind: "password" }], submit: true },
        step: { page: `${identity}/sso/login`, fields: [{ selector: "#password", slot: "password" }], submit: "#go" },
      },
    ],
    signedIn: recipe.signedIn,
  });
  if ("refused" in appended) throw new Error(appended.refused);
  return appended.library;
};
const shipWith = (entry: string, permitted: readonly string[] | undefined, asked: ReadonlySet<string> = new Set()) =>
  Effect.runPromise(Effect.either(shippedSignIn({ recipe, states: hosted(), entryUrl: entry }, site, asked, permitted)));
const findingsOf = (result: Either.Either<unknown, unknown>) =>
  Either.isLeft(result)
    ? (result.left as { publicationFeedback?: { signInFindings?: unknown } }).publicationFeedback?.signInFindings
    : [];

it("with the opt-in, refuses a login URL with a query or fragment", async () => {
  for (const entry of [
    "https://www.example.com/sso?returnUrl=https%3A%2F%2Fother-rp.example%2Fcallback",
    "https://www.example.com/sso?TARGET=https://other-rp.example/",
    "https://www.example.com/sso?",
    "https://www.example.com/sso#/login?next=https://other-rp.example/",
  ])
    expect(findingsOf(await shipWith(entry, [identity])), entry).toEqual([{ rule: "entry_query", part: "entryUrl" }]);
  // Even a one-time login URL the host already asked about, and with no origin declared.
  const oneTime = "https://www.example.com/sso?state=af0ifjsldkj81d2c9b7e";
  expect(findingsOf(await shipWith(oneTime, [identity], new Set([oneTime])))).toEqual([
    { rule: "entry_query", part: "entryUrl" },
  ]);
  expect(findingsOf(await shipWith("https://www.example.com/sso?next=/account", []))).toContainEqual({
    rule: "entry_query",
    part: "entryUrl",
  });
});

it("with the opt-in, publishes a login URL without a query on the site", async () => {
  const shipped = await shipWith("https://www.example.com/sso", [identity]);
  expect(Either.isRight(shipped)).toBe(true);
  expect(Either.isRight(await shipWith("https://www.example.com/", [identity]))).toBe(true);
});

it("without the opt-in, a login URL's query is judged as upstream does", async () => {
  // A plain query is no finding; the screens off the site are refused as foreign_origin.
  expect(findingsOf(await shipWith("https://www.example.com/sso?returnUrl=%2Faccount", undefined))).toEqual([
    { rule: "foreign_origin", part: "states.states[0].step.page" },
  ]);
  // A one-time one is refused unasked and passes asked, as before.
  const oneTime = "https://www.example.com/login?state=af0ifjsldkj81d2c9b7e";
  expect(findingsOf(await ship({ recipe, states: screens(), entryUrl: oneTime }))).toEqual([
    { rule: "one_time_url", part: "entryUrl" },
  ]);
  expect(Either.isRight(await ship({ recipe, states: screens(), entryUrl: oneTime }, new Set([oneTime])))).toBe(true);
  expect(Either.isRight(await ship({ recipe, states: screens(), entryUrl: "https://www.example.com/login?lang=en" }))).toBe(
    true,
  );
});
