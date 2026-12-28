import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { Effect } from "effect";
import {
  autofillMarkersShown,
  checkAutofillSignedIn,
  type AutofillScreens,
} from "../../src/destinations/autofill-step.js";
import { makeMarkerChecks } from "../../src/standalone/signed-in-marker.js";
import { hostPage } from "./autofill-host-page.js";

// The host's check that an autofill sign-in shows the site signed in, on local Chromium,
// which decides what shows. A password field still showing fails it only when it belongs to the
// sign-in's own screens: one of their fields, or in the form of one of them that shows. Another
// form's password field on the signed-in page does not count unless a recorded selector matches
// in it. Once the marker shows, only the page's own document and the frame the marker shows in
// count for the password field.
const site = "https://bank.example.test";
const widget = "https://vault.widget.example.net";
const marker = '<p id="identity">Signed in</p>';

/** The sign-in's screens as its recipe records them: the identifier, then the password. */
const screens = [
  { fields: [{ selector: "input[name=username]" }] },
  { fields: [{ selector: "#password" }] },
];

/**
 * A recorded challenge field: its selector and slot, and the words that named the control when the
 * host inspected it, with its name and id where given, which a control must share to count as that
 * field still asking.
 */
const recorded = (
  selector: string,
  slot: "code" | "private_answer",
  naming: {
    readonly label?: string;
    readonly ariaLabel?: string;
    readonly name?: string;
    readonly id?: string;
  },
) => ({
  fields: [
    {
      selector,
      slot,
      identity: {
        label: naming.label ?? null,
        ariaLabel: naming.ariaLabel ?? null,
        placeholder: null,
        type: null,
        autocomplete: null,
        name: naming.name ?? null,
        id: naming.id ?? null,
      },
    },
  ],
});

/**
 * Serves the signed-in page, each of `options.frames` at its path, and `frame` at any other path,
 * then runs the host's check on it, with the marker on `options.urlPath` when given.
 */
const checkPage = async (
  page: Page,
  body: string,
  frame: string | null,
  signIn: AutofillScreens,
  path = "/account",
  options: {
    readonly authenticationOrigins?: readonly string[];
    readonly challengeScreens?: AutofillScreens;
    readonly frames?: Readonly<Record<string, string>>;
    readonly urlPath?: string;
    readonly markerWaitMs?: number;
  } = {},
) => {
  await page.route(/^https:\/\//u, (route) => {
    const at = new URL(route.request().url()).pathname;
    return route.fulfill({
      contentType: "text/html",
      body: at === path ? body : (options.frames?.[at] ?? frame ?? ""),
    });
  });
  await page.goto(`${site}${path}`);
  return Effect.runPromise(
    checkAutofillSignedIn({
      indicator: { selector: "#identity", ...(options.urlPath === undefined ? {} : { urlPath: options.urlPath }) },
      page: await hostPage(page),
      siteOrigin: site,
      screens: signIn,
      ...(options.authenticationOrigins === undefined
        ? {}
        : { authenticationOrigins: options.authenticationOrigins }),
      ...(options.challengeScreens === undefined ? {} : { challengeScreens: options.challengeScreens }),
      ...(options.markerWaitMs === undefined ? {} : { markerWaitMs: options.markerWaitMs }),
    }),
  );
};

