import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { waitCode } from "../../src/browser/wait.js";
import { makeLocalKernel } from "../../src/testing/local-kernel.js";

// The set of optional screens a call declares (`optionalScreens`), run as a Kernel call body runs
// it (`page` in scope) on local pages. Chromium must render them: what covers a control and what
// shows are what the runtime reads. No pop-up opens on a clock: each opens when the flow reaches a
// point, so every order and point is covered without waiting, and each test ends in under 3 s. Only
// the survey that keeps opening again comes back a moment after each close.
const call = async (page: Page, body: string) => {
  const answer = await makeLocalKernel(page).browsers.playwright.execute("session-1", {
    timeout_sec: 10,
    code: `${waitCode}\n${body}`,
  });
  return answer.success ? { result: answer.result } : { error: String(answer.error) };
};

type Point = "start" | "typing" | "results" | "review" | "receipt";
interface Plan {
  readonly offer?: Point;
  readonly survey?: Point;
  /** Which opens first when both open at the same point. */
  readonly first?: "offer" | "survey";
  /** The survey opens again each time it is closed. */
  readonly reopens?: boolean;
}

// A shop's order flow: search, pick a room, place the order, confirm it in a dialog the page always
// opens, read the order number. Two pop-ups the site shows only sometimes, an offer to add another
// store's items and a survey, each cover the whole page when they open, at the point the plan names.
// The receipt shows only once nothing covers it, so a pop-up that opens there holds the read-back.
const shop = (plan: Plan) => `
  <style>
    .overlay { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; background: rgb(0 0 0 / 30%); }
    [hidden] { display: none !important; }
  </style>
  <main>
    <section id="search"><label>Room <input type="search" id="q"></label><button type="button" id="go">Search</button></section>
    <section id="results" hidden><ul aria-label="Rooms"><li><button type="button" id="room">Garden room</button></li></ul></section>
    <section id="review" hidden><h2>Garden room</h2><p id="offer-total">$120</p><button type="button" id="place">Place order</button></section>
    <section id="receipt" hidden><h1>Order placed</h1><p id="number">Order 4821</p></section>
  </main>
  <div class="overlay" id="confirm" role="dialog" aria-label="Place order?" hidden><div>
    <p>Place this order for $120?</p>
    <button type="button" id="confirm-close" aria-label="Close">×</button>
    <button type="button" id="confirm-cancel">Cancel</button>
    <button type="button" id="confirm-place">Place order</button>
  </div></div>
  <div class="overlay" id="offer" role="dialog" aria-label="Add items from another store?" hidden><div>
    <button type="button" id="offer-add">Add items</button><button type="button" id="offer-decline">No thanks</button>
  </div></div>
  <div class="overlay" id="survey" role="dialog" aria-label="Tell us how we did" hidden><div>
    <button type="button" id="survey-take">Take survey</button><button type="button" id="survey-close" aria-label="Close survey">×</button>
  </div></div>
  <script>
    const plan = ${JSON.stringify(plan)};
    const order = plan.first === "survey" ? ["survey", "offer"] : ["offer", "survey"];
    const $ = (id) => document.getElementById(id);
    let stage = "search";
    window.clicked = [];
    // A survey that keeps opening again holds the receipt back for good.
    const covered = () => !$("offer").hidden || !$("survey").hidden || !$("confirm").hidden || plan.reopens === true;
    const settle = () => {
      if (stage === "receipt" && !covered()) $("receipt").hidden = false;
    };
    const at = (point) => {
      for (const id of order) if (plan[id] === point) $(id).hidden = false;
      settle();
    };
    const on = (id, act) => ($(id).onclick = () => {
      window.clicked.push(id);
      act();
      settle();
    });
    for (const id of ["offer-add", "offer-decline"]) on(id, () => ($("offer").hidden = true));
    for (const id of ["survey-take", "survey-close"])
      on(id, () => {
        $("survey").hidden = true;
        if (plan.reopens) setTimeout(() => ($("survey").hidden = false), 50);
      });
    on("go", () => {
      $("search").hidden = true;
      $("results").hidden = false;
      at("results");
    });
    on("room", () => {
      $("results").hidden = true;
      $("review").hidden = false;
      at("review");
    });
    on("place", () => ($("confirm").hidden = false));
    for (const id of ["confirm-close", "confirm-cancel"]) on(id, () => ($("confirm").hidden = true));
    on("confirm-place", () => {
      $("confirm").hidden = true;
      $("review").hidden = true;
      stage = "receipt";
      at("receipt");
    });
    $("q").addEventListener("input", () => at("typing"), { once: true });
    at("start");
  </script>`;

