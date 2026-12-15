import { expect, test, type Page } from "@playwright/test";
import { Effect, Either } from "effect";
import type { AutofillRecipe } from "../../src/destinations/autofill-recipe.js";
import { localSignInLogin, makeSignInBrowser } from "../../src/standalone/authentication.js";
import { makeInputAsker } from "../../src/inputs/callback.js";
import { makeRunSecrets } from "../../src/inputs/secrets.js";
import { signInForRun } from "../../src/runtime/sign-in-replay.js";
import { expectNotCarried, hostKeyboard, hostPage } from "./autofill-host-page.js";

// A site renamed its sign-in button: the recorded step presses the button named exactly "Sign in",
// and the page now shows "Sign in with password" in the same form. The replay presses the one
// button in the step's form whose name starts with the recorded name, and signs in. With two such
// buttons in that form, such as one for a password and one for a code, it presses neither and
// refuses the step as before, with nothing sent. A control that doesn't submit the step's form,
// such as a "Sign in with Google" button that opens another sign-in, is never pressed in its place.

const site = "https://renamed.example.test";
const host = "renamed.example.test";
const login = { username: "owner@renamed.example.test", password: "synthetic-password" };
test.describe.configure({ timeout: 120_000 });

/** A submit button named `name`. */
const submit = (name: string) => `<button type="submit">${name}</button>`;

/** The sign-in page: an email and password form with `controls`, posting to /session. */
const signInPage = (controls: readonly string[]) => `<main>
<form id="login-form" method="post" action="/session">
<label>Email<input id="email" name="email" autocomplete="username"></label>
<label>Password<input id="password" name="password" type="password" autocomplete="current-password"></label>
${controls.join("\n")}
</form>
</main>`;

/**
 * The site: the sign-in page at /login, the form's post, and the account it signs in to. Says each
 * path the page went to other than the sign-in page, such as the form's post or another sign-in.
 */
const serve = async (page: Page, body: string) => {
  const sent: string[] = [];
  await page.route(`${site}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path !== "/login" && path !== "/favicon.ico") sent.push(path);
    if (request.method() === "POST" && path === "/session")
      await route.fulfill({ contentType: "text/html", body: '<p id="account">Signed in</p>' });
    else await route.fulfill({ contentType: "text/html; charset=utf-8", body });
  });
  return sent;
};

/** The recipe a build recorded when the button was named `name`. */
const recipeFor = (name: string): AutofillRecipe => ({
  version: 2,
  steps: [
    {
      page: `${site}/login`,
      fields: [
        { selector: "#email", accepts: ["email"] },
        { selector: "#password", slot: "password" },
      ],
      submit: `role=button[name="${name}" s]`,
      submittedBy: "host",
    },
  ],
  signedIn: { selector: "#account" },
});

/** One run's sign-in by the recipe recorded with a button named `name`, answering its login ask. */
const run = async (page: Page, name = "Sign in") => {
  const browser = await hostPage(page);
  const { keyboard } = await hostKeyboard(page);
  const secrets = makeRunSecrets();
  const ask = makeInputAsker(() => Effect.succeed({ login: { ...login, saveLogin: false } }));
  const signIn = makeSignInBrowser({
    page: browser,
    keyboard,
    siteOrigin: site,
    authenticationOrigins: [],
    typing: { typed: false },
  });
  const result = await Effect.runPromise(
    Effect.either(
      signInForRun({
        recipe: recipeFor(name),
        entryUrl: `${site}/login`,
        browser: signIn,
        login: localSignInLogin({ ask, register: secrets.register, siteOrigin: site }),
        ask,
        secrets,
        site: host,
        siteOrigin: site,
        timing: { stepWaitMs: 4_000, pollMs: 250 },
      }),
    ),
  );
  expectNotCarried(browser.calls, login.password);
  return Either.isRight(result)
    ? { signedIn: true }
    : { code: Reflect.get(result.left, "code"), reason: Reflect.get(result.left, "reason") };
};

test("a sign-in presses the one button in its form whose name starts with the recorded name", async ({
  page,
}) => {
  const sent = await serve(page, signInPage([submit("Sign in with password")]));
  expect(await run(page)).toEqual({ signedIn: true });
  expect(sent).toEqual(["/session"]);
  await expect(page.locator("#account")).toBeVisible();
});

test("a sign-in recorded with a hyphenated name presses the renamed button", async ({ page }) => {
  const sent = await serve(page, signInPage([submit("Sign-in with password")]));
  expect(await run(page, "Sign-in")).toEqual({ signedIn: true });
  expect(sent).toEqual(["/session"]);
});

test("a sign-in never presses a button in its form that doesn't submit the form", async ({ page }) => {
  const sent = await serve(
    page,
    signInPage(['<button type="button" onclick="location.href = \'/oauth/start\'">Sign in with Google</button>']),
  );
  expect(await run(page)).toMatchObject({ code: "RecipeFailed" });
  expect(sent).toEqual([]);
});

test("a sign-in never presses a link in its form shown as a button", async ({ page }) => {
  const sent = await serve(page, signInPage(['<a role="button" href="/sso">Sign in with SSO</a>']));
  expect(await run(page)).toMatchObject({ code: "RecipeFailed" });
  expect(sent).toEqual([]);
});

test("a sign-in presses neither of two buttons in its form whose names start with the recorded name", async ({
  page,
}) => {
  const sent = await serve(page, signInPage([submit("Sign in with password"), submit("Sign in with a code")]));
  expect(await run(page)).toMatchObject({ code: "RecipeFailed" });
  expect(sent).toEqual([]);
});

for (const [what, name] of [
  ["a letter", "Sign instantly"],
  ["an underscore", "Sign in_password"],
  ["a combining mark", "Sign in\u0308 now"],
] as const)
  test(`a sign-in never takes a name that goes on with ${what} in the recorded name's last word`, async ({ page }) => {
    const sent = await serve(page, signInPage([submit(name)]));
    expect(await run(page)).toMatchObject({ code: "RecipeFailed" });
    expect(sent).toEqual([]);
  });
