import { expect, test, type Page } from "@playwright/test";
import { Data, Effect, Either } from "effect";
import { observeSignInState } from "../../src/destinations/sign-in-state-scan.js";
import { appendSignInStates, signInStatesOf } from "../../src/destinations/sign-in-states.js";
import { makeInputAsker } from "../../src/inputs/callback.js";
import type { AutofillHooks } from "../../src/runtime/autofill-state.js";
import { typedValues } from "../../src/runtime/autofill-values.js";
import { replaySignInStates } from "../../src/runtime/sign-in-states-replay.js";
import { makeSignInBrowser } from "../../src/standalone/authentication.js";
import { hostKeyboard, hostPage } from "./autofill-host-page.js";

// A sign-in page that shows an identifier box alone and draws its Continue button only once
// something is typed, so a recording may hold the box with no submit.

const site = "https://site.example.test";
const login = { username: "owner@site.example.test", password: "synthetic-password" };
test.describe.configure({ timeout: 60_000 });

/**
 * The page: its Continue, by `id`, drawn `lateMs` after the box takes its first input, `more` in its
 * form and `button` the control drawn. It posts the email itself `pingMs` after its last input, if
 * given. With `blinks`, it hides its form that many ms, or until a read saw it so, once the fill is done, and only then draws its
 * Continue; with `posts` too, it posts the email itself as it hides the form.
 */
const signInPage = (
  id: string,
  lateMs: number,
  { more = "", button = `<button id="${id}">Continue</button>`, pingMs, blinks, posts = false }: { more?: string; button?: string; pingMs?: number; blinks?: number | "one read"; posts?: boolean } = {},
) => `<main><form id="form" method="post" action="/session">
<input id="email" name="email" type="email" aria-label="Email">${more}</form></main>
<script>
window.sends = [];
const form = document.getElementById("form");
let drawn = false;
let ping;
document.getElementById("email").addEventListener("input", () => {
  ${pingMs === undefined ? "" : `clearTimeout(ping);
  ping = setTimeout(() => fetch("/api/look-up", { method: "POST", body: JSON.stringify({ email: document.getElementById("email").value }) }), ${pingMs});`}
  if (drawn) return;
  drawn = true;
  ${blinks === undefined ? "draw();" : ""}
});
const draw = () => setTimeout(() => form.insertAdjacentHTML("beforeend", '${button}'), ${lateMs});
window.filled = () => {
  if (${blinks === undefined}) return;
  if (${posts}) fetch("/api/look-up", { method: "POST", body: JSON.stringify({ email: document.getElementById("email").value }) });
  form.hidden = true;
  ${typeof blinks === "number" ? `setTimeout(back, ${blinks});` : ""}
};
const back = () => { form.hidden = false; draw(); };
window.read = () => { if (${blinks === "one read"} && form.hidden) back(); };
form.addEventListener("submit", (event) => {
  event.preventDefault();
  window.sends.push(document.activeElement.id);
  document.querySelector("main").innerHTML = '<p id="account">Signed in</p>';
});
</script>`;

class TestFailure extends Data.TaggedError("TestFailure")<{ readonly code: string }> {}

/**
 * Replays the box recorded with no submit and, after it, the same box with `#continue`; `submits`
 * for a page whose form shows a submit all along, recorded so.
 */
const run = async (page: Page, html: string, submits = false) => {
  await page.route(`${site}/**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  const browser = await hostPage(page);
  const { keyboard } = await hostKeyboard(page);
  const signIn = makeSignInBrowser({ page: browser, keyboard, siteOrigin: site, authenticationOrigins: [], typing: { typed: false } });
  const alone = {
    top: site,
    boxes: [{ frame: site, kind: "identifier" as const, takes: "email" as const }],
    submit: submits,
  };
  const step = { page: `${site}/sign-in`, fields: [{ selector: "#email", accepts: ["email" as const] }] };
  const recorded = appendSignInStates(signInStatesOf({}, []), {
    states: [
      { fingerprint: alone, step },
      ...(submits ? [] : [{ fingerprint: { ...alone, submit: true }, step: { ...step, submit: "#continue" } }]),
    ],
    signedIn: { selector: "#account" },
  });
  if ("refused" in recorded) throw new Error(recorded.refused);
  const requests: { readonly at: number; readonly body: string }[] = [];
  page.on("request", (request) => requests.push({ at: Date.now(), body: request.postData() ?? "" }));
  const codeSent = (typed: { readonly since: number; readonly code: string }) =>
    Effect.succeed(requests.some(({ at, body }) => at >= typed.since && body.includes(JSON.stringify(typed.code))));
  const failed = (code: string) => () => new TestFailure({ code });
  const hooks: AutofillHooks<TestFailure> = {
    inspect: signIn.inspect,
    fill: (input) =>
      Effect.tap(signIn.fill({ ...input, values: typedValues(input.step, input.values) }), () =>
        Effect.promise(() => page.evaluate(() => Reflect.get(window, "filled")?.())),
      ),
    checksCodeSent: true,
    codeSent,
    ...(signIn.resubmit === undefined ? {} : { resubmit: signIn.resubmit }),
    check: (indicator, screens, challengeScreens) => signIn.confirm(indicator, screens, challengeScreens ?? screens),
    confirm: (indicator, _identifiers, screens, challengeScreens) =>
      signIn.confirm(indicator, screens, challengeScreens ?? screens),
    open: (url) => signIn.open(url).pipe(Effect.mapError(failed("open"))),
    markerVisible: (selector, screenPage, popup) =>
      signIn.markerVisible(selector, screenPage, popup).pipe(Effect.mapError(failed("marker"))),
  };
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await Effect.runPromise(
    Effect.either(
      replaySignInStates({
        library: recorded.library,
        observe: Effect.tap(observeSignInState({ page: browser, siteOrigin: site, authenticationOrigins: [] }), () =>
          Effect.promise(() => page.evaluate(() => Reflect.get(window, "read")?.())),
        ),
        hooks,
        entryUrl: `${site}/sign-in`,
        credentials: login,
        ask: makeInputAsker(() => Effect.succeed({})),
        broker: { register: () => Effect.void, registeredSecretMatches: () => Effect.succeed([]) },
        site: "site.example.test",
        correlation: undefined,
        emit: (event) => Effect.sync(() => void events.push(event)),
        failures: { unanswered: failed("unanswered"), unavailable: failed("unavailable") },
        timing: { stepWaitMs: 6_000, pollMs: 100 },
        quiet: { quietMs: 300, capMs: 2_000, enterMs: 1_500 },
        sent: { current: false },
      }),
    ),
  );
  if (Either.isLeft(ended)) throw ended.left;
  return { ended: ended.right, events, sends: await page.evaluate(() => Reflect.get(window, "sends")) };
};

test("a Continue drawn a moment after the identifier is typed is pressed, not Enter", async ({ page }) => {
  const { ended, sends, events } = await run(page, signInPage("continue", 700));
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(sends).toEqual(["continue"]);
  expect(events).toContainEqual(expect.objectContaining({ stage: "state", reason: "fuller_state" }));
});

test("Enter sends an identifier whose new Continue the recording doesn't know", async ({ page }) => {
  const { ended, sends, events } = await run(page, signInPage("renamed", 0));
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(sends).toEqual(["email"]);
  expect(events).toContainEqual({ stage: "retried", reason: "enter_after_typing" });
});

const hidden = '<input type="password" name="password" style="display:none" value="kept-by-the-browser">';
for (const [shown, button] of [
  ["a submit", undefined],
  ["a button that is no submit", '<button type="button">Continue</button>'],
  ["an element with a button's role", '<div role="button">Continue</div>'],
  ["no button", ""],
] as const)
  test(`Enter doesn't send an identifier beside a hidden password the browser filled, in a form that shows ${shown}`, async ({
    page,
  }) => {
    const { ended, sends, events } = await run(
      page,
      signInPage("renamed", 0, { more: hidden, ...(button === undefined ? {} : { button }) }),
    );
    expect(ended).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
    expect(sends).toEqual([]);
    expect(events).toContainEqual({ stage: "key_skipped", key: "Enter", reason: "other_field_filled" });
  });

