import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { Effect } from "effect";
import { inspectAutofillStep, type AutofillStep } from "../../src/destinations/autofill-step.js";
import { fillAutofillStep } from "../../src/destinations/autofill-fill.js";
import { alertSelector, seenByPerson, styledAsNotice } from "../../src/destinations/page-controls.js";
import { watchPassingText } from "../../src/destinations/passing-text.js";
import { hostKeyboard, hostPage } from "./autofill-host-page.js";

// Chromium must lay the page out: whether a message is seen, and what layer it sits in, depends on
// its box and its styles.
const site = "https://member.example.test";
const step: AutofillStep = {
  fields: [{ selector: "#password", slot: "password" }],
  submit: "#continue",
};

/**
 * What the page's own script may do at its submit. `layer(text, from, to)` shows a message as a page
 * may draw it with nothing to mark it: plain text in a button that dismisses it, in a fixed layer
 * outside the form, from one time after the submit to another, for good with no `to`.
 */
const helpers = `
const during = (element, parent, from, to) => setTimeout(() => {
  parent.append(element);
  if (to !== undefined) setTimeout(() => element.remove(), to - from);
}, from);
const drawn = (html) => Object.assign(document.createElement("div"), { innerHTML: html });
const layer = (text, from, to, attributes = "") =>
  during(drawn('<div style="position:fixed;bottom:20px;left:20px" ' + attributes + '><div><button><p>' + text + '</p></button></div></div>'), document.body, from, to);
const form = document.querySelector("form");`;

