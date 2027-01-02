import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { Effect } from "effect";
import { inspectAutofillStep, type AutofillStep } from "../../src/destinations/autofill-step.js";
import { fillAutofillStep, resubmitAutofillStep } from "../../src/destinations/autofill-fill.js";
import { maySend } from "../../src/destinations/autofill-refusal.js";
import { stepDiagnostic } from "../../src/runtime/autofill-replay-steps.js";
import { hostKeyboard, hostPage } from "./autofill-host-page.js";

// A fixed footer that sits over a sign-in form's Log In button catches the host's click, and has
// no control of its own to dismiss. Chromium must lay out the footer over the button at the
// default viewport and decide where the click lands.
const site = "https://member.example.test";
const username = "synthetic-owner";
const password = "synthetic-footer-password";
const signInStep: AutofillStep = {
  fields: [
    { selector: "#username", slot: "username" },
    { selector: "#password", slot: "password" },
  ],
  submit: "#log-in",
};

/**
 * Serves, at /login, a sign-in form at the foot of a page that does not scroll, under a fixed
 * footer that notes any click on it, and keeps each form the site received.
 */
const serve = async (page: Page, script = "") => {
  const received: Record<string, string>[] = [];
  await page.route("https://*.example.test/**", async (route) => {
    if (route.request().method() === "POST") {
      received.push(Object.fromEntries(new URLSearchParams(route.request().postData() ?? "")));
      await route.fulfill({ contentType: "text/html", body: '<p id="account">Signed in</p>' });
    } else
      await route.fulfill({
        contentType: "text/html",
        body: `<body style="margin:0;height:100vh;overflow:hidden">
<form action="/session" method="post" style="position:absolute;bottom:20px;left:20px">
<label>Username<input id="username" name="username"></label>
<label>Password<input id="password" name="password" type="password"></label>
<button id="log-in">Log In</button></form>
<footer id="footer" style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#eee">Help and terms</footer>
<script>document.getElementById("footer").addEventListener("click", () => sessionStorage.setItem("footer", "clicked"));
${script}</script></body>`,
      });
  });
  await page.goto(`${site}/login`);
  return received;
};

const inspect = async (page: Page) => {
  const hosted = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step: signInStep, page: hosted, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error(`Inspection refused: ${inspection.reason}`);
  return { hosted, inspection };
};

const fill = async (page: Page, options: { readonly clickBehindConsent?: boolean } = {}) => {
  const { hosted, inspection } = await inspect(page);
  const { keyboard } = await hostKeyboard(page);
  return Effect.runPromise(
    fillAutofillStep({
      step: signInStep,
      values: [username, password],
      inspection,
      page: hosted,
      keyboard,
      settleMs: 1_000,
      ...options,
    }),
  );
};

/** The host's click again of the blocked screen, sent again unchanged, typing nothing. */
const clickAgain = async (page: Page, options: { readonly clickBehindConsent?: boolean } = {}) => {
  const { hosted, inspection } = await inspect(page);
  return Effect.runPromise(
    resubmitAutofillStep({ step: signInStep, inspection, page: hosted, settleMs: 1_000, ...options }),
  );
};

const filled = [
  { slot: "username", status: "filled" },
  { slot: "password", status: "filled" },
];

test("a fixed footer over Log In catches the host's click: the fill reports it blocked by the footer, and the screen sent again presses that same Log In from the keyboard and signs in, clicking nothing on the footer; a Log In that focus never lands on stays blocked", async ({
  page,
}) => {
  // Four clicks the footer catches, each through Playwright's full 5 s click timeout.
  test.setTimeout(60_000);
  const received = await serve(page);
  expect(await fill(page)).toMatchObject({
    outcome: "filled",
    fields: filled,
    submit: "blocked",
    blockedBy: { tag: "footer", role: null },
  });
  expect(received).toEqual([]);
  expect(await clickAgain(page)).toMatchObject({
    outcome: "filled",
    fields: filled,
    submit: "clicked",
    via: "keyboard",
  });
  expect(received).toEqual([{ username, password }]);
  expect(await page.evaluate(() => sessionStorage.getItem("footer"))).toBeNull();

  // The same page, whose Log In gives the focus up as soon as it takes it.
  const unfocused = await page.context().newPage();
  const sent = await serve(
    unfocused,
    'document.getElementById("log-in").addEventListener("focus", (event) => event.target.blur());',
  );
  expect(await fill(unfocused)).toMatchObject({ outcome: "filled", submit: "blocked" });
  expect(await clickAgain(unfocused)).toMatchObject({
    outcome: "filled",
    submit: "blocked",
    blockedBy: { tag: "footer", role: null },
  });
  expect(sent).toEqual([]);
  expect(await unfocused.evaluate(() => sessionStorage.getItem("footer"))).toBeNull();
});

