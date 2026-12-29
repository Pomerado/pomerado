import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { Effect } from "effect";
import { inspectAutofillStep, type AutofillStep } from "../../src/destinations/autofill-step.js";
import { fillAutofillStep } from "../../src/destinations/autofill-fill.js";
import { hostKeyboard, hostPage } from "./autofill-host-page.js";

// Chromium must lay the page out: whether an alert is seen depends on its box and its styles.
const site = "https://member.example.test";
const step: AutofillStep = {
  fields: [{ selector: "#password", slot: "password" }],
  submit: "#continue",
};

// The same notice shows before and after the submit; it is no answer to it.
const banner = '<div aria-live="polite">We use cookies on this site</div>';
const form = (field: string) =>
  `<form action="/session" method="post"><label>Password${field}</label><button id="continue">Sign in</button></form>`;

// Beside the site's answer, text no person sees, and a success notice, none of them an error: a
// screen reader's live region, a toast at opacity 0, an error moved off the page and a success
// alert. The field names its error, which wraps an alert of its own.
const answered = [
  banner,
  '<div role="alert">The password is incorrect</div>',
  '<div aria-live="assertive" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">Form submitted</div>',
  '<div role="alert" style="opacity:0">Saved</div>',
  '<div class="error" style="position:absolute;left:-9999px;width:200px">Moved off the page</div>',
  '<div class="alert alert-success">Code sent</div>',
  '<div id="password-message">Error: <span role="alert">Try again</span></div>',
  form(
    '<input id="password" name="password" type="password" aria-invalid="true" aria-errormessage="password-message">',
  ),
].join("");

/**
 * The sign-in page, whose own script counts each time something reads its alerts, in the tab's
 * session storage, which outlives the submit's page load; `slow` makes each read take 3 s, as a
 * frame that answers late does.
 */
const signInPage = (slow: boolean) =>
  `<script>
const query = Document.prototype.querySelectorAll;
Document.prototype.querySelectorAll = function (selector) {
  if (String(selector).includes('role~="alert"')) {
    sessionStorage.setItem("alertReads", String(Number(sessionStorage.getItem("alertReads") ?? 0) + 1));
    ${slow ? "const end = Date.now() + 3000; while (Date.now() < end);" : ""}
  }
  return query.call(this, selector);
};
</script>${banner}${form('<input id="password" name="password" type="password">')}`;

/**
 * Signs in on a page served so, with the fill's own options, and returns the report and how many
 * times the sign-in page's alerts were read before the submit left it.
 */
const signIn = async (
  page: Page,
  options: { readonly countNewAlerts?: boolean; readonly slow?: boolean; readonly settleMs?: number },
) => {
  const posted: string[] = [];
  await page.route(`${site}/**`, async (route) => {
    if (route.request().method() === "POST") posted.push(route.request().url());
    await route.fulfill({
      contentType: "text/html",
      body: route.request().method() === "POST" ? answered : signInPage(options.slow === true),
    });
  });
  await page.goto(`${site}/login`);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({
      step,
      page: await hostPage(page),
      siteOrigin: site,
      authenticationOrigins: [],
    }),
  );
  if ("outcome" in inspection) throw new Error(`Inspection refused: ${inspection.reason}`);
  const report = await Effect.runPromise(
    fillAutofillStep({
      step,
      values: ["synthetic-alert-password"],
      inspection,
      page: await hostPage(page),
      keyboard: (await hostKeyboard(page)).keyboard,
      settleMs: options.settleMs ?? 500,
      ...(options.countNewAlerts === true ? { countNewAlerts: true } : {}),
    }),
  );
  if (report.outcome !== "filled") throw new Error(`Fill did not complete: ${report.outcome}`);
  const reads = await page.evaluate(() => Number(sessionStorage.getItem("alertReads") ?? 0));
  return { report, reads, posted };
};

test("a submit's answer is the alert text a person sees that was not there before the click", async ({
  page,
}) => {
  const { report } = await signIn(page, { countNewAlerts: true });
  expect(report.controls?.alerts).toEqual([
    "We use cookies on this site",
    "The password is incorrect",
    "Error: Try again",
  ]);
  // The notice shown before the click is no answer to it.
  expect(report.controls?.newAlerts).toBe(2);
});

