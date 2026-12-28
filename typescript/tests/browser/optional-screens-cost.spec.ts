import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { waitCode } from "../../src/browser/wait.js";
import { makeLocalKernel } from "../../src/testing/local-kernel.js";

// What a declared set of optional screens (`optionalScreens`) costs: one look for any declared
// screen, which every held-back wait and, through Playwright's locator handler, every action takes,
// and a 30-click flow with the set and without it. Shop pages of about 3,000 and 20,000 elements,
// a page that keeps appending to its body, and a consent banner with no reject control, which the
// set keeps all call. On a busy machine a bare round trip to the page already takes most of a look,
// so each look is measured beside as many bare round trips (page.evaluate(() => 1)), and what the
// set adds is their difference. It prints the numbers, and runs only with POMERADO_BENCH=1.
test.skip(process.env["POMERADO_BENCH"] !== "1", "a benchmark: set POMERADO_BENCH=1 to run it");

interface Shop {
  readonly products?: number;
  readonly overlay?: "undeclared" | "declared" | "consent";
  readonly appending?: boolean;
}

const shop = ({ products = 300, overlay, appending = false }: Shop) => `
  <header style="position: sticky; top: 0; background: white">
    <nav>${Array.from({ length: 40 }, (_, index) => `<a href="#c${index}">Category ${index}</a>`).join(" ")}</nav>
    <input type="search" aria-label="Search">
  </header>
  <main>
    <div>${Array.from({ length: 30 }, (_, index) => `<button type="button" class="step">Step ${index}</button>`).join("")}</div>
    <ul aria-label="Products">${Array.from(
      { length: products },
      (_, index) => `<li><a href="#p${index}"><img alt="" width="10" height="10"><h3>Product ${index}</h3></a>
        <span class="price">$${index}.99</span><button type="button">Add to cart</button></li>`,
    ).join("")}</ul>
  </main>
  <footer>${Array.from({ length: 60 }, (_, index) => `<a href="#f${index}">Link ${index}</a>`).join(" ")}</footer>
  ${overlay === "undeclared" ? `<div role="dialog" aria-label="Store hours" style="position: fixed; bottom: 0; right: 0; width: 200px">
    <button type="button">Close</button></div>` : ""}
  ${overlay === "declared" ? `<div role="dialog" aria-label="Place your order?" style="position: fixed; bottom: 0; right: 0; width: 200px">
    <button type="button">Place order</button><button type="button">No thanks</button></div>` : ""}
  ${overlay === "consent" ? `<div id="onetrust-banner-sdk" style="position: fixed; bottom: 0; left: 0; right: 0; height: 100px; background: white">
    <button type="button" id="onetrust-accept-btn-handler">Accept All Cookies</button>
    <button type="button" id="onetrust-pc-btn-handler">Cookie Settings</button></div>` : ""}
  <script>
    window.steps = 0;
    for (const step of document.querySelectorAll(".step")) step.onclick = () => (window.steps += 1);
    ${appending ? `setInterval(() => {
      const pixel = document.createElement("img");
      pixel.width = 1;
      pixel.height = 1;
      document.body.append(pixel, document.createElement("script"));
    }, 10);` : ""}
  </script>`;

// Five declared screens, as a tool would name them, and the consent platforms' banners by default.
const declared = `
  const set = await optionalScreens([
    { name: "offer", screen: page.getByRole("dialog", { name: "Add items from another store?" }), close: page.getByRole("button", { name: "No thanks" }) },
    { name: "survey", screen: page.getByRole("dialog", { name: "Tell us how we did" }), close: page.getByRole("button", { name: "Close survey" }) },
    { name: "promotion", screen: page.locator("#promo-modal"), close: page.locator("#promo-modal .close") },
    { name: "app prompt", screen: page.getByRole("dialog", { name: "Get the app" }), close: page.getByRole("button", { name: "Not now" }) },
    { name: "order", screen: (p) => p.getByRole("dialog", { name: "Place your order?" }), close: (p) => p.getByRole("button", { name: "No thanks" }) },
  ]);`;

