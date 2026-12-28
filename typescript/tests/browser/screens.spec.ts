import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { screensCode } from "../../src/browser/screens.js";
import { waitCode } from "../../src/browser/wait.js";
import {
  type ScreenRecognizerFields,
  screenRecognizerEntry,
} from "../../src/destinations/screen-recognizers.js";
import { makeLocalKernel } from "../../src/testing/local-kernel.js";

// A site's screen recognizers at run time (`screens`, `screensCheck`), run as a Kernel call body
// runs them (`page` in scope) on local pages, with the library passed in as a host passes it.
// Chromium must render the pages: what shows and what covers the middle of the page are what the
// runtime reads. No screen opens on a clock.

const recognizer = (fields: Partial<ScreenRecognizerFields>) =>
  screenRecognizerEntry({
    source: "recorded",
    name: "survey",
    match: { landmark: { role: "dialog", name: "Tell us how we did" }, text: ["How likely are you to recommend us?"] },
    handler: { kind: "decline", control: { role: "button", name: "No thanks" } },
    where: { any: true },
    limit: 2,
    safety: "dismiss_only",
    ...fields,
  });

const call = async (page: Page, library: readonly unknown[], body: string) => {
  const answer = await makeLocalKernel(page).browsers.playwright.execute("session-1", {
    timeout_sec: 10,
    code: `${waitCode}\n${screensCode}
      const screenRecords = () => waitReport().filter((record) => record.wait === "optionalScreens")
        .map(({ outcome, reason, screen, where }) => ({ outcome, ...(reason === undefined ? {} : { reason }), screen, where }));
      await screens(${JSON.stringify(library)});
      ${body}`,
  });
  if (!answer.success) throw new Error(String(answer.error));
  return answer.result;
};

// A survey over the page, with its decline and a control that takes it.
const survey = `
  <main style="min-height: 100vh"><h1>Your orders</h1><p>Recent orders show here.</p>
    <button type="button" id="next">Next</button></main>
  <div role="dialog" aria-label="Tell us how we did" style="position: fixed; inset: 0; background: white">
    <p>How likely are you to recommend us?</p>
    <button type="button" id="take">Take the survey</button><button type="button" id="no">No thanks</button>
  </div>
  <script>
    window.clicked = [];
    for (const each of document.querySelectorAll("button"))
      each.onclick = () => {
        window.clicked.push(each.id);
        if (each.id !== "next") each.parentElement.hidden = true;
      };
  </script>`;

const failure = `
  try {
    await screensCheck("review", { settleMs: 50 });
    return { failed: null, clicked: await page.evaluate(() => window.clicked), records: screenRecords() };
  } catch (error) {
    return {
      failed: { reason: error.reason, cause: error.cause, fingerprint: error.fingerprint },
      clicked: await page.evaluate(() => window.clicked),
      records: screenRecords(),
    };
  }`;

test("a recognized screen is declined after a step, and the flow goes on", async ({ page }) => {
  await page.setContent(survey);
  expect(
    await call(page, [recognizer({ where: { after: ["review"] } })], `
      await screensCheck("review");
      await page.locator("#next").click({ timeout: 2000 });
      return { clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`),
  ).toEqual({ clicked: ["no", "next"], records: [{ outcome: "closed", screen: "survey", where: "after review" }] });
});

test("a screen that shows where no recognizer allows it is unknown, and never clicked", async ({ page }) => {
  await page.setContent(survey);
  expect(await call(page, [recognizer({ where: { after: ["search"] } })], failure)).toEqual({
    failed: { reason: "unknown_screen", fingerprint: { role: "dialog", modal: false, covers: 1, controls: 2 } },
    clicked: [],
    records: [{ outcome: "unknown", reason: "unknown_screen", screen: "unknown", where: "after review" }],
  });
});