/** The fill's report on a page whose script runs `answer` at the submit, with `extra` before the form. */
const fills = async (
  page: Page,
  answer: string,
  options: { readonly extra?: string; readonly settleMs?: number; readonly countNewAlerts?: boolean } = {},
) => {
  await page.route(`${site}/**`, (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body:
        new URL(route.request().url()).pathname === "/home"
          ? "<h1>Your account</h1>"
          : `<h1>Sign in</h1><main id="news"></main>${options.extra ?? ""}
<form><label>Password<input id="password" type="password"></label><button id="continue">Sign in</button></form>
<script>${helpers}
form.addEventListener("submit", (event) => { event.preventDefault(); ${answer} });</script>`,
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
  return Effect.runPromise(
    fillAutofillStep({
      step,
      values: ["synthetic-passing-password"],
      inspection,
      page: await hostPage(page),
      keyboard: (await hostKeyboard(page)).keyboard,
      settleMs: options.settleMs ?? 1_500,
      ...(options.countNewAlerts === false ? {} : { countNewAlerts: true }),
    }),
  );
};

/** What that page's controls say of its messages once the submit settled. */
const answers = async (...given: Parameters<typeof fills>) => {
  const report = await fills(...given);
  if (report.outcome !== "filled") throw new Error(`Fill did not complete: ${report.outcome}`);
  const { alerts, newAlerts, passedAlerts, passedUnmarked } = report.controls ?? {};
  return { alerts, newAlerts, passedAlerts, passedUnmarked };
};

const refusal = "That password doesn't match this account";
const quiet = { alerts: [], newAlerts: 0, passedAlerts: undefined };

// Named whatever it says, and never counted as an error: only its words tell a refusal from
// progress or a welcome.
for (const text of [refusal, "Saving…", "Welcome back"])
  test(`names apart the unmarked message "${text}"`, async ({ page }) => {
    expect(await answers(page, `layer(${JSON.stringify(text)}, 100, 1000);`)).toEqual({
      ...quiet,
      passedUnmarked: [text],
    });
  });

for (const { name, answer, extra } of [
  {
    name: "text of the form itself",
    answer: `during(drawn("${refusal}"), form, 100, 1000);`,
  },
  {
    name: "a message that was there, hidden, before the click",
    extra: `<div id="note" hidden style="position:absolute;top:200px">${refusal}</div>`,
    answer:
      'const note = document.querySelector("#note"); setTimeout(() => (note.hidden = false), 100); setTimeout(() => (note.hidden = true), 1000);',
  },
  {
    name: "a message that fades in and out",
    extra:
      "<style>@keyframes fade { 0%, 25% { opacity: 0 } 35%, 80% { opacity: 1 } 90%, 100% { opacity: 0 } }</style>",
    answer: `layer("${refusal}", 0, undefined, 'class="faded"'); document.head.append(Object.assign(document.createElement("style"), { textContent: ".faded { animation: fade 1.2s forwards }" }));`,
  },
  {
    name: "a message made transparent in place",
    answer: `layer("${refusal}", 100, undefined, 'id="toast"'); setTimeout(() => (document.querySelector("#toast").style.opacity = "0"), 1000);`,
  },
  {
    name: "a message shown while the page redraws a long list",
    answer: `layer("${refusal}", 100, 1000); const news = document.querySelector("#news"); const redraw = setInterval(() => (news.innerHTML = Array.from({ length: 200 }, (_, row) => "<p>Row " + row + " " + Math.random() + "</p>").join("")), 100); setTimeout(() => clearInterval(redraw), 1200);`,
  },
])
  test(`names ${name}`, async ({ page }) => {
    const said = await answers(page, answer, extra === undefined ? {} : { extra });
    expect(said).toEqual({ ...quiet, passedUnmarked: [refusal] });
  });

for (const { name, answer, extra } of [
  { name: "a message that still shows", answer: `layer("${refusal}", 100);` },
  {
    name: "a message that showed before the click",
    extra: `<div id="old" style="position:fixed;top:300px">${refusal}</div>`,
    answer: `document.querySelector("#old").remove(); layer("${refusal}", 100, 1000);`,
  },
  {
    name: "words that move elsewhere on the page",
    answer: `layer("${refusal}", 100, 800); during(drawn("${refusal}"), document.querySelector("#news"), 800);`,
  },
  {
    name: "a message hidden in place while its words show elsewhere",
    answer: `layer("${refusal}", 100, undefined, 'id="toast"'); setTimeout(() => (document.querySelector("#toast").style.display = "none"), 800); during(drawn("${refusal}"), document.querySelector("#news"), 800);`,
  },
  {
    name: "a message hidden in place while an alert says the same",
    answer: `layer("${refusal}", 100, undefined, 'id="toast"'); setTimeout(() => (document.querySelector("#toast").style.opacity = "0"), 800); during(drawn('<p role="alert">${refusal}</p>'), document.body, 800);`,
  },
  {
    name: "text in the flow of the page",
    answer: `during(drawn("${refusal}"), document.querySelector("#news"), 100, 1000);`,
  },
  {
    name: "a submit's own words while it works",
    answer:
      'const button = form.querySelector("button"); button.textContent = "Checking"; setTimeout(() => (button.textContent = "Sign in"), 1000);',
  },
  {
    name: "a message styled as a success",
    answer: `layer("Code sent", 100, 1000, 'class="toast-success"');`,
  },
  {
    name: "a layer that holds a field",
    answer: `during(drawn('<div style="position:fixed;top:0"><p>Search for help</p><input></div>'), document.body, 100, 1000);`,
  },
  {
    name: "a list's options",
    answer: `during(drawn('<ul role="listbox" style="position:absolute;top:300px"><li role="option">First account</li></ul>'), document.body, 100, 1000);`,
  },
  { name: "a long text", answer: `layer("${"Our terms have changed. ".repeat(10)}", 100, 1000);` },
  {
    name: "text no person sees",
    answer: `layer("${refusal}", 100, 1000, 'hidden');`,
  },
])
  test(`never names ${name}`, async ({ page }) => {
    const { passedUnmarked } = await answers(page, answer, extra === undefined ? {} : { extra });
    expect(passedUnmarked).toBeUndefined();
  });

test("names a message the page marks as an alert only as one", async ({ page }) => {
  expect(await answers(page, `layer("${refusal}", 100, 1000, 'role="alert"');`)).toEqual({
    ...quiet,
    passedAlerts: [refusal],
  });
});

test("keeps the newest three", async ({ page }) => {
  const steps = [1, 2, 3, 4].map((step) => `layer("Step ${step}", ${step * 700 - 700}, ${step * 700});`);
  const { passedUnmarked } = await answers(page, steps.join(""), { settleMs: 3_500 });
  expect(passedUnmarked).toEqual(["Step 2", "Step 3", "Step 4"]);
});

test("names none to a host that does not ask for the count", async ({ page }) => {
  const { passedUnmarked } = await answers(page, `layer("${refusal}", 100, 1000);`, { countNewAlerts: false });
  expect(passedUnmarked).toBeUndefined();
});

test("names none once the page left for a new document", async ({ page }) => {
  const { passedUnmarked } = await answers(
    page,
    `layer("${refusal}", 100, 800); setTimeout(() => location.assign("/home"), 1000);`,
    { settleMs: 3_000 },
  );
  expect(passedUnmarked).toBeUndefined();
});

// The bounds that keep the watch cheap on a page that never stops changing.
test("stops hearing a page past its limit of changes, and leaves out what comes after", async ({ page }) => {
  await page.setContent('<form><input><button id="continue">Sign in</button></form><main></main>');
  const watched = (changes: number) =>
    page.evaluate(`(async () => {
      const watch = (${String(watchPassingText)})(document.querySelector("#continue"), {
        alerts: ${JSON.stringify(alertSelector)}, seen: ${String(seenByPerson)}, notice: ${String(styledAsNotice)},
        textLimit: 200, lineLimit: 3, lifeMs: 10000, changesLimit: 50,
      });
      for (let change = 0; change < ${changes}; change++) document.querySelector("main").append(document.createElement("i"));
      await new Promise((resolve) => setTimeout(resolve));
      const layer = Object.assign(document.createElement("div"), { textContent: "${refusal}", style: "position:fixed;top:0" });
      document.body.append(layer);
      await new Promise((resolve) => setTimeout(resolve));
      watch.look();
      layer.remove();
      return watch.end();
    })()`);
  expect(await watched(10)).toEqual([refusal]);
  expect(await watched(60)).toEqual([]);
});

// The host screens a line for the exact value it typed, so no space in it may change.
test("returns a line as the page rendered it", async ({ page }) => {
  const typed = "synthetic  spaced\u00a0password";
  const { passedUnmarked } = await answers(
    page,
    `layer(${JSON.stringify(`No match for ${typed}`)}, 100, 1000, 'class="kept"');`,
    { extra: "<style>.kept p { white-space: pre }</style>" },
  );
  expect(passedUnmarked).toEqual([`No match for ${typed}`]);
});

test("a page slow to give its text loses no alert, and names nothing unmarked", async ({ page }) => {
  const said = await answers(
    page,
    `layer("${refusal}", 100, 1000); layer("Signing in", 100, 1000, 'role="alert"'); layer("Try again", 1100, undefined, 'role="alert"');`,
    {
      extra: `<script>
const text = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "innerText").get;
Object.defineProperty(HTMLElement.prototype, "innerText", { get() {
  if (this === document.body) { const end = Date.now() + 700; while (Date.now() < end); }
  return text.call(this);
} });
</script>`,
      settleMs: 3_000,
    },
  );
  expect(said).toEqual({
    alerts: ["Try again"],
    newAlerts: 1,
    passedAlerts: ["Signing in"],
    passedUnmarked: undefined,
  });
});

for (const { name, extra, submit } of [
  { name: "a submit another element covers", extra: '<div style="position:fixed;inset:0">Wait</div>', submit: "blocked" },
  { name: "a submit that settled", extra: "", submit: "clicked" },
])
  test(`leaves no watch in the page after ${name}`, async ({ page }) => {
    await page.addInitScript(() => {
      const watching = new Set<MutationObserver>();
      const { observe, disconnect } = MutationObserver.prototype;
      MutationObserver.prototype.observe = function (...given) {
        // Playwright keeps an observer of its own, which names no attributes.
        if (given[1]?.attributeFilter !== undefined) {
          watching.add(this);
          Reflect.set(window, "watched", true);
        }
        observe.apply(this, given);
      };
      MutationObserver.prototype.disconnect = function () {
        watching.delete(this);
        disconnect.call(this);
      };
      Reflect.set(window, "watching", watching);
    });
    const report = await fills(page, "", { extra });
    expect(report).toMatchObject({ outcome: "filled", submit });
    expect(await page.evaluate("[watched, watching.size]")).toEqual([true, 0]);
  });