for (const [name, body, frame, failed, signIn] of [
  [
    "the identity marker inside an unfinished security-answer form",
    `<form><p id="identity">Signed in</p><label>Security answer<input name="securityAnswer" required></label><button>Continue</button></form>`,
    null,
    "challenge_form_visible",
    [...screens, recorded("input[name=securityAnswer]", "private_answer", { label: "Security answer" })],
  ],
  [
    "a header marker outside an unfinished security-answer form",
    `${marker}<form><label>Security answer<input name="securityAnswer" required></label><button>Continue</button></form>`,
    null,
    "challenge_form_visible",
    [...screens, recorded("input[name=securityAnswer]", "private_answer", { label: "Security answer" })],
  ],
  [
    "a header marker outside an unfinished verification-code form",
    `${marker}<form><label>Verification code<input name="verificationCode" required></label><button>Verify</button></form>`,
    null,
    "challenge_form_visible",
    [...screens, recorded("input[name=verificationCode]", "code", { label: "Verification code" })],
  ],
  [
    "an account search form that shares the page path",
    `${marker}<form method="get"><label>Search<input name="search"></label><button>Search</button></form>`,
    null,
    undefined,
  ],
  [
    "another form's password field, such as a change-password form",
    `${marker}<form action="/account/password" method="post"><label>Current password<input type="password" name="current"></label><label>New password<input type="password" name="new"></label><button>Change password</button></form>`,
    null,
    undefined,
  ],
  [
    "a change-password form that holds a hidden username matching the sign-in's field",
    `${marker}<form action="/account/password" method="post"><input name="username" autocomplete="username" hidden><label>New password<input type="password" name="new"></label><button>Change password</button></form>`,
    null,
    undefined,
  ],
  [
    "an inner service's own login in another site's frame",
    `${marker}<iframe src="${widget}/login"></iframe>`,
    `<form action="/session" method="post"><label>Vault user<input name="vault_user"></label><label>Vault password<input type="password" name="vault_password"></label><button>Open vault</button></form>`,
    undefined,
  ],
  [
    "the sign-in's own password field",
    `${marker}<form action="/session" method="post"><label>Password<input id="password" type="password"></label><button>Sign in</button></form>`,
    null,
    "password_field_visible",
  ],
  [
    "a password field in the same form as the sign-in's identifier field",
    `${marker}<form action="/session" method="post"><label>Username<input name="username"></label><label>Password<input id="pass" type="password"></label><button>Sign in</button></form>`,
    null,
    "password_field_visible",
  ],
  [
    "the sign-in's own password field only in a frame",
    `${marker}<iframe src="${site}/login-frame"></iframe>`,
    `<form action="/session" method="post"><label>Password<input id="password" type="password"></label><button>Sign in</button></form>`,
    undefined,
  ],
  [
    "the marker and the sign-in's own password field in the same frame",
    `<iframe src="${site}/app"></iframe>`,
    `${marker}<form action="/session" method="post"><label>Password<input id="password" type="password"></label><button>Sign in</button></form>`,
    "password_field_visible",
  ],
  [
    "a password field in the form the sign-in's identifier field joins by its form attribute",
    `${marker}<label>Username<input name="username" form="login"></label><form id="login" action="/session" method="post"><label>Password<input id="pass" type="password"></label><button>Sign in</button></form>`,
    null,
    "password_field_visible",
  ],
] as const)
  test(`the signed-in check with ${name}`, async ({ page }) => {
    expect(await checkPage(page, body, frame, signIn ?? screens)).toEqual(
      failed === undefined
        ? { signedIn: true, url: `${site}/account` }
        : { signedIn: false, failed, url: `${site}/account` },
    );
  });

test("the signed-in check with no sign-in field to go by counts any password field", async ({
  page,
}) => {
  const changePassword = `${marker}<form action="/account/password" method="post"><label>New password<input type="password" name="new"></label><button>Change password</button></form>`;
  expect(await checkPage(page, changePassword, null, [{ fields: [] }])).toEqual({
    signedIn: false,
    failed: "password_field_visible",
    url: `${site}/account`,
  });
});

// A page without the marker, or with it on another path, says too whether the sign-in's own
// password field shows there, frames included, so a sign-in form that came back reads signed out
// where a screen such as an account picker can't tell.
test("the signed-in check without the marker says whether the sign-in's own password field shows", async ({
  page,
}) => {
  const form = `<form action="/session" method="post"><label>Password<input id="password" type="password"></label><button>Sign in</button></form>`;
  expect(await checkPage(page, form, null, screens, "/session-ended")).toEqual({
    signedIn: false,
    failed: "indicator_not_visible",
    url: `${site}/session-ended`,
    passwordFieldVisible: true,
  });
  await page.unrouteAll();
  expect(await checkPage(page, `<iframe src="${site}/login-frame"></iframe>`, form, screens, "/session-ended")).toEqual({
    signedIn: false,
    failed: "indicator_not_visible",
    url: `${site}/session-ended`,
    passwordFieldVisible: true,
  });
  await page.unrouteAll();
  expect(
    await checkPage(page, `${marker}<iframe src="${site}/login-frame"></iframe>`, form, screens, "/account", { urlPath: "/dashboard" }),
  ).toEqual({
    signedIn: false,
    failed: "path_mismatch",
    url: `${site}/account`,
    passwordFieldVisible: true,
  });
  await page.unrouteAll();
  const chooser = `<h1>Select an account</h1><ul><li><button>Account one</button></li><li><button>Account two</button></li></ul>`;
  expect(await checkPage(page, chooser, null, screens, "/choose-account")).toEqual({
    signedIn: false,
    failed: "indicator_not_visible",
    url: `${site}/choose-account`,
  });
});