for (const scenario of [
  "visible copy",
  "boxless visible copy",
  "hidden only",
  "hidden boxless copy",
  "already shown",
  "visible alert already shown",
] as const)
  test(`a screen-reader alert with ${scenario} after an identifier submit`, async ({ page }) => {
    const message = "Sign-in is temporarily unavailable. Please wait before trying again.";
    const rawMessage = scenario === "visible alert already shown" ? message.replace(" temporarily", "\n temporarily") : message;
    const alert = `<div role="alert" ${scenario === "visible alert already shown" ? "hidden" : ""} style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)">${rawMessage}</div>`;
    let copy = `<p>Sign-in is temporarily <span>unavailable.</span>
      Please wait before trying again.</p>`;
    const marked = `<div role="alert">${message}</div>`;
    if (scenario === "hidden only") copy = "";
    if (scenario === "boxless visible copy") copy = `<main style="display:contents">${copy}</main>`;
    if (scenario === "hidden boxless copy") copy = `<main style="display:contents;visibility:hidden">${message}</main>`;
    if (scenario === "visible alert already shown") copy = marked;
    const answer = alert + copy;
    const login = `<form action="/session" method="post"><label>Username<input id="username" name="username"></label><button id="continue">Continue</button></form>`;
    const submitted: string[] = [];
    await page.route(`${site}/**`, async (route) => {
      const posted = route.request().method() === "POST";
      if (posted) submitted.push(route.request().url());
      await route.fulfill({
        contentType: "text/html",
        body: `${login}${posted || scenario === "already shown" ? answer : scenario === "visible alert already shown" ? marked : ""}`,
      });
    });
    await page.goto(`${site}/login`);
    const username: AutofillStep = {
      fields: [{ selector: "#username", slot: "username" }],
      submit: "#continue",
    };
    const inspection = await Effect.runPromise(
      inspectAutofillStep({
        step: username,
        page: await hostPage(page),
        siteOrigin: site,
        authenticationOrigins: [],
      }),
    );
    if ("outcome" in inspection) throw new Error(`Inspection refused: ${inspection.reason}`);
    const report = await Effect.runPromise(
      fillAutofillStep({
        step: username,
        values: ["synthetic-member"],
        inspection,
        page: await hostPage(page),
        keyboard: (await hostKeyboard(page)).keyboard,
        settleMs: 500,
        countNewAlerts: true,
      }),
    );
    expect(submitted).toHaveLength(1);
    expect(report.outcome).toBe("filled");
    if (report.outcome !== "filled") return;
    expect(report.controls?.alerts).toEqual(scenario === "hidden only" || scenario === "hidden boxless copy" ? [] : [rawMessage]);
    expect(report.controls?.newAlerts).toBe(scenario === "visible copy" || scenario === "boxless visible copy" ? 1 : 0);
  });

// Only a host that reads the count pays for the read before the click: a run's replay, and any
// host that did not ask, clicks without it, and its report counts nothing.
test("a fill that does not ask for the count never reads the alerts before its click", async ({
  page,
}) => {
  const { report, reads } = await signIn(page, {});
  expect(reads).toBe(0);
  expect(report.controls?.alerts).toContain("The password is incorrect");
  expect(report.controls?.newAlerts).toBeUndefined();
});

// A frame that answers the read late never holds the click back for long: the click goes ahead,
// and with no read before it, the report counts nothing.
test("a read before the click that a frame answers late gives no count and holds the click back no longer", async ({
  page,
}) => {
  const { report, reads, posted } = await signIn(page, {
    countNewAlerts: true,
    slow: true,
    settleMs: 5000,
  });
  expect(reads).toBe(1);
  expect(posted).toHaveLength(1);
  expect(report.controls?.newAlerts).toBeUndefined();
});

/**
 * Signs in on a page whose own script answers in place: `answer` runs at the submit, with
 * `show(text, from, to, polite)`, which shows an alert, or a polite live region, from one time after
 * it to another, for good with no `to`.
 */