test("Enter doesn't send again an identifier the page posted by itself with nothing to show for it", async ({ page }) => {
  const { ended, sends, events } = await run(page, signInPage("renamed", 0, { pingMs: 900 }));
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(sends).toEqual([]);
  expect(events).toContainEqual({ stage: "key_skipped", key: "Enter", reason: "page_sent" });
});

test("Enter doesn't go in a form that shows another submit before its Continue", async ({ page }) => {
  const { ended, sends, events } = await run(page, signInPage("renamed", 0, { more: "<button>Forgot password?</button>" }), true);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(sends).toEqual([]);
  expect(events).toContainEqual({ stage: "key_skipped", key: "Enter", reason: "several_submits" });
});

test("a form that blinks out right after its identifier is typed still gets its saved Continue pressed", async ({ page }) => {
  const { ended, sends, events } = await run(page, signInPage("continue", 300, { blinks: 500 }));
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(sends).toEqual(["continue"]);
  expect(events).toContainEqual(expect.objectContaining({ stage: "state", reason: "fuller_state" }));
});

test("a form that blinks out for one read as its page posts the identifier gets no saved Continue pressed", async ({ page }) => {
  const { ended, sends } = await run(page, signInPage("continue", 0, { blinks: "one read", posts: true }));
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(sends).toEqual([]);
});

for (const [what, more] of [
  ["a hidden captcha answer", '<textarea name="captcha-response" style="display:none">synthetic-answer</textarea>'],
  ["a hidden box of another form with the page's default", '<input type="text" name="lang" form="language" value="en" style="display:none">'],
] as const)
  test(`Enter still sends an identifier beside ${what}, in a form that shows no button`, async ({ page }) => {
    const { ended, sends } = await run(page, signInPage("renamed", 0, { more, button: "" }));
    expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
    expect(sends).toEqual(["email"]);
  });

test("a real identifier submission before the saved Continue appears does not submit twice", async ({ page }) => {
  const submissions: { readonly by: string; readonly email: string }[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname !== "/api/session") return;
    submissions.push(request.postDataJSON() as { by: string; email: string });
  });
  const html = `<main><form method="post" action="/api/session">
<input id="email" name="email" type="email" aria-label="Email"></form></main>
<script>
window.sends = [];
const form = document.querySelector("form");
const box = document.getElementById("email");
const submit = (by) => {
  window.sends.push(by);
  fetch("/api/session", { method: "POST", body: JSON.stringify({ email: box.value, by }) })
    .then(() => setTimeout(() => {
      document.querySelector("main").innerHTML = '<p id="account">Signed in</p>';
    }, 2500));
};
let queued;
box.addEventListener("input", () => {
  clearTimeout(queued);
  queued = setTimeout(() => {
    if (window.sends.length > 0 || box.value !== ${JSON.stringify(login.username)}) return;
    submit("page");
    setTimeout(() => {
      form.insertAdjacentHTML("beforeend", '<button id="continue">Continue</button>');
      window.continueDrawn = true;
    }, 500);
  }, 100);
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  submit(event.submitter?.id || "enter");
});
</script>`;
  const { sends } = await run(page, html);
  await expect(page.locator("#account")).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "continueDrawn"))).toBe(true);
  expect(sends).toEqual(["page"]);
  expect(submissions).toEqual([{ by: "page", email: login.username }]);
});