// Once the marker shows, only the page's own document is read for the sign-in's password field,
// so the check waits for no frame still loading, such as a bot check's or an ad's.
test("the signed-in check with the marker shown does not wait for a frame still loading", async ({ page }) => {
  let frameAnswered = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
    setTimeout(resolve, 5_000);
  });
  await page.route(`${site}/account`, (route) =>
    route.fulfill({ contentType: "text/html", body: `${marker}<iframe src="${widget}/frame"></iframe>` }),
  );
  await page.route(`${widget}/frame`, async (route) => {
    await held;
    frameAnswered = true;
    return route.fulfill({ contentType: "text/html", body: "<p>Loading</p>" });
  });
  await page.goto(`${site}/account`, { waitUntil: "domcontentloaded" });
  const checked = await Effect.runPromise(
    checkAutofillSignedIn({
      indicator: { selector: "#identity" },
      page: await hostPage(page),
      siteOrigin: site,
      screens,
    }),
  );
  release();
  expect(checked).toEqual({ signedIn: true, url: `${site}/account` });
  expect(frameAnswered).toBe(false);
});

// While a marker with a selector does not show, the sign-in's password field is read only in frames
// on the site or a configured sign-in origin. Another site's frame, such as an inner service's
// login, is not read for it, and the check waits for none still loading, such as an ad's. The
// site's own srcdoc frame, and its frame still loading, are read.
test("the signed-in check without the marker reads no frame of another site", async ({ page }) => {
  let frameAnswered = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
    setTimeout(resolve, 5_000);
  });
  const form = `<form action="/session" method="post"><label>Password<input id="password" type="password"></label><button>Sign in</button></form>`;
  await page.route(`${site}/session-ended`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<iframe src="${widget}/ad"></iframe><iframe src="${widget}/login"></iframe>`,
    }),
  );
  await page.route(`${widget}/login`, (route) => route.fulfill({ contentType: "text/html", body: form }));
  await page.route(`${widget}/ad`, async (route) => {
    await held;
    frameAnswered = true;
    return route.fulfill({ contentType: "text/html", body: "<p>Ad</p>" });
  });
  await page.goto(`${site}/session-ended`, { waitUntil: "domcontentloaded" });
  await page.frameLocator("iframe >> nth=1").locator("#password").waitFor();
  const checked = await Effect.runPromise(
    checkAutofillSignedIn({
      indicator: { selector: "#identity" },
      page: await hostPage(page),
      siteOrigin: site,
      screens,
    }),
  );
  release();
  expect(checked).toEqual({
    signedIn: false,
    failed: "indicator_not_visible",
    url: `${site}/session-ended`,
  });
  expect(frameAnswered).toBe(false);
  await page.route(`${site}/login-frame`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return route.fulfill({ contentType: "text/html", body: form });
  });
  for (const frame of [`<iframe srcdoc='${form}'></iframe>`, `<iframe src="/login-frame"></iframe>`]) {
    await page.route(`${site}/session-ended`, (route) => route.fulfill({ contentType: "text/html", body: frame }));
    await page.goto(`${site}/session-ended`, { waitUntil: "domcontentloaded" });
    expect(
      await Effect.runPromise(
        checkAutofillSignedIn({
          indicator: { selector: "#identity" },
          page: await hostPage(page),
          siteOrigin: site,
          screens,
        }),
      ),
    ).toEqual({
      signedIn: false,
      failed: "indicator_not_visible",
      url: `${site}/session-ended`,
      passwordFieldVisible: true,
    });
  }
});

// A frame the marker does not show in is not read for the password field even when the marker
// shows in another frame.
test("the signed-in check with the marker in one frame and the sign-in's own password field only in another", async ({
  page,
}) => {
  const frames = {
    "/app": marker,
    "/login-frame": `<form action="/session" method="post"><label>Password<input id="password" type="password"></label><button>Sign in</button></form>`,
  };
  expect(
    await checkPage(page, `<iframe src="/app"></iframe><iframe src="/login-frame"></iframe>`, null, screens, "/account", { frames }),
  ).toEqual({ signedIn: true, url: `${site}/account` });
});

test("an account search form containing the signed-in marker does not look like unfinished authentication", async ({ page }) => {
  const account = '<form action="/account/search"><p id="identity">Signed in</p><label>Search<input name="search"></label><button>Search</button></form>';
  expect(await checkPage(page, account, null, screens)).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

test("an unrelated support question on the account page does not block signed-in proof", async ({ page }) => {
  const account = `${marker}<form action="/support"><label>Support question<textarea name="question" required></textarea></label><button>Send</button></form>`;
  expect(await checkPage(page, account, null, screens)).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

test("an unrelated security settings form on the account page does not block signed-in proof", async ({ page }) => {
  const account = `${marker}<form action="/account/security"><label>Security answer<input name="securityAnswer" required></label><button>Update</button></form>`;
  expect(await checkPage(page, account, null, screens)).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

// A marker the page draws after the check began is read as soon as it shows, within the call's
// wait, and not at its end. Without a wait, the call reads the page as it is.
test("the signed-in check waits within its call for a marker the page draws late", async ({ page }) => {
  const late = `<script>setTimeout(() => document.body.insertAdjacentHTML("beforeend", '${marker}'), 500)</script>`;
  expect(await checkPage(page, late, null, screens)).toEqual({
    signedIn: false,
    failed: "indicator_not_visible",
    url: `${site}/account`,
  });
  const began = Date.now();
  expect(await checkPage(page, late, null, screens, "/account", { markerWaitMs: 10_000 })).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
  expect(Date.now() - began).toBeLessThan(5_000);
});

test("an account page below an auth URL prefix still accepts an unrelated security form", async ({ page }) => {
  const account = `${marker}<form action="/auth/account/security"><label>Security answer<input name="securityAnswer" required></label><button>Update</button></form>`;
  expect(await checkPage(page, account, null, screens, "/auth/account")).toEqual({
    signedIn: true,
    url: `${site}/auth/account`,
  });
});

test("an auth-named route does not classify an unrecorded account form as a challenge", async ({ page }) => {
  const challenge = `${marker}<form><label>Security answer<input name="securityAnswer" required></label><button>Continue</button></form>`;
  expect(await checkPage(page, challenge, null, screens, "/security-question")).toEqual({
    signedIn: true,
    url: `${site}/security-question`,
  });
});

test("a visible contenteditable security answer remains an unfinished challenge", async ({ page }) => {
  const account = `${marker}<form><div contenteditable="true" aria-label="Security answer"></div><button>Continue</button></form>`;
  expect(await checkPage(page, account, null, [...screens, recorded('[contenteditable="true"]', "private_answer", { ariaLabel: "Security answer" })])).toEqual({
    signedIn: false,
    failed: "challenge_form_visible",
    url: `${site}/account`,
  });
});

test("a recorded challenge field associated with its form by form attribute remains unfinished", async ({ page }) => {
  const account = `${marker}<form id="challenge"><button>Continue</button></form><label>Security answer<input id="answer" name="securityAnswer" form="challenge" required></label>`;
  expect(await checkPage(page, account, null, [...screens, recorded("#answer", "private_answer", { label: "Security answer" })])).toEqual({
    signedIn: false,
    failed: "challenge_form_visible",
    url: `${site}/account`,
  });
});

test("a recorded challenge field in a visible frame of a configured sign-in origin remains unfinished", async ({ page }) => {
  const account = `${marker}<iframe src="${widget}/security-question"></iframe>`;
  const challenge = '<form><label>Security answer<input id="challenge-answer" name="securityAnswer" required></label><button>Continue</button></form>';
  expect(await checkPage(page, account, challenge, [...screens, recorded("#challenge-answer", "private_answer", { label: "Security answer" })], "/account", { authenticationOrigins: [widget] })).toEqual({
    signedIn: false,
    failed: "challenge_form_visible",
    url: `${site}/account`,
  });
});

// Even the recorded control itself counts as the challenge still asking only while it takes
// typing, on the site or a configured sign-in origin, in a frame that shows with every frame above.
const codeScreen = [...screens, recorded('input[name="code"]', "code", { label: "Verification code" })];
test("a recorded code field in an unconfigured off-site frame does not block signed-in proof", async ({ page }) => {
  const account = `${marker}<iframe src="${widget}/verify"></iframe>`;
  const codeForm = '<form><label>Verification code<input name="code"></label><button>Verify</button></form>';
  expect(await checkPage(page, account, codeForm, codeScreen)).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

test("a read-only or disabled recorded code field does not block signed-in proof", async ({ page }) => {
  const account = `${marker}<label>Verification code<input name="code" readonly></label><label>Verification code<input name="code" disabled></label>`;
  expect(await checkPage(page, account, null, codeScreen)).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

test("a recorded challenge field in a frame inside a hidden frame does not block signed-in proof", async ({ page }) => {
  const account = `${marker}<iframe style="visibility:hidden" src="/outer"></iframe>`;
  const frames = {
    "/outer": '<iframe src="/inner"></iframe>',
    "/inner": '<form><label>Verification code<input name="code"></label><button>Verify</button></form>',
  };
  expect(await checkPage(page, account, null, codeScreen, "/account", { frames })).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

test("a challenge field in a hidden provider iframe does not block signed-in proof", async ({ page }) => {
  const account = `${marker}<iframe style="display:none" src="${widget}/security-question"></iframe>`;
  const challenge = '<form><label>Security answer<input id="challenge-answer" name="securityAnswer" required></label><button>Continue</button></form>';
  expect(await checkPage(page, account, challenge, [...screens, recorded("#challenge-answer", "private_answer", { label: "Security answer" })])).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

// A host that records no identity, as a recipe's screens record none, gets the check without the
// challenge part: a recorded code field still on the page does not count, and the sign-in's own
// password field still does.
test("a recorded code field with no inspected identity leaves the check as without one", async ({ page }) => {
  const code = { fields: [{ selector: "input[name=verificationCode]", slot: "code" as const }] };
  const form = '<form><label>Verification code<input name="verificationCode" required></label><button>Verify</button></form>';
  expect(await checkPage(page, `${marker}${form}`, null, [...screens, code])).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
  expect(
    await checkPage(page, `${marker}${form}<label>Password<input id="password" type="password"></label>`, null, [...screens, code]),
  ).toEqual({ signedIn: false, failed: "password_field_visible", url: `${site}/account` });
});

// `challengeScreens` names the current sign-in's screens, whose recorded challenges count. Left
// out, it is `screens`, so every recorded screen's challenges count.
test("the signed-in check counts the recorded challenges of `challengeScreens`, and of `screens` without it", async ({ page }) => {
  const account = `${marker}<form><label>Verification code<input name="code"></label><button>Verify</button></form>`;
  expect(await checkPage(page, account, null, codeScreen)).toEqual({
    signedIn: false,
    failed: "challenge_form_visible",
    url: `${site}/account`,
  });
  expect(await checkPage(page, account, null, codeScreen, "/account", { challengeScreens: screens })).toEqual({
    signedIn: true,
    url: `${site}/account`,
  });
});

// A redeem box can share a code field's generic label. The name and id inspection recorded tell
// them apart, and the code form itself, with the same name and id, still asks.
for (const [name, control, failed] of [
  ["another name and id", '<input name="redeem" id="redeem">', undefined],
  ["the same name and another id", '<input name="code" id="redeem">', undefined],
  ["the same name and id", '<input name="code" id="otp">', "challenge_form_visible"],
] as const)
  test(`the signed-in check with a control labelled as the recorded code field, with ${name}`, async ({ page }) => {
    const code = recorded('role=textbox[name="Code"]', "code", { label: "Code", name: "code", id: "otp" });
    expect(
      await checkPage(page, `${marker}<form><label>Code${control}</label><button>Apply</button></form>`, null, [...screens, code]),
    ).toEqual(
      failed === undefined
        ? { signedIn: true, url: `${site}/account` }
        : { signedIn: false, failed, url: `${site}/account` },
    );
  });

// A recorded control that detaches while the host reads it, or that the host cannot read in time,
// shows nothing: the check does not fail on what it cannot tell, and the marker still decides.
for (const [name, script] of [
  [
    "detaches as the host reads it",
    "new MutationObserver(() => document.querySelector('input[name=code]')?.remove()).observe(document.body, { attributes: true, subtree: true });",
  ],
  [
    "keeps the page busy past the host's limit as the host reads it",
    "new MutationObserver(() => { const end = Date.now() + 4000; while (Date.now() < end); }).observe(document.body, { attributes: true, subtree: true });",
  ],
] as const)
  test(`the signed-in check with a recorded code field that ${name}`, async ({ page }) => {
    const code = recorded("input[name=code]", "code", { label: "Code" });
    const body = `${marker}<form><label>Code<input name="code"></label><button>Verify</button></form><script>${script}</script>`;
    expect(await checkPage(page, body, null, [...screens, code])).toEqual({
      signedIn: true,
      url: `${site}/account`,
    });
  });

// A sign-in pop-up the page opened that stays open: while it shows its sign-in screen the sign-in
// is under way, and once it shows the site signed in, as where the pop-up becomes the site, the
// check reads the marker there too.
test("the signed-in check with the sign-in pop-up still open", async ({ page }) => {
  const login = "https://login.bank.example.test";
  const bodies: Readonly<Record<string, string>> = {
    "/account": "<h1>Account</h1>",
    "/password": `<form action="/dashboard"><label>Password<input id="password" type="password"></label><button>Sign in</button></form>`,
    "/dashboard": marker,
  };
  await page.context().route(/^https:\/\//u, (route) =>
    route.fulfill({ contentType: "text/html", body: bodies[new URL(route.request().url()).pathname] ?? "" }),
  );
  await page.goto(`${site}/account`);
  const opened = page.waitForEvent("popup");
  await page.evaluate((url) => window.open(url), `${login}/password`);
  const popup = await opened;
  await popup.waitForLoadState();
  const check = async () =>
    Effect.runPromise(
      checkAutofillSignedIn({
        indicator: { selector: "#identity" },
        page: await hostPage(page),
        siteOrigin: site,
        screens: screens.map((screen) => ({ ...screen, popup: { opener: "primary" as const, origin: login } })),
      }),
    );
  expect(await check()).toEqual({ signedIn: false, failed: "sign_in_popup_open", url: `${site}/account` });
  await popup.locator("button").click();
  await popup.waitForURL(/\/dashboard/u);
  expect(await check()).toEqual({ signedIn: true, url: `${site}/account` });
});

// A page whose policy requires Trusted Types for script text, which Chromium applies to the copy
// the signed-out read makes too, and which tells the page of each string set as script text.
for (const header of ["Content-Security-Policy", "Content-Security-Policy-Report-Only"])
  test(`a signed-out page under ${header} requiring Trusted Types is kept without a violation`, async ({ page }) => {
    await page.route(`${site}/`, (route) =>
      route.fulfill({
        contentType: "text/html",
        headers: { [header]: "require-trusted-types-for 'script'" },
        body: `<script>window.violations = 0; addEventListener("securitypolicyviolation", () => violations++);</script><p>Welcome</p>`,
      }),
    );
    await page.goto(`${site}/`);
    const checks = makeMarkerChecks({
      page: await hostPage(page),
      siteOrigin: site,
      check: () => Effect.die("No marker check here"),
      typing: { typed: false },
      loginSent: () => false,
      writeSessionStarted: () => false,
      observe: Effect.void,
    });
    await Effect.runPromise(checks.afterSignedOutReset);
    expect(checks.signedOutPages().map(({ dom }) => dom)).toEqual([
      "<!doctype html><html><head><script></script></head><body><p>Welcome</p></body></html>",
    ]);
    expect(await page.evaluate(() => Reflect.get(window, "violations"))).toBe(0);
  });

// A replay's look for every marker of a login's sign-ins at once: one host call reads which show,
// each as the check reads its marker, and a frame-crossing selector, which the check refuses, never.
test("one host call reads which of several markers show", async ({ page }) => {
  await page.route(/^https:\/\//u, (route) =>
    route.fulfill({ contentType: "text/html", body: `${marker}<p id="later" hidden>Account</p>` }),
  );
  await page.goto(`${site}/account`);
  const host = await hostPage(page);
  const read = await Effect.runPromise(
    autofillMarkersShown({
      indicators: [
        { selector: "#identity" },
        { selector: "#later" },
        { selector: "#missing" },
        { urlPath: "/account" },
        { selector: "#identity", urlPath: "/settings" },
        { selector: "iframe >> #identity" },
      ],
      page: host,
      siteOrigin: site,
      screens,
    }),
  );
  expect(read).toEqual({ url: `${site}/account`, shown: [true, false, false, true, false, false] });
  expect(host.calls).toHaveLength(1);
});
