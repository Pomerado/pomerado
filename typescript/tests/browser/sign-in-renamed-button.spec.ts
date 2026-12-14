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
// refuses the step as before, with nothing sent.

const site = "https://renamed.example.test";
const host = "renamed.example.test";
const login = { username: "owner@renamed.example.test", password: "synthetic-password" };
test.describe.configure({ timeout: 120_000 });

/** The sign-in page: an email and password form whose buttons are `buttons`, posting to /session. */
const signInPage = (buttons: readonly string[]) => `<main>
<form id="login-form" method="post" action="/session">
<label>Email<input id="email" name="email" autocomplete="username"></label>
<label>Password<input id="password" name="password" type="password" autocomplete="current-password"></label>
${buttons.map((name) => `<button type="submit">${name}</button>`).join("\n")}
</form>
</main>`;

/** The site: the sign-in page at /login, the form's post, and the account it signs in to. */
const serve = async (page: Page, body: string) => {
  const sessions: string[] = [];
  await page.route(`${site}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path === "/session") {
      sessions.push(path);
      await route.fulfill({ contentType: "text/html", body: '<p id="account">Signed in</p>' });
    } else await route.fulfill({ contentType: "text/html", body });
  });
  return sessions;
};

/** The recipe a build recorded when the button was named "Sign in". */
const recipe: AutofillRecipe = {
  version: 2,
  steps: [
    {
      page: `${site}/login`,
      fields: [
        { selector: "#email", accepts: ["email"] },
        { selector: "#password", slot: "password" },
      ],
      submit: 'role=button[name="Sign in" s]',
      submittedBy: "host",
    },
  ],
  signedIn: { selector: "#account" },
};

/** One run's sign-in by the recipe, answering its login ask. */
const run = async (page: Page) => {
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
        recipe,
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
  const sessions = await serve(page, signInPage(["Sign in with password"]));
  expect(await run(page)).toEqual({ signedIn: true });
  expect(sessions).toEqual(["/session"]);
  await expect(page.locator("#account")).toBeVisible();
});

test("a sign-in presses neither of two buttons in its form whose names start with the recorded name", async ({
  page,
}) => {
  const sessions = await serve(page, signInPage(["Sign in with password", "Sign in with a code"]));
  expect(await run(page)).toMatchObject({ code: "RecipeFailed" });
  expect(sessions).toEqual([]);
});

test("a sign-in never takes a name that only begins the recorded name's word", async ({ page }) => {
  const sessions = await serve(page, signInPage(["Sign instantly"]));
  expect(await run(page)).toMatchObject({ code: "RecipeFailed" });
  expect(sessions).toEqual([]);
});