const declared = `
  const screens = await optionalScreens([
    { name: "offer", screen: page.getByRole("dialog", { name: "Add items from another store?" }),
      close: page.getByRole("button", { name: "No thanks" }) },
    { name: "survey", screen: page.getByRole("dialog", { name: "Tell us how we did" }),
      close: page.getByRole("button", { name: "Close survey" }) },
  ]);`;

// The tool's flow, written once with no pop-up in it: the declared set closes them wherever they open.
const placeOrder = (screens = declared) => `
  ${screens}
  const done = async () => ({
    clicked: await page.evaluate(() => window.clicked),
    report: waitReport().filter((record) => record.wait === "optionalScreens").map((record) => record.summary),
  });
  try {
    await page.getByRole("searchbox", { name: "Room" }).fill("Garden");
    await waitForOutcome({ results: page.getByRole("list", { name: "Rooms" }) },
      { action: () => page.locator("#go").click(), noProgressMs: 300 });
    await waitForOutcome({ review: page.locator("#place") }, { action: () => page.locator("#room").click(), noProgressMs: 300 });
    const confirm = page.getByRole("dialog", { name: "Place order?" });
    await waitForOutcome({ confirm }, { action: () => page.locator("#place").click(), noProgressMs: 300 });
    await confirm.getByRole("button", { name: "Place order" }).click();
    const { values } = await waitForValues({ number: page.locator("#number") }, { noProgressMs: 300 });
    return { values, ...(await done()) };
  } catch (error) {
    return { reason: error.reason ?? error.name, message: String(error.message).slice(0, 300), ...(await done()) };
  }`;

interface FlowAnswer {
  readonly values?: { readonly number: string };
  readonly reason?: string;
  readonly message?: string;
  readonly clicked: readonly string[];
  readonly report: readonly string[];
}

const flow = async (page: Page, plan: Plan, body = placeOrder()) => {
  await page.setContent(shop(plan));
  const answer = await call(page, body);
  if (answer.error !== undefined) throw new Error(answer.error);
  return answer.result as FlowAnswer;
};

const plans: readonly (readonly [string, Plan])[] = [
  ["no pop-up", {}],
  ["the offer at the start, the survey before the read-back", { offer: "start", survey: "receipt" }],
  ["the survey at the start, the offer before the read-back", { survey: "start", offer: "receipt" }],
  ["the offer while typing, the survey on the order's review", { offer: "typing", survey: "review" }],
  ["the survey while typing, the offer on the order's review", { survey: "typing", offer: "review" }],
  ["both on the results, the survey first", { offer: "results", survey: "results", first: "survey" }],
  ["both before the read-back, the offer first", { offer: "receipt", survey: "receipt", first: "offer" }],
  ["both before the read-back, the survey first", { offer: "receipt", survey: "receipt", first: "survey" }],
];

for (const [when, plan] of plans)
  test(`a declared set closes optional screens wherever they open: ${when}`, async ({ page }) => {
    const answer = await flow(page, plan);
    expect(answer.values).toEqual({ number: "Order 4821" });
    // Each pop-up that opened was closed once, through its own decline or close control, and the
    // order's own confirmation was answered by the flow, never closed.
    expect([...answer.clicked].sort()).toEqual(
      [
        "go",
        "room",
        "place",
        "confirm-place",
        ...(plan.offer === undefined ? [] : ["offer-decline"]),
        ...(plan.survey === undefined ? [] : ["survey-close"]),
      ].sort(),
    );
    expect(answer.report.filter((summary) => summary.startsWith("optionalScreens: closed"))).toHaveLength(
      (plan.offer === undefined ? 0 : 1) + (plan.survey === undefined ? 0 : 1),
    );
  });