test("an app shell, a loading overlay, one on its way out or a small dialog the step opened is no unknown screen", async ({ page }) => {
  const content = `<main style="min-height: 100vh"><h1>Your orders</h1><p>Recent orders show here.</p></main>`;
  for (const [name, html] of [
    ["app shell", `<div id="root" style="position: fixed; inset: 0; overflow: auto">${content}</div>`],
    ["loading overlay", `${content}<div aria-busy="true" style="position: fixed; inset: 0; background: white">Loading</div>`],
    [
      "overlay on its way out",
      `${content}<div id="fade" style="position: fixed; inset: 0; background: white">Saving</div>
        <script>setTimeout(() => document.getElementById("fade").remove(), 30);</script>`,
    ],
    [
      "small dialog",
      `${content}<div role="dialog" aria-label="Filters" style="position: fixed; top: 45%; left: 45%; width: 120px; height: 60px; background: white">
        <button type="button">Apply</button></div>`,
    ],
    [
      "small dialog over an app shell",
      `<div id="root" style="position: fixed; inset: 0; overflow: auto">${content}</div>
        <div role="dialog" aria-label="Filters" style="position: fixed; top: 45%; left: 45%; width: 120px; height: 60px; background: white">
        <button type="button">Apply</button></div>`,
    ],
    // An app shell beside page layers that take no pointer events or are inert but paint nothing
    // under it: a hidden menu, a hidden tooltip, a badge drawn over the page, a toast in a fixed
    // layer, a hidden inert portal, and a map's label layer.
    ...([
      ["hidden menu", `<nav style="position: absolute; inset: 0; opacity: 0; visibility: hidden; pointer-events: none"><a href="#">Account</a></nav>`],
      ["hidden tooltip", `<div role="tooltip" style="opacity: 0; pointer-events: none">Opens your account</div>`],
      ["badge over the page", `<div style="position: absolute; inset: 0; z-index: 99; pointer-events: none">Preview</div>`],
      [
        "toast in a fixed layer",
        `<div style="position: fixed; inset: 0; pointer-events: none"><p>Saved</p></div>`,
      ],
      ["hidden inert portal", `<div inert style="visibility: hidden; min-height: 50vh">Menu</div>`],
    ] as const).map(([name, layer]) => [
      `app shell beside a ${name}`,
      `${layer}<div id="root" style="position: fixed; inset: 0; overflow: auto">${content}</div>`,
    ] as const),
    [
      "map with a label layer",
      `<div id="map" style="position: fixed; inset: 0; background: rgb(200 220 200)"></div>
        <div style="position: absolute; inset: 0; pointer-events: none"><span>Main Street</span></div>`,
    ],
  ] as const) {
    await page.goto("about:blank");
    await page.setContent(`${html}<script>window.clicked = [];</script>`);
    expect.soft({ name, ...(await call(page, [], `
      try {
        await screensCheck("review", { settleMs: 300 });
        return { failed: null, records: screenRecords() };
      } catch (error) {
        return { failed: error.reason, records: screenRecords() };
      }`)) as object }).toEqual({ name, failed: null, records: [] });
  }
});

test("a screen that blocks the page is unknown however it blocks it", async ({ page }) => {
  const content = `<main style="min-height: 100vh"><h1>Your orders</h1><p>Recent orders show here.</p></main>`;
  const cover = "position: fixed; inset: 0; background: white";
  const small = "position: fixed; top: 40%; left: 40%; width: 20%; height: 20%; background: white";
  for (const [name, html, fingerprint] of [
    [
      "native modal dialog",
      `${content}<dialog id="modal" aria-label="Before you go"><p>Stay a while.</p><button type="button">Close</button></dialog>
        <script>document.getElementById("modal").showModal();</script>`,
      { role: "dialog", modal: true, covers: 0, controls: 1 },
    ],
    [
      "page content made inert",
      `<main inert style="min-height: 100vh"><h1>Your orders</h1></main>
        <div role="dialog" aria-label="Before you go" style="${cover}"><button type="button">Close</button></div>`,
      { role: "dialog", modal: false, covers: 1, controls: 1 },
    ],
    [
      "page content taking no pointer events",
      `<main style="min-height: 100vh; pointer-events: none"><h1>Your orders</h1></main>
        <div role="dialog" aria-label="Before you go" style="${cover}"><button type="button">Close</button></div>`,
      { role: "dialog", modal: false, covers: 1, controls: 1 },
    ],
    [
      "small dialog over a backdrop of its own",
      `${content}<div style="position: fixed; inset: 0; background: rgb(0 0 0 / 50%)"></div>
        <div role="dialog" aria-label="Before you go" style="${small}"><button type="button">Close</button></div>`,
      { role: "dialog", modal: false, covers: 0, controls: 1 },
    ],
    [
      "interstitial with a busy spinner",
      `${content}<div style="${cover}"><p>Checking your browser</p><div aria-busy="true" role="progressbar"></div></div>`,
      { role: "overlay", modal: false, covers: 1, controls: 0 },
    ],
  ] as const) {
    await page.goto("about:blank");
    await page.setContent(`${html}<script>window.clicked = [];</script>`);
    expect.soft({ name, ...(await call(page, [], `
      try {
        await screensCheck("review", { settleMs: 50 });
        return { failed: null };
      } catch (error) {
        return { failed: error.reason, fingerprint: error.fingerprint };
      }`)) as object }).toEqual({ name, failed: "unknown_screen", fingerprint });
  }
});