const answersInPlace = async (
  page: Page,
  answer: string,
  { countNewAlerts = true, settleMs = 1_500 }: { readonly countNewAlerts?: boolean; readonly settleMs?: number } = {},
) => {
  const script = `<script>
const show = (text, from, to, polite = false) => setTimeout(() => {
  const message = document.createElement("div");
  message.setAttribute(polite ? "aria-live" : "role", polite ? "polite" : "alert");
  message.textContent = text;
  document.body.append(message);
  if (to !== undefined) setTimeout(() => message.remove(), to - from);
}, from);
document.querySelector("form").addEventListener("submit", (event) => {
  event.preventDefault();
  ${answer}
});
</script>`;
  await page.route(`${site}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: new URL(route.request().url()).pathname === "/home"
        ? "<h1>Your account</h1>"
        : `${banner}${form('<input id="password" name="password" type="password">')}${script}`,
    }),
  );
  await page.goto(`${site}/login`);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({
      step,
      page: await hostPage(page),
      siteOrigin: site,
      authenticationOrigins: [],
    }),
  );
  if ("outcome" in inspection) throw new Error(`Inspection refused: ${inspection.reason}`);
  const report = await Effect.runPromise(
    fillAutofillStep({
      step,
      values: ["synthetic-alert-password"],
      inspection,
      page: await hostPage(page),
      keyboard: (await hostKeyboard(page)).keyboard,
      settleMs,
      ...(countNewAlerts ? { countNewAlerts: true } : {}),
    }),
  );
  if (report.outcome !== "filled") throw new Error(`Fill did not complete: ${report.outcome}`);
  const { alerts, newAlerts, passedAlerts } = report.controls ?? {};
  return { alerts, newAlerts, passedAlerts };
};

const before = "We use cookies on this site";
const refusal = "Your email or password is incorrect";

// What showed and went is named apart, whatever it says: progress is no error, and only its words
// tell the two apart, so the alerts and their count stay what the page shows at the end.
// A message shows long enough for a slow machine to look at it at least once.
for (const { name, answer, settleMs, alerts, newAlerts, passedAlerts } of [
  {
    name: "an error that hides itself",
    answer: `show("${refusal}", 100, 1000);`,
    alerts: [before],
    newAlerts: 0,
    passedAlerts: [refusal],
  },
  {
    name: "the progress of a sign-in that worked",
    answer: 'show("Signing in...", 50, 900, true);',
    alerts: [before],
    newAlerts: 0,
    passedAlerts: ["Signing in..."],
  },
  {
    name: "a validation message that shows briefly",
    answer: 'show("Enter a valid password", 100, 1000);',
    alerts: [before],
    newAlerts: 0,
    passedAlerts: ["Enter a valid password"],
  },
  {
    name: "progress before an error that stays",
    answer: `show("Signing in...", 50, 700, true); show("${refusal}", 800);`,
    alerts: [before, refusal],
    newAlerts: 1,
    passedAlerts: ["Signing in..."],
  },
  {
    name: "a message on a page that then changes its own address",
    answer: `show("${refusal}", 100, 1500); setTimeout(() => history.pushState({}, "", "/login?step=2"), 2000);`,
    settleMs: 3_000,
    alerts: [before],
    newAlerts: 0,
    passedAlerts: [refusal],
  },
])
  test(`names apart ${name}`, async ({ page }) => {
    expect(await answersInPlace(page, answer, settleMs === undefined ? {} : { settleMs })).toEqual({ alerts, newAlerts, passedAlerts });
  });

test("keeps the newest three of the messages that showed and went", async ({ page }) => {
  const progress = [0, 1, 2, 3].map(
    (step) => `show("Loading ${step + 1}", ${step * 900}, ${step * 900 + 900}, true);`,
  );
  const { newAlerts, passedAlerts } = await answersInPlace(page, progress.join(""), { settleMs: 4_500 });
  expect(passedAlerts).toEqual(["Loading 2", "Loading 3", "Loading 4"]);
  expect(newAlerts).toBe(0);
});

test("names no passed message beside a full list of alerts, which may leave out one that still shows", async ({
  page,
}) => {
  const { alerts, passedAlerts } = await answersInPlace(
    page,
    `show("${refusal}", 100, 700); for (let line = 0; line < 12; line++) show("Error " + line, 800);`,
  );
  expect(alerts).toHaveLength(10);
  expect(passedAlerts).toBeUndefined();
});

test("names no passed message to a host that does not ask for the count", async ({ page }) => {
  const read = await answersInPlace(page, `show("${refusal}", 100, 1000);`, { countNewAlerts: false });
  expect(read).toEqual({ alerts: [before], newAlerts: undefined, passedAlerts: undefined });
});

// The page the click was on may leave during the wait, or just as it ends.
for (const leavesAt of [1_000, 1_450, 1_500, 1_550])
  test(`names no message of the page a sign-in left after ${leavesAt} ms`, async ({ page }) => {
    const { alerts, passedAlerts } = await answersInPlace(
      page,
      `show("${refusal}", 100, 800); setTimeout(() => location.assign("/home"), ${leavesAt});`,
    );
    // Read before the page left, the report may name the message or not; read after, never.
    if (alerts?.includes(before) !== true) expect(passedAlerts).toBeUndefined();
  });