test("an order's confirmation is never closed, even by a set that names every dialog and its cancel", async ({ page }) => {
  // A set written too broadly: any dialog, closed by its close or cancel control.
  const broad = `
    await optionalScreens([{ name: "any dialog", screen: page.getByRole("dialog"),
      close: page.getByRole("button", { name: /^(No thanks|Close|Cancel|Close survey)$/ }) }]);`;
  // The flow stops at the confirmation and reads the receipt without answering it, so the read-back
  // and a click are held back by it the whole time.
  const answer = await flow(page, { offer: "start" }, `
    ${broad}
    await page.getByRole("searchbox", { name: "Room" }).fill("Garden");
    await page.locator("#go").click();
    await page.locator("#room").click();
    await page.locator("#place").click();
    const held = await page.locator("#place").click({ timeout: 300 }).then(() => "clicked", () => "held");
    let reason;
    try {
      await waitForValues({ number: page.locator("#number") }, { noProgressMs: 300 });
    } catch (error) {
      reason = error.reason;
    }
    return {
      reason,
      held,
      open: await page.getByRole("dialog", { name: "Place order?" }).isVisible(),
      clicked: await page.evaluate(() => window.clicked),
      report: waitReport().filter((record) => record.wait === "optionalScreens").map((record) => record.summary),
    };`);
  expect(answer).toMatchObject({ reason: "page_mismatch", held: "held", open: true });
  expect(answer.clicked).toEqual(["offer-decline", "go", "room", "place"]);
  expect(answer.report).toContain(
    'optionalScreens: refused "any dialog" during waitForValues: it asks for a decision ("Place order")',
  );
});

test("a screen whose only control accepts, or submits a form, is left open", async ({ page }) => {
  await page.setContent(`
    <p id="total" hidden>$120</p>
    <div id="offer" role="dialog" aria-label="Add items from another store?" style="position: fixed; inset: 0">
      <button type="button">Add items</button>
    </div>
    <form id="promo" role="dialog" aria-label="Get 10% off" style="position: fixed; inset: 0" hidden>
      <input type="email" aria-label="Email"><button>No thanks</button>
    </form>`);
  const read = (which: string) => `
    await optionalScreens([{ name: "${which}", screen: page.getByRole("dialog"), close: page.getByRole("button", { name: /Add items|No thanks/ }) }]);
    try {
      await waitForValues({ total: page.locator("#total") }, { noProgressMs: 300 });
    } catch (error) {
      return { reason: error.reason, report: waitReport().filter((record) => record.wait === "optionalScreens").map((record) => record.summary) };
    }`;
  expect((await call(page, read("offer"))).result).toEqual({
    reason: "page_mismatch",
    report: ['optionalScreens: refused "offer" during waitForValues: its close control "Add items" does more than close or decline'],
  });
  await page.evaluate(() => {
    document.getElementById("offer")!.hidden = true;
    document.getElementById("promo")!.hidden = false;
  });
  expect((await call(page, read("promo"))).result).toEqual({
    reason: "page_mismatch",
    report: ['optionalScreens: refused "promo" during waitForValues: its close control "No thanks" submits a form'],
  });
});

test("a screen that holds a value the wait reads is kept", async ({ page }) => {
  await page.setContent(`
    <div role="dialog" aria-label="Your total" style="position: fixed; inset: 0">
      <p id="total">$120</p><button type="button" id="close" aria-label="Close">×</button>
    </div>
    <script>window.closed = false; document.getElementById("close").onclick = () => (window.closed = true);</script>`);
  expect(
    (
      await call(page, `
        await optionalScreens([{ name: "total", screen: page.getByRole("dialog"), close: page.getByRole("button", { name: "Close" }) }]);
        let reason;
        try {
          await waitForValues({ total: page.locator("#total"), fee: page.locator("#fee") }, { noProgressMs: 300 });
        } catch (error) {
          reason = error.reason;
        }
        return { reason, closed: await page.evaluate(() => window.closed),
          report: waitReport().filter((record) => record.wait === "optionalScreens").map((record) => record.summary) };`)
    ).result,
  ).toEqual({
    reason: "page_mismatch",
    closed: false,
    report: ['optionalScreens: kept "total" during waitForValues: it holds what the step reads or acts on'],
  });
});