// A fresh document and window for each page, so no script of the one before, such as a timer that
// keeps appending, carries over.
const open = async (page: Page, setting: Shop) => {
  await page.goto("about:blank");
  await page.setContent(shop(setting));
};

const run = async (page: Page, body: string) => {
  const answer = await makeLocalKernel(page).browsers.playwright.execute("session-1", {
    timeout_sec: 120,
    code: `${waitCode}\n${body}`,
  });
  if (!answer.success) throw new Error(String(answer.error));
  return answer.result;
};

const percentile = (values: readonly number[], at: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((at / 100) * sorted.length))]!;
};

const round = (value: number) => Math.round(value * 100) / 100;

// A look a wait takes while held back: the page's own cheap look, and when it finds something new,
// every recognizer read at once and the checks that keep a declared screen open. Looks and bare
// round trips take turns.
const looks = async (page: Page, setting: Shop, count: number) => {
  await open(page, setting);
  const [look, bare, elements] = (await run(page, `${declared}
    const look = [];
    const bare = [];
    for (let index = 0; index < ${count}; index += 1) {
      let started = performance.now();
      await optionalScreensClear(page, [], Date.now() + 5000, "during a benchmark");
      look.push(performance.now() - started);
      started = performance.now();
      await page.evaluate(() => 1);
      bare.push(performance.now() - started);
    }
    return [look, bare, await page.evaluate(() => document.querySelectorAll("*").length)];`)) as [number[], number[], number];
  return {
    elements,
    lookMs: { p50: round(percentile(look, 50)), p95: round(percentile(look, 95)) },
    bareRoundTripMs: { p50: round(percentile(bare, 50)), p95: round(percentile(bare, 95)) },
    addedMs: { p50: round(percentile(look, 50) - percentile(bare, 50)), p95: round(percentile(look, 95) - percentile(bare, 95)) },
  };
};

const flow = async (page: Page, setting: Shop, withSet: boolean) => {
  await open(page, setting);
  // A set an earlier call left is released before the clicks start.
  return (await run(page, `${withSet ? declared : "await optionalScreenSet.releasing;"}
    const started = performance.now();
    for (const step of await page.locator(".step").all()) await step.click();
    const took = performance.now() - started;
    ${withSet ? "await set.release();" : ""}
    return took;`)) as number;
};

// The median added cost per click of a 30-click flow, over rounds that take turns with and without
// the set.
const flows = async (page: Page, setting: Shop, rounds: number) => {
  const without: number[] = [];
  const withSet: number[] = [];
  for (let index = 0; index < rounds; index += 1) {
    without.push(await flow(page, setting, false));
    withSet.push(await flow(page, setting, true));
  }
  return {
    withoutMsPerClick: round(percentile(without, 50) / 30),
    withMsPerClick: round(percentile(withSet, 50) / 30),
    addedMsPerClick: round((percentile(withSet, 50) - percentile(without, 50)) / 30),
  };
};

test("a declared set's look and its cost to a 30-click flow", async ({ page }) => {
  test.setTimeout(900_000);
  const report = {
    looks: {
      noOverlay: await looks(page, {}, 200),
      noOverlay20k: await looks(page, { products: 2800 }, 100),
      appendingToBody: await looks(page, { appending: true }, 200),
      undeclaredOverlay: await looks(page, { overlay: "undeclared" }, 200),
      declaredScreenKept: await looks(page, { overlay: "declared" }, 100),
      consentBannerKept: await looks(page, { overlay: "consent" }, 100),
    },
    flows: {
      noOverlay: await flows(page, {}, 9),
      noOverlay20k: await flows(page, { products: 2800 }, 5),
      appendingToBody: await flows(page, { appending: true }, 9),
      consentBannerKept: await flows(page, { overlay: "consent" }, 9),
      consentBannerKeptWhileAppending: await flows(page, { overlay: "consent", appending: true }, 9),
    },
  };
  console.log(JSON.stringify(report));
  // What a look adds to a bare round trip stays under 5 ms at the median when nothing new shows.
  for (const name of ["noOverlay", "undeclaredOverlay", "declaredScreenKept", "consentBannerKept"] as const)
    expect(report.looks[name].addedMs.p50, name).toBeLessThan(5);
});
