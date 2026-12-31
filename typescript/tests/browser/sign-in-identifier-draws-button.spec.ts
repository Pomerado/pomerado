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
 * recorded with `#continue` instead, and the same box beside a password box, which holds it, with the
 * replay's own quiet time. The host tells whether the page sent the identifier itself, unless `host`
 * has no such reading, one that fails, or one it doesn't vouch for (`checksCodeSent`).
 */
const run = async (
  page: Page,
  html: string,
  submits = false,
  contained = false,
  host: "tells" | "none" | "fails" | "unflagged" = "tells",
) => {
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
    host === "fails"
      ? Effect.fail(new Error("unread"))
      : Effect.succeed(requests.some(({ at, body }) => at >= typed.since && body.includes(JSON.stringify(typed.code))));
  const failed = (code: string) => () => new TestFailure({ code });
  const hooks: AutofillHooks<TestFailure> = {
    inspect: signIn.inspect,
    fill: (input) =>
      Effect.tap(signIn.fill({ ...input, values: typedValues(input.step, input.values) }), () =>
        Effect.promise(() => page.evaluate(() => Reflect.get(window, "filled")?.())),
      ),
    ...(host === "none" ? {} : { checksCodeSent: host !== "unflagged", codeSent }),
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
          contained ? Effect.void : Effect.promise(() => page.evaluate(() => Reflect.get(window, "read")?.())),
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
        quiet: contained ? { quietMs: 1_000, capMs: 5_000, enterMs: 1_500 } : { quietMs: 300, capMs: 2_000, enterMs: 1_500 },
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
 * A page whose identifier box is recorded with its Continue, a control of `type`: `loads` runs as the
 * page loads, `typed` once the box takes its first input, and `filled` once the fill is done. Each
 * send goes to `sends`: a press of Continue, which signs in only with every box filled, or else
 * `incomplete`, a submit by anything else, and a post of the page's own (`post`).
 */
const savedPage = (
  type: "submit" | "button",
  { loads = "", typed = "", filled = "" }: { loads?: string; typed?: string; filled?: string },
) =>
  `<main><form id="form" method="post" action="/session">
<input id="email" name="email" type="email" aria-label="Email"><button id="continue" type="${type}">Continue</button></form></main>
<script>
window.sends = [];
const main = document.querySelector("main");
const form = document.getElementById("form");
const box = document.getElementById("email");
const button = document.getElementById("continue");
const password = '<input id="password" type="password" aria-label="Password">';
const later = (change, ms = 500) => setTimeout(change, ms);
const blink = (change = () => {}) => { form.hidden = true; later(() => { change(); form.hidden = false; }); };
const redraw = () => { form.innerHTML = '<input id="email" type="email" aria-label="Email">' + password + '<button id="continue">Continue</button>'; };
const post = () => {
  window.sends.push("page");
  fetch("/api/look-up", { method: "POST", body: JSON.stringify({ email: box.value }) });
};
const send = (by) => {
  window.sends.push(by);
  main.innerHTML = '<p id="account">Signed in</p>';
};
document.addEventListener("click", (event) => {
  if (event.target.id !== "continue") return;
  event.preventDefault();
  if ([...form.querySelectorAll("input")].every((input) => input.value !== "")) send("continue");
  else window.sends.push("incomplete");
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  send("other");
});
box.addEventListener("input", () => { ${typed} }, { once: true });
let ran = false;
window.filled = () => {
  if (ran) return;
  ran = true;
  ${filled}
};
${loads}
</script>`;

for (const [what, type, changes] of [
  ["stays as it was", "submit", {}],
  ["turns from a plain button into a submit", "button", { typed: 'button.type = "submit";' }],
  ["turns from a submit into a plain button", "submit", { typed: 'button.type = "button";' }],
  ["gets another submit beside it", "button", { typed: 'form.insertAdjacentHTML("beforeend", "<button>Other</button>");' }],
  ["goes with its form for a moment", "submit", { filled: "blink();" }],
  ["goes alone for a moment", "submit", { filled: "button.remove(); later(() => form.append(button));" }],
] as const)
  test(`a saved Continue that ${what} once the identifier is typed is pressed once`, async ({ page }) => {
    const { ended, sends, events } = await run(page, savedPage(type, changes), type === "submit", true);
    expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
    expect(sends).toEqual(["continue"]);
    expect(events.filter(({ stage }) => stage === "step")).toHaveLength(2);
    expect(events.filter(({ stage }) => stage === "key_skipped")).toEqual([]);
  });

const pageMoved = [{ stage: "key_skipped", key: "submit", reason: "page_moved" }];
const other = "someone-else@site.example.test";
// A frame's sends count as the page's, and its `/forgot` comes filled.
const framed = `if (parent !== window) window.sends = parent.sends; if (location.pathname === "/forgot") box.value = "${other}";`;
for (const [what, changes] of [
  ["whose form goes for good", { filled: "form.hidden = true;" }],
  ["whose form comes back empty", { filled: 'blink(() => { box.value = ""; });' }],
  ["whose form comes back with a password box in place of its own", { filled: 'blink(() => { box.type = "password"; box.value = ""; });' }],
  ["whose form comes back with a filled phone box in place of its own", { filled: 'blink(() => { box.type = "tel"; box.name = "phone"; box.ariaLabel = "Phone"; box.value = "5550100"; });' }],
  ["whose form comes back with a blank password box too", { filled: 'blink(() => box.insertAdjacentHTML("afterend", password.replace("password", "secret")));' }],
  ["whose form comes back with a filled password box too", { filled: `blink(() => { box.insertAdjacentHTML("afterend", password.replace("password", "secret")); document.getElementById("secret").value = "kept-by-the-browser"; });` }],
  ["whose form comes back under a dialog", { filled: `blink(() => document.body.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff"><p>Your session expired</p><button>OK</button></div>'));` }],
  ["that goes on to another with the same controls, filled", {
    loads: `if (location.pathname === "/forgot") box.value = "${other}";`,
    filled: 'form.hidden = true; later(() => { location.href = "/forgot"; });',
  }],
  ["that loads again at the same address, filled", {
    loads: `if (sessionStorage.getItem("left") !== null) box.value = "${other}";`,
    filled: 'form.hidden = true; later(() => { sessionStorage.setItem("left", "yes"); location.reload(); });',
  }],
  ["whose form's frame goes on to another page with the same controls, filled", {
    loads: `${framed} if (location.pathname === "/sign-in") main.innerHTML = '<iframe src="/form"></iframe>';`,
    filled: `const frame = document.querySelector("iframe");
  frame.hidden = true;
  later(() => { frame.onload = () => { frame.hidden = false; }; frame.src = "/forgot"; });`,
  }],
  ["whose form gives way to a frame with the same controls, filled", {
    loads: framed,
    filled: `form.remove(); later(() => { main.innerHTML = '<iframe src="/forgot"></iframe>'; });`,
  }],
] as const)
  test(`a page ${what} once its identifier is typed gets no press and no second typing`, async ({ page }) => {
    const { ended, sends, events } = await run(page, savedPage("submit", changes), true, true);
    expect(ended.outcome).toBe("unclear");
    expect(sends).toEqual([]);
    expect(events.filter(({ stage }) => stage === "step")).toHaveLength(1);
    expect(events.filter(({ stage }) => stage === "key_skipped")).toEqual(pageMoved);
  });

for (const [when, filled] of [
  ["as its form goes", "post(); blink();"],
  ["as its form comes back", "blink(() => later(post, 0));"],
] as const)
  test(`a page that posts the identifier itself ${when} gets no press after it`, async ({ page }) => {
    const { ended, sends, events } = await run(page, savedPage("submit", { filled }), true, true);
    expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(sends).toEqual(["page"]);
    expect(events.filter(({ stage }) => stage === "key_skipped")).toEqual([{ stage: "key_skipped", key: "submit", reason: "page_sent" }]);
  });

for (const host of ["none", "fails", "unflagged"] as const)
  test(`a page that posts the identifier itself as its button goes gets no second send on a host that can't tell (${host})`, async ({ page }) => {
    const filled = "post(); button.remove(); later(() => form.append(button));";
    const { ended, sends, events } = await run(page, savedPage("submit", { filled }), true, true, host);
    expect(ended.outcome).toBe("unclear");
    expect(sends).toEqual(["page"]);
    expect(events.filter(({ stage }) => stage === "key_skipped")).toEqual(pageMoved);
  });

for (const [what, type, changes] of [
  ["its button went", "submit", { filled: "button.remove(); later(redraw);" }],
  ["its button became a submit", "button", { typed: 'button.type = "submit";', filled: "later(redraw);" }],
] as const)
  test(`a form redrawn empty with its password box after ${what} is typed whole before its press`, async ({ page }) => {
    const { ended, sends } = await run(page, savedPage(type, changes), type === "submit", true);
    expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
    expect(sends).toEqual(["continue"]);
  });