test("a screen that opens again after its limit fails the wait it holds as optional_screen_loop", async ({ page }) => {
  const answer = await flow(
    page,
    { survey: "receipt", reopens: true },
    placeOrder(`
      const screens = await optionalScreens([{ name: "survey", screen: page.getByRole("dialog", { name: "Tell us how we did" }),
        close: page.getByRole("button", { name: "Close survey" }), limit: 2 }]);`),
  );
  expect(answer.reason).toBe("optional_screen_loop");
  expect(answer.message).toBe('optional_screen_loop: "survey" showed again after 2 closes, its limit');
  expect(answer.clicked.filter((id) => id === "survey-close")).toHaveLength(2);
});

test("a screen declared as a function of the page is closed on a tab the flow opens later", async ({ page }) => {
  await page.setContent(`<a href="#">Home</a>`);
  const answer = await call(page, `
    await optionalScreens([{ name: "survey", screen: (p) => p.getByRole("dialog", { name: "Tell us how we did" }),
      close: (p) => p.getByRole("button", { name: "Close survey" }) }]);
    const tab = await page.context().newPage();
    await tab.setContent(\`
      <button type="button" id="next">Next</button>
      <div role="dialog" aria-label="Tell us how we did" id="survey" style="position: fixed; inset: 0; background: white">
        <button type="button" aria-label="Close survey" onclick="this.parentElement.hidden = true">×</button>
      </div>
      <script>window.next = 0; document.getElementById("next").onclick = () => (window.next += 1);</script>\`);
    await tab.locator("#next").click({ timeout: 2000 });
    const next = await tab.evaluate(() => window.next);
    await tab.close();
    return next;`);
  expect(answer).toEqual({ result: 1 });
});

test("the known consent banners are declined, never accepted", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div id="onetrust-banner-sdk" style="position: fixed; inset: 0; background: white">
      <button type="button" id="onetrust-accept-btn-handler">Accept All Cookies</button>
      <button type="button" id="onetrust-reject-all-handler">Reject All</button>
    </div>
    <script>
      window.clicked = [];
      for (const id of ["onetrust-accept-btn-handler", "onetrust-reject-all-handler"])
        document.getElementById(id).onclick = () => {
          window.clicked.push(id);
          document.getElementById("onetrust-banner-sdk").hidden = true;
        };
      document.getElementById("next").onclick = () => window.clicked.push("next");
    </script>`);
  const answer = await call(page, `
    await optionalScreens([]);
    await page.locator("#next").click({ timeout: 2000 });
    return page.evaluate(() => window.clicked);`);
  expect(answer).toEqual({ result: ["onetrust-reject-all-handler", "next"] });
});

test("optionalScreens and a wait's dismiss refuse what is not a locator", async ({ page }) => {
  await page.setContent(`<p id="total">$120</p>`);
  const refused = async (body: string) => (await call(page, `try { ${body} } catch (error) { return error.message; }`)).result;
  expect(await refused(`await optionalScreens([{ name: "offer", screen: "#offer", close: page.locator("#no") }]);`)).toBe(
    'optionalScreens "offer" needs its screen as a Playwright locator or a function of the page',
  );
  expect(await refused(`await optionalScreens([{ screen: page.locator("#offer"), close: page.locator("#no") }]);`)).toBe(
    "optionalScreens screen 1 needs a name",
  );
  expect(await refused(`await waitForValues({ total: page.locator("#total") }, { dismiss: "#no" });`)).toBe(
    "waitForValues's dismiss takes the close or decline controls' Playwright locators",
  );
});