const cover = (inner: string, z: number) =>
  `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(inner.replace("STYLE", `style="position:fixed;inset:0;z-index:${z};background:#fff"`))});`;
// The page here has no footer over Log In. Every click a cover catches is noted, whoever's it is.
const noted = `addEventListener("click", (event) => {
  if (event.target.id !== "log-in") sessionStorage.setItem("covers", "clicked");
}, true);`;
const banner = cover('<div id="onetrust-banner-sdk" role="dialog" STYLE>We use cookies <button id="onetrust-accept-btn-handler">Accept all</button></div>', 10);
/** Sends the form by the page's own script and leaves it on the page, so a second click would send it again. */
const inPlace = `document.querySelector("form").addEventListener("submit", (event) => {
  event.preventDefault();
  void fetch("/session", { method: "POST", body: new URLSearchParams(new FormData(event.target)) });
});`;

/** Posts the form by the page's own script. */
const post = 'const post = () => void fetch("/session", { method: "POST", body: new URLSearchParams(new FormData(document.querySelector("form"))) });';
/** A banner that keeps focus on its own Accept while it shows. */
const trapped = (when: string) => `${banner}
const accept = document.querySelector("#onetrust-banner-sdk button");
const keep = () => accept.focus();
${when}`;

for (const { name, script } of [
  { name: "", script: banner },
  { name: "whose form stays on the page", script: banner + inPlace },
  {
    name: "on a page whose Enter clicks Log In too",
    script: `${banner}${inPlace}document.addEventListener("keydown", (event) => {
  if (event.key === "Enter") document.getElementById("log-in").click();
});`,
  },
  {
    name: "on a page that posts on Enter and on a click",
    script: `${banner}${post}document.addEventListener("keypress", (event) => { if (event.key === "Enter") post(); });
document.getElementById("log-in").addEventListener("click", (event) => { event.preventDefault(); post(); });`,
  },
  {
    name: "whose Log In posts on a key and on a click",
    script: `${banner}${post}for (const type of ["keydown", "click"]) document.getElementById("log-in").addEventListener(type, (event) => {
  if (type === "click") event.preventDefault();
  post();
});`,
  },
  {
    name: "whose banner takes focus back at once",
    script: trapped('document.addEventListener("focusin", (event) => { if (event.target.id === "log-in") queueMicrotask(keep); });'),
  },
  {
    name: "whose banner takes focus back a moment later",
    script: trapped('document.addEventListener("focusin", (event) => { if (event.target.id === "log-in") setTimeout(keep, 0); });'),
  },
  {
    name: "whose banner takes focus back on a key",
    script: trapped('window.addEventListener("keydown", (event) => { if (event.target.id === "log-in") keep(); }, true);'),
  },
  {
    name: "whose form cancels Enter",
    script: `${banner}document.querySelector("form").addEventListener("keydown", (event) => { if (event.key === "Enter") event.preventDefault(); });`,
  },
  {
    name: "whose Log In is a div that hears only a click",
    script: `${banner}${post}document.getElementById("log-in").outerHTML = '<div id="log-in" role="button" tabindex="0">Log In</div>';
document.getElementById("log-in").addEventListener("click", post);`,
  },
  {
    name: "whose banner holds its own dialog",
    script: cover(
      '<div id="onetrust-banner-sdk" STYLE><div role="alertdialog" aria-modal="true">We use cookies <button id="onetrust-accept-btn-handler">Accept all</button></div></div>',
      10,
    ),
  },
])
  test(`a consent platform's banner over Log In ${name}: a fill told so clicks Log In itself, sends once and clicks nothing on the banner`, async ({
    page,
  }) => {
    const received = await serve(page, `document.getElementById("footer").remove();${noted}${script}`);
    expect(await fill(page, { clickBehindConsent: true })).toMatchObject({
      outcome: "filled",
      fields: filled,
      submit: "clicked",
      via: "behind_consent",
    });
    await page.waitForTimeout(1_000);
    expect(received).toEqual([{ username, password }]);
    expect(await page.evaluate(() => sessionStorage.getItem("covers"))).toBeNull();
  });

// The page's own code may send the form on a click it stops, so the host never takes it as unsent.
for (const { name, act, sent } of [
  { name: "does nothing more", act: "", sent: 0 },
  { name: "posts the form", act: "post();", sent: 1 },
  { name: "submits the form", act: 'document.querySelector("form").requestSubmit();', sent: 1 },
  {
    name: "clicks Log In a moment later",
    act: 'setTimeout(() => { stopping = false; document.getElementById("log-in").click(); }, 50);',
    sent: 1,
  },
])
  test(`a page that stops the click before Log In and ${name}: a fill told to click behind a banner says it may have sent, never that it clicked`, async ({
    page,
  }) => {
    const received = await serve(
      page,
      `document.getElementById("footer").remove();${banner}${post}let stopping = true;
window.addEventListener("click", (event) => {
  if (!stopping) return;
  event.preventDefault();
  event.stopPropagation();
  ${act}
}, true);`,
    );
    const report = await fill(page, { clickBehindConsent: true });
    expect(report).toMatchObject({ outcome: "filled", submit: "failed", clicked: true });
    expect(maySend(report)).toBe(true);
    expect(stepDiagnostic(signInStep, report)).toMatchObject({ submit: "failed", clicked: true });
    await expect.poll(() => received.length).toBe(sent);
  });

