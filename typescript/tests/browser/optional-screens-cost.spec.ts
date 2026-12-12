import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { waitCode } from "../../src/browser/wait.js";
import { makeLocalKernel } from "../../src/testing/local-kernel.js";

// What a declared set of optional screens (`optionalScreens`) costs, on a shop page of about 3,000
// elements: one look for any declared screen, which every held-back wait and, through Playwright's
// locator handler, every action takes, and a 30-click flow with the set and without it. On a busy
// machine a bare round trip to the page already takes most of a look, so each look is measured beside
// as many bare round trips (page.evaluate(() => 1)), and what the set adds is their difference. It
// prints the numbers, and runs only with POMERADO_BENCH=1.
test.skip(process.env["POMERADO_BENCH"] !== "1", "a benchmark: set POMERADO_BENCH=1 to run it");

type Overlays = "none" | "undeclared" | "declared";

const shop = (overlays: Overlays) => `
  <header style="position: sticky; top: 0; background: white">
    <nav>${Array.from({ length: 40 }, (_, index) => `<a href="#c${index}">Category ${index}</a>`).join(" ")}</nav>
    <input type="search" aria-label="Search">
  </header>
  <main>
    <div>${Array.from({ length: 30 }, (_, index) => `<button type="button" class="step">Step ${index}</button>`).join("")}</div>
    <ul aria-label="Products">${Array.from(
      { length: 300 },
      (_, index) => `<li><a href="#p${index}"><img alt="" width="10" height="10"><h3>Product ${index}</h3></a>
        <span class="price">$${index}.99</span><button type="button">Add to cart</button></li>`,
    ).join("")}</ul>
  </main>
  <footer>${Array.from({ length: 60 }, (_, index) => `<a href="#f${index}">Link ${index}</a>`).join(" ")}</footer>
  ${overlays === "undeclared" ? `<div role="dialog" aria-label="Store hours" style="position: fixed; bottom: 0; right: 0; width: 200px">
    <button type="button">Close</button></div>` : ""}
  ${overlays === "declared" ? `<div role="dialog" aria-label="Place your order?" style="position: fixed; bottom: 0; right: 0; width: 200px">
    <button type="button">Place order</button><button type="button">No thanks</button></div>` : ""}
  <script>window.steps = 0; for (const step of document.querySelectorAll(".step")) step.onclick = () => (window.steps += 1);</script>`;

// Five declared screens, as a tool would name them, and the consent platforms' banners by default.
const declared = `
  const set = await optionalScreens([
    { name: "offer", screen: page.getByRole("dialog", { name: "Add items from another store?" }), close: page.getByRole("button", { name: "No thanks" }) },
    { name: "survey", screen: page.getByRole("dialog", { name: "Tell us how we did" }), close: page.getByRole("button", { name: "Close survey" }) },
    { name: "promotion", screen: page.locator("#promo-modal"), close: page.locator("#promo-modal .close") },
    { name: "app prompt", screen: page.getByRole("dialog", { name: "Get the app" }), close: page.getByRole("button", { name: "Not now" }) },
    { name: "order", screen: (p) => p.getByRole("dialog", { name: "Place your order?" }), close: (p) => p.getByRole("button", { name: "No thanks" }) },
  ]);`;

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

// A look a wait takes while held back: every recognizer read at once, and when a declared screen
// shows, the checks that keep it open. Looks and bare round trips take turns.
const looks = async (page: Page, overlays: Overlays, count: number) => {
  await page.setContent(shop(overlays));
  const [look, bare] = (await run(page, `${declared}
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
    return [look, bare];`)) as [number[], number[]];
  return {
    lookMs: { p50: round(percentile(look, 50)), p95: round(percentile(look, 95)) },
    bareRoundTripMs: { p50: round(percentile(bare, 50)), p95: round(percentile(bare, 95)) },
    addedMs: { p50: round(percentile(look, 50) - percentile(bare, 50)), p95: round(percentile(look, 95) - percentile(bare, 95)) },
  };
};

const flow = async (page: Page, withSet: boolean) => {
  await page.setContent(shop("none"));
  // A set an earlier call left is released before the clicks start.
  return (await run(page, `${withSet ? declared : "await optionalScreenSet.releasing;"}
    const started = performance.now();
    for (const step of await page.locator(".step").all()) await step.click();
    const took = performance.now() - started;
    ${withSet ? "await set.release();" : ""}
    return took;`)) as number;
};

test("a declared set's look and its cost to a 30-click flow", async ({ page }) => {
  test.setTimeout(300_000);
  const none = await looks(page, "none", 200);
  const undeclared = await looks(page, "undeclared", 200);
  const kept = await looks(page, "declared", 20);
  const without: number[] = [];
  const withSet: number[] = [];
  for (let index = 0; index < 15; index += 1) {
    without.push(await flow(page, false));
    withSet.push(await flow(page, true));
  }
  const report = {
    lookNoOverlay: none,
    lookUndeclaredOverlay: undeclared,
    lookDeclaredScreenKept: kept,
    flow30Clicks: {
      withoutMs: round(percentile(without, 50)),
      withMs: round(percentile(withSet, 50)),
      addedPerActionMs: round((percentile(withSet, 50) - percentile(without, 50)) / 30),
    },
  };
  console.log(JSON.stringify(report));
  // What a look with no declared screen showing adds to a bare round trip stays under 5 ms.
  expect(none.addedMs.p50).toBeLessThan(5);
  expect(undeclared.addedMs.p50).toBeLessThan(5);
});
