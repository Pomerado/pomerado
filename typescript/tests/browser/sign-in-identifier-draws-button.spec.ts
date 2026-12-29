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
// something is typed, so a recording may hold the box with no submit; and one whose saved Continue
// the page changes, or takes away for a moment, once something is typed.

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
 * for a page whose form shows a submit all along, recorded so. With `contained`, it replays the box
 * recorded with `#continue` instead, and the same box beside a password box, which holds it.
 */
const run = async (page: Page, html: string, submits = false, contained = false) => {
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
    states: contained ? [
      { fingerprint: alone, step: { ...step, submit: "#continue" } },
      {
        fingerprint: { ...alone, submit: true, boxes: [...alone.boxes, { frame: site, kind: "password" as const }] },
        step: { ...step, fields: [...step.fields, { selector: "#password", slot: "password" as const }], submit: "#continue" },
      },
    ] : [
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
  return fetch("/api/session", { method: "POST", body: JSON.stringify({ email: box.value, by }) })
    .then(() => { window.sessionRequests = (window.sessionRequests ?? 0) + 1; });
};
let sent;
let filled;
box.addEventListener("input", () => {
  if (box.value === ${JSON.stringify(login.username)}) sent ??= submit("page");
});
window.filled = async () => {
  await sent;
  filled = true;
};
window.read = () => {
  if (!filled || window.continueDrawn) return;
  form.insertAdjacentHTML("beforeend", '<button id="continue">Continue</button>');
  window.continueDrawn = true;
};
form.addEventListener("submit", (event) => {
  event.preventDefault();
  submit(event.submitter?.id || "enter");
});
</script>`;
  const { sends } = await run(page, html);
  expect(await page.evaluate(() => Reflect.get(window, "continueDrawn"))).toBe(true);
  expect(sends).toEqual(["page"]);
  expect(submissions).toEqual([{ by: "page", email: login.username }]);
  expect(await page.evaluate(() => Reflect.get(window, "sessionRequests"))).toBe(1);
});

/**
 * A page whose identifier box is recorded with its Continue, a control of `type`: `typed` runs once
 * the box takes its first input, and `filled` once the fill is done. Each send goes to `sends`: a
 * press of Continue, a submit by anything else, and a post of the page's own (`post`).
 */
const savedPage = (type: "submit" | "button", { typed = "", filled = "" }: { typed?: string; filled?: string }) =>
  `<main><form id="form" method="post" action="/session">
<input id="email" name="email" type="email" aria-label="Email"><button id="continue" type="${type}">Continue</button></form></main>
<script>
window.sends = [];
const form = document.getElementById("form");
const box = document.getElementById("email");
const button = document.getElementById("continue");
const post = () => {
  window.sends.push("page");
  fetch("/api/look-up", { method: "POST", body: JSON.stringify({ email: box.value }) });
};
const send = (by) => {
  window.sends.push(by);
  document.querySelector("main").innerHTML = '<p id="account">Signed in</p>';
};
button.addEventListener("click", (event) => {
  event.preventDefault();
  send("continue");
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  send("other");
});
box.addEventListener("input", () => { ${typed} }, { once: true });
window.filled = () => { ${filled} };
</script>`;

for (const [what, type, changes] of [
  ["stays as it was", "submit", {}],
  ["turns from a plain button into a submit", "button", { typed: 'button.type = "submit";' }],
  ["turns from a submit into a plain button", "submit", { typed: 'button.type = "button";' }],
  ["gets another submit beside it", "button", { typed: 'form.insertAdjacentHTML("beforeend", "<button>Other</button>");' }],
  ["goes with its form for a moment", "submit", { filled: "form.hidden = true; setTimeout(() => { form.hidden = false; }, 500);" }],
  ["goes alone for a moment", "submit", { filled: "button.remove(); setTimeout(() => form.append(button), 500);" }],
] as const)
  test(`a saved Continue that ${what} once the identifier is typed is pressed once`, async ({ page }) => {
    const { ended, sends, events } = await run(page, savedPage(type, changes), type === "submit", true);
    expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
    expect(sends).toEqual(["continue"]);
    expect(events.filter(({ stage }) => stage === "step")).toHaveLength(2);
    expect(events.filter(({ stage }) => stage === "key_skipped")).toEqual([]);
  });

for (const [what, filled, reason] of [
  ["goes for good", "form.hidden = true;", "state_not_shown"],
  ["comes back with its box empty", 'form.hidden = true; setTimeout(() => { box.value = ""; form.hidden = false; }, 500);', "identifier_not_submitted"],
  ["comes back with a box of another kind", 'form.hidden = true; setTimeout(() => { box.type = "password"; box.value = ""; form.hidden = false; }, 500);', "unknown_state"],
] as const)
  test(`a form that ${what} once its identifier is typed gets no press and no second typing`, async ({ page }) => {
    const { ended, sends, events } = await run(page, savedPage("submit", { filled }), true, true);
    expect(ended).toMatchObject({ reason });
    expect(sends).toEqual([]);
    expect(events.filter(({ stage }) => stage === "step")).toHaveLength(1);
    expect(events.filter(({ stage }) => stage === "key_skipped")).toEqual([{ stage: "key_skipped", key: "submit", reason: "page_moved" }]);
  });

for (const [when, filled] of [
  ["as its form goes", "post(); form.hidden = true; setTimeout(() => { form.hidden = false; }, 500);"],
  ["as its form comes back", "form.hidden = true; setTimeout(() => { form.hidden = false; post(); }, 500);"],
] as const)
  test(`a page that posts the identifier itself ${when} gets no press after it`, async ({ page }) => {
    const { ended, sends, events } = await run(page, savedPage("submit", { filled }), true, true);
    expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(sends).toEqual(["page"]);
    expect(events.filter(({ stage }) => stage === "key_skipped")).toEqual([{ stage: "key_skipped", key: "submit", reason: "page_sent" }]);
  });