test("a submit nothing covers is clicked by the mouse, by a fill told to click behind a banner too", async ({ page }) => {
  const received = await serve(
    page,
    'document.getElementById("footer").remove();document.getElementById("log-in").addEventListener("click", (event) => { if (!event.isTrusted) event.preventDefault(); });',
  );
  const report = await fill(page, { clickBehindConsent: true });
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
  expect(report).not.toHaveProperty("via");
  expect(received).toEqual([{ username, password }]);
});

/** A place at the top of the page, over the banner and away from Log In. */
const corner = 'style="position:fixed;top:0;left:0;width:200px;height:60px;z-index:20;background:#fff"';
const aside = (inner: string) =>
  `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(inner.replace("AT", corner))});`;

/** Components that lay out what they are given through a slot, and have no box of their own. */
const components = `for (const [name, inner] of [
  ["outer-terms", "<inner-terms><slot></slot></inner-terms>"],
  ["inner-terms", '<div role="dialog" style="display:contents"><slot></slot></div>'],
  ["plain-frame", "<slot></slot>"],
])
  customElements.define(name, class extends HTMLElement {
    connectedCallback() {
      this.style.display = "contents";
      if (this.shadowRoot === null) this.attachShadow({ mode: "open" }).innerHTML = inner;
    }
  });`;

// What a person has to answer is never sent past, with a cookie banner over it or beside it too.
for (const { name, script } of [
  {
    name: "new terms",
    script: cover('<div role="dialog" aria-modal="true" STYLE>Our terms changed <button>I agree</button></div>', 10),
  },
  {
    name: "a confirmation in a reused banner container with no consent controls",
    script: cover('<div id="onetrust-banner-sdk" role="alertdialog" STYLE>Confirm your selection <button>Confirm</button></div>', 10),
  },
  {
    name: "an age question under a cookie banner",
    script: cover('<div role="dialog" STYLE>Are you over 18? <button>Yes</button></div>', 5) + banner,
  },
  {
    name: "a human check in a plain box under a cookie banner",
    script: cover('<div STYLE><iframe title="Verify you are human"></iframe></div>', 5) + banner,
  },
  {
    name: "a cookie banner, beside a question away from it,",
    script: `${banner}${aside('<div role="dialog" AT>Are you over 18? <button>Yes</button></div>')}`,
  },
  {
    name: "a cookie banner, beside a question in a shadow root,",
    script: `${banner}const host = document.createElement("div");
document.body.append(host);
host.attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(`<div role="dialog" aria-modal="true" ${corner}>Our terms changed <button>I agree</button></div>`)};`,
  },
  {
    name: "a cookie banner, beside a question whose wrapper has no box,",
    script: `${banner}${aside('<div aria-modal="true" style="display:contents"><div AT>Our terms changed <button>I agree</button></div></div>')}`,
  },
  {
    name: "a cookie banner, beside a question passed on through two components' slots,",
    script: `${banner}${components}
document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(`<outer-terms><div ${corner}>Our terms changed <button>I agree</button></div></outer-terms>`)});`,
  },
  {
    name: "a cookie banner, beside a question given to a component inside a dialog,",
    script: `${banner}${components}
document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(`<div role="dialog" style="display:contents"><plain-frame><div ${corner}>Our terms changed <button>I agree</button></div></plain-frame></div>`)});`,
  },
  {
    name: "a cookie banner that holds a question of the site's",
    script: `${banner}document.getElementById("onetrust-banner-sdk").insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true">Are you over 18? <button>Yes</button></div>');`,
  },
  {
    name: "a notice that only speaks of cookies",
    script: cover('<div class="cookie-notice" STYLE>We use cookies and changed our terms <button>Accept</button></div>', 10),
  },
])
  test(`${name} over Log In: a fill told to click behind a cookie banner sends nothing`, async ({ page }) => {
    const received = await serve(page, `document.getElementById("footer").remove();${script}`);
    expect(await fill(page, { clickBehindConsent: true })).toMatchObject({ outcome: "filled", submit: "blocked" });
    expect(received).toEqual([]);
  });