test("a recognizer's landmark is found whatever its case and spacing, as recognizers compare it", async ({ page }) => {
  // The second name's letters lie outside the basic plane, which case-folds only with Unicode on.
  for (const [shown, name] of [
    ["Tell us how we did", "tell us  how WE did"],
    ["\u{10414}\u{10414} Tell us how we did", "\u{1043C}\u{1043C} tell us how we did"],
  ] as const) {
    await page.goto("about:blank");
    await page.setContent(survey.replace('aria-label="Tell us how we did"', `aria-label="${shown}"`));
    const landmark = { role: "dialog", name } as const;
    expect.soft(await call(page, [recognizer({ match: { landmark, text: ["How likely are you to recommend us?"] } })], failure)).toEqual({
      failed: null,
      clicked: ["no"],
      records: [{ outcome: "closed", screen: "survey", where: "after review" }],
    });
  }
});

test("a recognizer that fails the step fails it with its reason, and clicks nothing", async ({ page }) => {
  await page.setContent(survey);
  const closed = recognizer({ name: "survey closed", handler: { kind: "fail", reason: "survey_required" } });
  expect(await call(page, [closed], failure)).toEqual({
    failed: { reason: "screen_failed", cause: "survey_required" },
    clicked: [],
    records: [{ outcome: "failed", reason: "survey_required", screen: "survey closed", where: "after review" }],
  });
});

test("a recognized screen its checks keep open is not unknown", async ({ page }) => {
  // The recognizer names "Take the survey", which does more than decline, so the screen stays.
  await page.setContent(survey);
  const unsafe = { ...recognizer({}), handler: { kind: "decline", control: { role: "button", name: "Take the survey" } } };
  expect(await call(page, [unsafe], failure)).toEqual({
    failed: null,
    clicked: [],
    records: [{ outcome: "refused", reason: "not_a_decline", screen: "survey", where: "after review" }],
  });
});

test("a consent platform's banner is declined with no recognizer of the site's", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div id="onetrust-banner-sdk" style="position: fixed; inset: 0; background: white">
      <button type="button" id="onetrust-accept-btn-handler">Accept All Cookies</button>
      <button type="button" id="onetrust-reject-all-handler">Reject All</button>
    </div>
    <script>
      window.clicked = [];
      for (const each of document.querySelectorAll("button"))
        each.onclick = () => {
          window.clicked.push(each.id);
          if (each.id !== "next") document.getElementById("onetrust-banner-sdk").hidden = true;
        };
    </script>`);
  expect(await call(page, [], failure)).toEqual({
    failed: null,
    clicked: ["onetrust-reject-all-handler"],
    records: [{ outcome: "closed", screen: "consent banner (OneTrust)", where: "after review" }],
  });
});

test("screens refuses what is not a library of recognizers", async ({ page }) => {
  await page.setContent(`<p>Nothing</p>`);
  const answer = await makeLocalKernel(page).browsers.playwright.execute("session-1", {
    timeout_sec: 10,
    code: `${waitCode}\n${screensCode}\ntry { await screens([{ name: "survey" }]); } catch (error) { return error.message; }`,
  });
  expect(answer.result).toBe("screens takes screen recognizers of format 1");
});