test("an empty overlay beside a modal dialog in one portal catches the host's click: the fill reports a dialog with the dialog's own controls, its icon-only close among them", async ({
  page,
}) => {
  const received = await serve(
    page,
    `document.body.insertAdjacentHTML("beforeend", '<span><div data-state="open" style="position:fixed;inset:0;z-index:10"></div>'
+ '<div data-state="open" role="dialog" aria-modal="true" tabindex="-1" style="position:fixed;top:20px;left:20px;z-index:11;background:#fff">'
+ '<button type="button"><img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E" width="16" height="16"></button>'
+ '<div>Join to see more</div><button type="button">Create Account</button><div>Already have an account? <span>Sign in</span></div></div></span>');`,
  );
  expect(await fill(page)).toMatchObject({
    outcome: "filled",
    fields: filled,
    submit: "blocked",
    blockedBy: {
      tag: "span",
      role: "dialog",
      controls: [
        { role: "button", name: "", iconOnly: true },
        { role: "button", name: "Create Account" },
      ],
    },
  });
  expect(received).toEqual([]);
});

test("an email field's own suggestion list, opened by typing, covers Continue: the fill closes it with Escape in the field and clicks Continue once; a banner over Continue that Escape leaves open stays blocked", async ({
  page,
}) => {
  // The first fill and the banner's each wait out Playwright's 5 s click timeout once.
  test.setTimeout(30_000);
  const email = "synthetic.member@example.test";
  const step: AutofillStep = { fields: [{ selector: "#email", slot: "email" }], submit: "#continue" };
  // An unlabelled list, drawn right under the field on input and closed by Escape, over Continue.
  const open = async (target: Page, script = "") => {
    const received: string[] = [];
    await target.route(`${site}/**`, async (route) => {
      if (route.request().method() === "POST") {
        received.push(route.request().postData() ?? "");
        await route.fulfill({ contentType: "text/html", body: '<p id="password-screen">Password</p>' });
      } else
        await route.fulfill({
          contentType: "text/html",
          body: `<form action="/identify" method="post"><div style="position:relative">
<label>Email<input id="email" name="email" autocomplete="off"></label>
<div id="list" hidden style="position:absolute;top:100%;left:0;width:320px;height:120px;background:#fff"><div>${email}</div></div></div>
<button id="continue">Continue</button></form>
<script>const field = document.getElementById("email");
const list = document.getElementById("list");
field.addEventListener("input", () => { list.hidden = false; });
field.addEventListener("keydown", (event) => { if (event.key === "Escape") list.hidden = true; });
${script}</script>`,
        });
    });
    await target.goto(`${site}/login`);
    return received;
  };
  const run = async (target: Page) => {
    const hosted = await hostPage(target);
    const inspection = await Effect.runPromise(
      inspectAutofillStep({ step, page: hosted, siteOrigin: site, authenticationOrigins: [] }),
    );
    if ("outcome" in inspection) throw new Error(`Inspection refused: ${inspection.reason}`);
    const { keyboard } = await hostKeyboard(target);
    return Effect.runPromise(
      fillAutofillStep({ step, values: [email], inspection, page: hosted, keyboard, settleMs: 1_000 }),
    );
  };
  const received = await open(page);
  expect(await run(page)).toMatchObject({
    outcome: "filled",
    fields: [{ slot: "email", status: "filled" }],
    submit: "clicked",
  });
  await expect(page.locator("#password-screen")).toBeVisible();
  expect(received).toEqual([new URLSearchParams({ email }).toString()]);
  // A banner over Continue, which Escape leaves open while the field stops saying it is expanded,
  // is no closed list: the fill stays blocked.
  const bannered = await page.context().newPage();
  const unsent = await open(
    bannered,
    `document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;top:32px;left:0;right:0;height:60px;z-index:1;background:#eee"><button type="button">Accept</button></div>');
field.addEventListener("input", () => field.setAttribute("aria-expanded", "true"));
field.addEventListener("keydown", (event) => { if (event.key === "Escape") field.setAttribute("aria-expanded", "false"); });`,
  );
  expect(await run(bannered)).toMatchObject({ outcome: "filled", submit: "blocked", blockedBy: { tag: "div" } });
  expect(unsent).toEqual([]);
});

test("new terms over Log In: a host told to click behind a cookie banner sends nothing on a click again either", async ({
  page,
}) => {
  const received = await serve(
    page,
    `document.getElementById("footer").remove();${cover('<div role="dialog" aria-modal="true" STYLE>Our terms changed <button>I agree</button></div>', 10)}`,
  );
  const blocked = { outcome: "filled", submit: "blocked" };
  expect(await fill(page, { clickBehindConsent: true })).toMatchObject(blocked);
  expect(await clickAgain(page, { clickBehindConsent: true })).toMatchObject(blocked);
  expect(received).toEqual([]);
});
