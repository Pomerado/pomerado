import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { waitCode } from "../../src/browser/wait.js";
import { makeLocalKernel } from "../../src/testing/local-kernel.js";

// The set of optional screens a call declares (`optionalScreens`), run as a Kernel call body runs
// it (`page` in scope) on local pages. Chromium must render them: what covers a control and what
// shows are what the runtime reads. No pop-up opens on a clock: each opens when the flow reaches a
// point, so every order and point is covered without waiting, and each test ends in under 3 s. Only
// the survey that keeps opening again comes back a moment after each close, and a dialog no screen
// names must stand 10 s before its one try.
const call = async (page: Page, body: string, before = "", seconds = 10) => {
  const answer = await makeLocalKernel(page).browsers.playwright.execute("session-1", {
    timeout_sec: seconds,
    code: `${before}\n${waitCode}\n${recordsCode}\n${body}`,
  });
  return answer.success ? { result: answer.result } : { error: String(answer.error) };
};

// The set's records in waitReport(), without their sentences.
const recordsCode = `
  const screenRecords = () => waitReport().filter((record) => record.wait === "optionalScreens")
    .map(({ outcome, reason, screen, where }) => ({ outcome, ...(reason === undefined ? {} : { reason }), screen, where }));`;

interface ScreenRecord {
  readonly outcome: string;
  readonly reason?: string;
  readonly screen: string;
  readonly where: string;
}

const result = async <T,>(page: Page, body: string, before = "", seconds = 10) => {
  const answer = await call(page, body, before, seconds);
  if (answer.error !== undefined) throw new Error(answer.error);
  return answer.result as T;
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
  const done = async () => ({ clicked: await page.evaluate(() => window.clicked), records: screenRecords() });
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
  readonly records: readonly ScreenRecord[];
}

const flow = async (page: Page, plan: Plan, body = placeOrder()) => {
  await page.setContent(shop(plan));
  return result<FlowAnswer>(page, body);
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
    expect(answer.records.filter((record) => record.outcome === "closed").map((record) => record.screen).sort()).toEqual(
      [...(plan.offer === undefined ? [] : ["offer"]), ...(plan.survey === undefined ? [] : ["survey"])].sort(),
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
      records: screenRecords(),
    };`);
  expect(answer).toMatchObject({ reason: "page_mismatch", held: "held", open: true });
  expect(answer.clicked).toEqual(["offer-decline", "go", "room", "place"]);
  expect(answer.records).toEqual([
    { outcome: "closed", screen: "any dialog", where: "before an action" },
    // The refusal settles the page for the wait and the check after it, since it holds for any step.
    { outcome: "refused", reason: "decision", screen: "any dialog", where: "before an action" },
  ]);
});

// A dialog over a "Next" button with one control, for the name checks: a click of Next closes the
// dialog through that control first when its name may be clicked. One that may not is read by a
// short wait, which records the refusal without waiting out a click's timeout.
const covering = (control: string) => `
  <button type="button" id="next">Next</button>
  <div role="dialog" aria-label="Notice" style="position: fixed; inset: 0; background: white">${control}</div>
  <script>
    window.clicked = [];
    document.getElementById("next").onclick = () => window.clicked.push("next");
    document.getElementById("close").onclick = (event) => {
      window.clicked.push("close");
      event.currentTarget.parentElement.hidden = true;
    };
  </script>`;

const nameCheck = async (page: Page, control: string, closes: boolean) => {
  await page.setContent(covering(control));
  const step = closes
    ? `await page.locator("#next").click({ timeout: 2000 })`
    : `await waitForValues({ next: page.locator("#absent") }, { noProgressMs: 200 }).catch(() => undefined);`;
  return result<{ readonly clicked: readonly string[]; readonly records: readonly ScreenRecord[] }>(page, `
    await optionalScreens([{ name: "notice", screen: page.getByRole("dialog"), close: page.locator("#close") }]);
    ${step}
    return { clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`);
};

test("a close control that closes or declines in any of the languages read is clicked", async ({ page }) => {
  for (const name of ["No thanks", "Nein, danke", "Ahora no", "Fermer", "Chiudi", "Agora não", "Niet nu", "Schließen",
    "Continue without accepting", "Weiter ohne Akzeptieren"]) {
    const answer = await nameCheck(page, `<button type="button" id="close">${name}</button>`, true);
    expect({ name, ...answer }).toEqual({
      name,
      clicked: ["close", "next"],
      records: [{ outcome: "closed", screen: "notice", where: "before an action" }],
    });
  }
  const glyph = await nameCheck(page, `<button type="button" id="close">×</button>`, true);
  expect(glyph.clicked).toEqual(["close", "next"]);
  const labelled = await nameCheck(page, `<button type="button" id="close" aria-label="Close"><svg width="10" height="10"></svg></button>`, true);
  expect(labelled.clicked).toEqual(["close", "next"]);
});

test("a close control whose name accepts, acts or says nothing is never clicked", async ({ page }) => {
  for (const [control, reason] of [
    [`<button type="button" id="close">Akzeptieren</button>`, "not_a_decline"],
    [`<button type="button" id="close">Bestätigen</button>`, "not_a_decline"],
    [`<button type="button" id="close">Aceptar</button>`, "not_a_decline"],
    [`<button type="button" id="close">Weiter</button>`, "not_a_decline"],
    [`<button type="button" id="close">Got it</button>`, "not_a_decline"],
    [`<button type="button" id="close">Cancel</button>`, "not_a_decline"],
    [`<button type="button" id="close">No, empty my cart</button>`, "acts"],
    [`<button type="button" id="close">Close and accept</button>`, "acts"],
    [`<button type="button" id="close">Continue without protection and pay</button>`, "acts"],
    [`<button type="button" id="close"><svg width="10" height="10"></svg></button>`, "no_name"],
  ] as const) {
    const answer = await nameCheck(page, control, false);
    expect({ control, ...answer }).toEqual({
      control,
      clicked: [],
      records: [{ outcome: "refused", reason, screen: "notice", where: "during waitForValues" }],
    });
  }
});

test("a screen that asks for a decision in another language is never closed", async ({ page }) => {
  const answer = await nameCheck(page, `
    <p>Bestellung aufgeben?</p><button type="button">Jetzt kaufen</button><button type="button" id="close">Nicht jetzt</button>`, false);
  expect(answer).toEqual({
    clicked: [],
    records: [{ outcome: "refused", reason: "decision", screen: "notice", where: "during waitForValues" }],
  });
});

test("a close locator that also matches a decision control never hides that decision", async ({ page }) => {
  await page.setContent(covering(`
    <button type="button" id="close">No thanks</button><button type="button" class="close">Place order</button>`));
  const answer = await result(page, `
    await optionalScreens([{ name: "notice", screen: page.getByRole("dialog"), close: page.locator("#close, .close") }]);
    await waitForValues({ next: page.locator("#absent") }, { noProgressMs: 200 }).catch(() => undefined);
    return { clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`);
  expect(answer).toEqual({
    clicked: [],
    records: [{ outcome: "refused", reason: "decision", screen: "notice", where: "during waitForValues" }],
  });
});

test("a screen holding the control a wait's action clicks stays until that action has run", async ({ page }) => {
  await page.setContent(`
    <p id="added" hidden>Protection added</p>
    <div role="dialog" aria-label="Add protection?" style="position: fixed; inset: 0; background: white">
      <button type="button" id="add">Add protection</button><button type="button" id="no">No thanks</button>
    </div>
    <script>
      window.clicked = [];
      for (const id of ["add", "no"])
        document.getElementById(id).onclick = () => {
          window.clicked.push(id);
          document.querySelector("[role=dialog]").hidden = true;
          if (id === "add") document.getElementById("added").hidden = false;
        };
    </script>`);
  expect(
    await result(page, `
      await optionalScreens([{ name: "protection offer", screen: page.getByRole("dialog", { name: "Add protection?" }),
        close: page.getByRole("button", { name: "No thanks" }) }]);
      const add = page.locator("#add");
      await waitForReady(add);
      await waitForOutcome({ added: page.locator("#added") }, { action: () => add.click({ timeout: 2000 }) });
      return { clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`),
  ).toEqual({
    clicked: ["add"],
    records: [{ outcome: "kept", reason: "holds", screen: "protection offer", where: "before an action" }],
  });
});

test("a screen a later optionalScreens declares is closed though an earlier look saw it", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="other" style="position: fixed; top: 0; left: 0">Other</button>
    <button type="button" id="next" style="position: fixed; bottom: 0; right: 0">Next</button>
    <div role="dialog" aria-label="Chat with us" style="position: fixed; bottom: 0; right: 0; width: 300px; height: 200px; background: white">
      <button type="button" id="close-chat" aria-label="Close chat">×</button></div>
    <script>
      window.clicked = [];
      for (const id of ["other", "next", "close-chat"])
        document.getElementById(id).onclick = (event) => {
          window.clicked.push(id);
          if (id === "close-chat") event.currentTarget.parentElement.hidden = true;
        };
    </script>`);
  expect(
    await result(page, `
      ${surveySet}
      // The look before this click finds the chat but no declared screen.
      await page.locator("#other").click({ timeout: 2000 });
      await optionalScreens([{ name: "chat", screen: page.getByRole("dialog", { name: "Chat with us" }),
        close: page.getByRole("button", { name: "Close chat" }) }]);
      const next = await page.locator("#next").click({ timeout: 2000 }).then(() => "clicked", () => "held");
      return { next, clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`),
  ).toEqual({
    next: "clicked",
    clicked: ["other", "close-chat", "next"],
    records: [{ outcome: "closed", screen: "chat", where: "before an action" }],
  });
});

test("a screen that opens after an action's look is closed before a plain check reads the page", async ({ page }) => {
  // The search's click opens a sign-up dialog that hides the page from role lookups, as a modal
  // does, so a count or a visibility check of a result reads nothing while it shows.
  for (const check of ["count()", "isVisible()"]) {
    await page.setContent(`
      <main><button type="button" id="go">Search</button><a href="#tour" hidden>Garden tour</a></main>
      <div role="dialog" aria-label="Sign up for deals" style="position: fixed; inset: 0; background: white" hidden>
        <button type="button" id="no">No thanks</button></div>
      <script>
        document.getElementById("go").onclick = () => {
          document.querySelector("main a").hidden = false;
          document.querySelector("[role=dialog]").hidden = false;
          document.querySelector("main").setAttribute("aria-hidden", "true");
        };
        document.getElementById("no").onclick = () => {
          document.querySelector("[role=dialog]").hidden = true;
          document.querySelector("main").removeAttribute("aria-hidden");
        };
      </script>`);
    expect(
      await result(page, `
        await optionalScreens([{ name: "sign-up", screen: page.getByRole("dialog", { name: "Sign up for deals" }),
          close: page.getByRole("button", { name: "No thanks" }) }]);
        await page.locator("#go").click({ timeout: 2000 });
        return { seen: await page.getByRole("link", { name: "Garden tour" }).${check}, records: screenRecords() };`),
    ).toEqual({
      seen: check === "count()" ? 1 : true,
      records: [{ outcome: "closed", screen: "sign-up", where: "before a page check" }],
    });
  }
});

test("a plain check of a declared screen itself keeps it", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="add">Add to cart</button>
    <div role="dialog" aria-label="Added to cart" style="position: fixed; inset: 0; background: white" hidden>
      <button type="button" id="close">Close</button></div>
    <script>
      document.getElementById("add").onclick = () => (document.querySelector("[role=dialog]").hidden = false);
      document.getElementById("close").onclick = () => (document.querySelector("[role=dialog]").hidden = true);
    </script>`);
  expect(
    await result(page, `
      const added = page.getByRole("dialog", { name: "Added to cart" });
      await optionalScreens([{ name: "added", screen: added, close: page.getByRole("button", { name: "Close" }) }]);
      await page.locator("#add").click({ timeout: 2000 });
      return { shows: await added.isVisible(), records: screenRecords() };`),
  ).toEqual({ shows: true, records: [{ outcome: "kept", reason: "holds", screen: "added", where: "before a page check" }] });
});

test("a screen another one covered is closed once the cover goes", async ({ page }) => {
  // A promotion under an order's confirmation: the confirmation is refused and covers the
  // promotion's control, until the flow places the order itself and the confirmation leaves.
  await page.setContent(`
    <p id="number" hidden>Order 4821</p>
    <div role="dialog" aria-label="Get 10% off" style="position: fixed; inset: 0; background: white">
      <button type="button" id="promo-no">No thanks</button></div>
    <div role="dialog" aria-label="Place order?" style="position: fixed; inset: 0; background: white">
      <button type="button" id="confirm-close" aria-label="Close">×</button><button type="button" id="place">Place order</button></div>
    <script>
      window.clicked = [];
      window.shown = () => {
        if (document.querySelectorAll("[role=dialog]:not([hidden])").length === 0) document.getElementById("number").hidden = false;
      };
      document.getElementById("promo-no").onclick = (event) => {
        window.clicked.push("promo-no");
        event.currentTarget.parentElement.hidden = true;
        window.shown();
      };
      document.getElementById("place").onclick = (event) => {
        window.clicked.push("place");
        event.currentTarget.parentElement.remove();
        window.shown();
      };
    </script>`);
  expect(
    await result(page, `
      await optionalScreens([
        { name: "promotion", screen: page.getByRole("dialog", { name: "Get 10% off" }), close: page.getByRole("button", { name: "No thanks" }) },
        { name: "confirmation", screen: page.getByRole("dialog", { name: "Place order?" }), close: page.getByRole("button", { name: "Close" }) },
      ]);
      await page.getByRole("button", { name: "Place order" }).click({ timeout: 2000 });
      const { values } = await waitForValues({ number: page.locator("#number") }, { noProgressMs: 300 });
      return { values, clicked: await page.evaluate(() => window.clicked) };`),
  ).toEqual({ values: { number: "Order 4821" }, clicked: ["place", "promo-no"] });
});

test("a screen refused for matching twice is closed once the other match goes", async ({ page }) => {
  // The promotion's recognizer also matches the order's review panel, so the look before the click
  // refuses it as ambiguous, until the flow places the order and the panel leaves.
  await page.setContent(`
    <p id="number" hidden>Order 4821</p>
    <div class="modal" role="dialog" aria-label="Get 10% off" style="position: fixed; right: 0; bottom: 0; width: 240px; height: 120px; background: white">
      <button type="button" id="promo-no">No thanks</button></div>
    <div class="modal" role="dialog" aria-label="Review order" style="position: fixed; left: 0; top: 0; width: 240px; height: 120px; background: white">
      <button type="button" id="place">Place order</button></div>
    <script>
      window.clicked = [];
      window.shown = () => {
        if (document.querySelectorAll(".modal:not([hidden])").length === 0) document.getElementById("number").hidden = false;
      };
      document.getElementById("promo-no").onclick = (event) => {
        window.clicked.push("promo-no");
        event.currentTarget.parentElement.hidden = true;
        window.shown();
      };
      document.getElementById("place").onclick = (event) => {
        window.clicked.push("place");
        event.currentTarget.parentElement.remove();
        window.shown();
      };
    </script>`);
  expect(
    await result(page, `
      await optionalScreens([
        { name: "promotion", screen: page.locator(".modal"), close: page.getByRole("button", { name: "No thanks" }) },
      ]);
      await page.getByRole("button", { name: "Place order" }).click({ timeout: 2000 });
      const { values } = await waitForValues({ number: page.locator("#number") }, { noProgressMs: 300 });
      return { values, clicked: await page.evaluate(() => window.clicked) };`),
  ).toEqual({ values: { number: "Order 4821" }, clicked: ["place", "promo-no"] });
});

test("a check made beside an action closes a screen once", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div role="dialog" aria-label="Sign up for deals" style="position: fixed; inset: 0; background: white">
      <button type="button" id="no">No thanks</button></div>
    <script>
      window.closes = 0;
      document.getElementById("no").onclick = (event) => {
        window.closes += 1;
        event.currentTarget.parentElement.hidden = true;
      };
    </script>`);
  expect(
    await result(page, `
      await optionalScreens([{ name: "sign-up", screen: page.getByRole("dialog", { name: "Sign up for deals" }),
        close: page.getByRole("button", { name: "No thanks" }) }]);
      await Promise.all([page.locator("#next").click({ timeout: 2000 }), page.locator("#next").count()]);
      return { closes: await page.evaluate(() => window.closes), closed: screenRecords().filter((record) => record.outcome === "closed").length };`),
  ).toEqual({ closes: 1, closed: 1 });
});

test("an overlay no declared screen and no consent platform names is never clicked", async ({ page }) => {
  // A dialog the set does not declare, and a notice with a consent platform's class but outside that
  // platform's own banner, each over the button.
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div role="dialog" aria-label="Store hours" style="position: fixed; inset: 0 50% 0 0; background: white">
      <button type="button" id="hours">Close</button></div>
    <div class="cookie-notice" style="position: fixed; inset: 0 0 0 50%; background: white">
      <button type="button" class="cn-decline">Decline</button></div>
    <script>
      window.clicked = [];
      for (const each of document.querySelectorAll("button")) each.onclick = () => window.clicked.push(each.id || each.className);
    </script>`);
  expect(
    await result(page, `
      ${surveySet}
      const next = await page.locator("#next").click({ timeout: 500 }).then(() => "clicked", () => "held");
      return { next, clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`),
  ).toEqual({ next: "held", clicked: [], records: [] });
});

// A site's tip over a composer, which shows its audience control only once the tip is acknowledged.
// No screen the call declares names it.
const tip = (inside: string, text = "Preview your video on your phone") => `
  <div id="tip" role="alertdialog" style="position: fixed; inset: 0; background: white">
    <p>${text}</p>${inside}</div>
  <button type="button" id="audience" hidden>Everyone</button>
  <script>
    window.clicked = [];
    for (const each of document.querySelectorAll("#tip button")) each.onclick = () => {
      window.clicked.push(each.id);
      document.getElementById("tip").hidden = true;
      document.getElementById("audience").hidden = false;
    };
  </script>`;
const declaredOther = `
  await optionalScreens([{ name: "automatic checks", screen: page.getByRole("dialog", { name: "Turn on automatic checks?" }),
    close: page.getByRole("button", { name: "Cancel", exact: true }) }]);`;
const waitBehindTip = `
  ${declaredOther}
  const audience = await page.locator("#audience").waitFor({ timeout: 11_500 }).then(() => "shown", () => "timed out");
  return { audience, clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`;

test("a dialog that keeps a wait from ending is closed once through its lone acknowledgement", async ({ page }) => {
  await page.setContent(tip(`<button type="button" id="got-it">Got it</button>`));
  expect(await result(page, waitBehindTip, "", 20)).toEqual({
    audience: "shown",
    clicked: ["got-it"],
    records: [{ outcome: "closed", screen: "unnamed overlay", where: "before an action" }],
  });
});

test("a tip the tool presses itself after waiting on something else is left to the tool", async ({ page }) => {
  await page.setContent(tip(`<button type="button" id="got-it">Got it</button>`));
  expect(await result(page, `
    ${declaredOther}
    await page.locator("#upload-done").waitFor({ timeout: 6000 }).catch(() => undefined);
    await page.getByRole("alertdialog").waitFor({ timeout: 2000 });
    await page.getByRole("button", { name: "Got it" }).click({ timeout: 2000 });
    return { clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`)).toEqual({ clicked: ["got-it"], records: [] });
});

const neverPressed: readonly (readonly [string, string, string, string?])[] = [
  ["a choice", `<button type="button" id="accept">Accept</button><button type="button" id="decline">Decline</button>`, "choice"],
  ["a lone decline", `<button type="button" id="decline">Decline</button>`, "choice"],
  ["an acknowledgement that acts", `<button type="button" id="ok">OK, publish</button>`, "choice"],
  ["a choice of options", `<div role="radio" aria-checked="true">Standard</div><div role="radio">Express</div><button type="button" id="ok">OK</button>`, "form"],
  ["a terms notice", `<button type="button" id="ok">OK</button>`, "consent", "By continuing you agree to our updated Terms of Service"],
];
for (const [what, inside, reason, text] of neverPressed)
  test(`a dialog that keeps a wait from ending is never clicked when it offers ${what}`, async ({ page }) => {
    await page.setContent(tip(inside, text));
    expect(await result(page, waitBehindTip, "", 20)).toEqual({
      audience: "timed out",
      clicked: [],
      records: [{ outcome: "refused", reason, screen: "unnamed overlay", where: "before an action" }],
    });
  });

test("a busy dialog is never clicked, however long it stands", async ({ page }) => {
  await page.setContent(tip(`<div role="progressbar"></div><button type="button" id="close">Close</button>`, "Processing your transfer"));
  expect(await result(page, waitBehindTip, "", 20)).toEqual({ audience: "timed out", clicked: [], records: [] });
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
      return { reason: error.reason, records: screenRecords() };
    }`;
  expect((await call(page, read("offer"))).result).toEqual({
    reason: "page_mismatch",
    records: [{ outcome: "refused", reason: "not_a_decline", screen: "offer", where: "during waitForValues" }],
  });
  await page.evaluate(() => {
    document.getElementById("offer")!.hidden = true;
    document.getElementById("promo")!.hidden = false;
  });
  expect((await call(page, read("promo"))).result).toEqual({
    reason: "page_mismatch",
    records: [{ outcome: "refused", reason: "submits", screen: "promo", where: "during waitForValues" }],
  });
});

test("a close control that would submit a form through what it wraps or labels is never clicked", async ({ page }) => {
  // A declared close locator naming a wrapper around a form's submit button, and a consent
  // platform's reject id on a label for a submit button outside the banner.
  const cases = [
    {
      html: `<form role="dialog" aria-label="Get 10% off" style="position: fixed; inset: 0; background: white">
        <input type="email" aria-label="Email"><span class="no"><button>No thanks</button></span></form>`,
      set: `await optionalScreens([{ name: "promo", screen: page.getByRole("dialog", { name: "Get 10% off" }), close: page.locator(".no") }]);`,
      record: { outcome: "refused", reason: "submits", screen: "promo", where: "during waitForValues" },
    },
    {
      html: `<form id="order"><button id="buy">Buy now</button></form>
        <div id="onetrust-banner-sdk" style="position: fixed; inset: 0; background: white">
          <label id="onetrust-reject-all-handler" for="buy">Continue</label></div>`,
      set: `await optionalScreens([]);`,
      record: { outcome: "refused", reason: "submits", screen: "consent banner (OneTrust)", where: "during waitForValues" },
    },
    // A close control inside a submit button, and buttons whose type is not one a button takes,
    // which submit as a button with no type does.
    ...[
      `<button><span class="no" aria-label="Close">×</span></button>`,
      `<button type="close" class="no">No thanks</button>`,
      `<button type="submit " class="no">No thanks</button>`,
    ].map((control) => ({
      html: `<form role="dialog" aria-label="Get 10% off" style="position: fixed; inset: 0; background: white">
        <input type="email" aria-label="Email">${control}</form>`,
      set: `await optionalScreens([{ name: "promo", screen: page.getByRole("dialog", { name: "Get 10% off" }), close: page.locator(".no") }]);`,
      record: { outcome: "refused", reason: "submits", screen: "promo", where: "during waitForValues" },
    })),
  ];
  for (const { html, set, record } of cases) {
    await page.goto("about:blank");
    await page.setContent(`${html}
      <script>window.submitted = 0; document.addEventListener("submit", (event) => { event.preventDefault(); window.submitted += 1; });</script>`);
    expect(
      await result(page, `
        ${set}
        await waitForValues({ total: page.locator("#absent") }, { noProgressMs: 300 }).catch(() => undefined);
        return { submitted: await page.evaluate(() => window.submitted), records: screenRecords() };`),
    ).toEqual({ submitted: 0, records: [record] });
  }
});

test("a close control is judged by its visible name as well as its label", async ({ page }) => {
  for (const [control, reason] of [
    // What aria-labelledby names is the label, before aria-label.
    [`<button type="button" id="close" aria-label="Close" aria-labelledby="named">×</button><span id="named">Place order</span>`, "not_a_decline"],
    [`<button type="button" id="close" aria-label="Close">Place order</button>`, "not_a_decline"],
    [`<button type="button" id="close" aria-label="Close">Close and pay</button>`, "acts"],
  ] as const) {
    const answer = await nameCheck(page, control, false);
    expect({ control, ...answer }).toEqual({
      control,
      clicked: [],
      records: [{ outcome: "refused", reason, screen: "notice", where: "during waitForValues" }],
    });
  }
});

test("a record names a control's kind, never a role the page made up", async ({ page }) => {
  await page.setContent(covering(`<span role="customer jane at main street" id="close" aria-label="Close" tabindex="0">×</span>`));
  expect(
    await result(page, `
      await optionalScreens([{ name: "notice", screen: page.getByRole("dialog"), close: page.locator("#close") }]);
      await page.locator("#next").click({ timeout: 2000 });
      return waitReport().filter((record) => record.wait === "optionalScreens").map((record) => record.summary);`),
  ).toEqual(['optionalScreens: closed "notice" before an action: through its close control (span)']);
});

test("a recognizer for part of a dialog still sees the decision elsewhere in it", async ({ page }) => {
  await page.setContent(`
    <div role="dialog" aria-label="Place order?" style="position: fixed; inset: 0; background: white">
      <div class="head"><h2>Review your order</h2><button type="button" id="close" aria-label="Close">×</button></div>
      <button type="button">Place order</button>
    </div>
    <script>window.clicked = []; document.getElementById("close").onclick = () => window.clicked.push("close");</script>`);
  expect(
    await result(page, `
      await optionalScreens([{ name: "header", screen: page.locator(".head"), close: page.locator("#close") }]);
      await waitForValues({ total: page.locator("#absent") }, { noProgressMs: 300 }).catch(() => undefined);
      return {
        clicked: await page.evaluate(() => window.clicked),
        records: screenRecords(),
        // The record names the kind of decision, never the page's own text.
        summaries: waitReport().filter((record) => record.wait === "optionalScreens").map((record) => record.summary),
      };`),
  ).toEqual({
    clicked: [],
    records: [{ outcome: "refused", reason: "decision", screen: "header", where: "during waitForValues" }],
    summaries: ['optionalScreens: refused "header" during waitForValues: it asks for a decision (place)'],
  });
});

test("a screen that holds a value the wait reads, or the control waitForReady waited for, is kept", async ({ page }) => {
  await page.setContent(`
    <div role="dialog" aria-label="Your total" style="position: fixed; inset: 0">
      <p id="total">$120</p><button type="button" id="use">Use this total</button>
      <button type="button" id="close" aria-label="Close">×</button>
    </div>
    <script>
      window.clicked = [];
      for (const id of ["use", "close"]) document.getElementById(id).onclick = () => window.clicked.push(id);
    </script>`);
  expect(
    await result(page, `
      await optionalScreens([{ name: "total", screen: page.getByRole("dialog"), close: page.getByRole("button", { name: "Close" }) }]);
      let reason;
      try {
        await waitForValues({ total: page.locator("#total"), fee: page.locator("#fee") }, { noProgressMs: 300 });
      } catch (error) {
        reason = error.reason;
      }
      await waitForReady(page.locator("#use"));
      await page.locator("#use").click();
      return { reason, clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`),
  ).toEqual({
    reason: "page_mismatch",
    clicked: ["use"],
    records: [
      { outcome: "kept", reason: "holds", screen: "total", where: "during waitForValues" },
      { outcome: "kept", reason: "holds", screen: "total", where: "before an action" },
    ],
  });
});

test("a recognizer that matches more than one visible screen closes none", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div role="dialog" aria-label="Offer" style="position: fixed; inset: 0 50% 0 0"><button type="button">No thanks</button></div>
    <div role="dialog" aria-label="Survey" style="position: fixed; inset: 0 0 0 50%"><button type="button">No thanks</button></div>`);
  expect(
    await result(page, `
      await optionalScreens([{ name: "dialog", screen: page.getByRole("dialog"), close: page.getByRole("button", { name: "No thanks" }) }]);
      const next = await page.locator("#next").click({ timeout: 500 }).then(() => "clicked", () => "held");
      return { next, records: screenRecords() };`),
  ).toEqual({ next: "held", records: [{ outcome: "refused", reason: "ambiguous", screen: "dialog", where: "before an action" }] });
});

test("screens stacked by z-index close top first, whatever their order in the page", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div role="dialog" aria-label="Survey" style="position: fixed; inset: 0; z-index: 20; background: white">
      <button type="button" id="survey">Not now</button></div>
    <div role="dialog" aria-label="Offer" style="position: fixed; inset: 0; z-index: 10; background: white">
      <button type="button" id="offer">No thanks</button></div>
    <script>
      window.clicked = [];
      for (const id of ["next", "survey", "offer"])
        document.getElementById(id).onclick = (event) => {
          window.clicked.push(id);
          if (id !== "next") event.target.parentElement.hidden = true;
        };
    </script>`);
  expect(
    await result(page, `
      await optionalScreens([
        { name: "offer", screen: page.getByRole("dialog", { name: "Offer" }), close: page.locator("#offer") },
        { name: "survey", screen: page.getByRole("dialog", { name: "Survey" }), close: page.locator("#survey") },
      ]);
      await page.locator("#next").click({ timeout: 2000 });
      return page.evaluate(() => window.clicked);`),
  ).toEqual(["survey", "offer", "next"]);
});

// A list and a total that show once a survey covering them is closed.
const behindSurvey = `
  <ul aria-label="Rooms" hidden><li><span class="name">Garden room</span></li></ul>
  <p id="total" hidden>$120</p>
  <button type="button" id="next">Next</button>
  <div role="dialog" aria-label="Tell us how we did" style="position: fixed; inset: 0; background: white">
    <button type="button" id="close" aria-label="Close survey">×</button></div>
  <script>
    document.getElementById("close").onclick = () => {
      document.querySelector("[role=dialog]").hidden = true;
      document.querySelector("ul").hidden = false;
      document.getElementById("total").hidden = false;
    };
  </script>`;
const surveySet = `
  await optionalScreens([{ name: "survey", screen: page.getByRole("dialog", { name: "Tell us how we did" }),
    close: page.getByRole("button", { name: "Close survey" }) }]);`;

test("waitForReady, waitForRows and waitForChange close a declared screen that holds them back", async ({ page }) => {
  for (const [wait, body] of [
    ["waitForReady", `await waitForReady(page.locator("#next"), { noProgressMs: 300 }); return "ready";`],
    ["waitForRows", `const { rows } = await waitForRows(page.getByRole("list", { name: "Rooms" }).getByRole("listitem"),
      { name: ".name" }, { key: ".name", count: 1, noProgressMs: 300 }); return rows.map((row) => row.name);`],
    ["waitForChange", `const { values, changed } = await waitForChange({ total: page.locator("#total") },
      { before: { total: null }, noProgressMs: 300 }); return { values, changed };`],
  ] as const) {
    await page.setContent(behindSurvey);
    const answer = await result<{ readonly read: unknown; readonly records: readonly ScreenRecord[] }>(
      page, `${surveySet} const read = await (async () => { ${body} })(); return { read, records: screenRecords() };`);
    expect(answer.records).toEqual([{ outcome: "closed", screen: "survey", where: "during " + wait }]);
  }
});

test("a declared screen inside an open shadow root is closed when it holds a wait back", async ({ page }) => {
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div id="widget"></div>
    <script>
      const root = document.getElementById("widget").attachShadow({ mode: "open" });
      root.innerHTML = '<div role="dialog" aria-label="Share your feedback" style="position: fixed; inset: 0; background: white">' +
        '<button type="button" id="close" aria-label="Close feedback">×</button></div>';
      root.getElementById("close").onclick = () => (root.querySelector("[role=dialog]").hidden = true);
    </script>`);
  expect(
    await result(page, `
      await optionalScreens([{ name: "feedback", screen: page.getByRole("dialog", { name: "Share your feedback" }),
        close: page.getByRole("button", { name: "Close feedback" }) }]);
      await waitForReady(page.locator("#next"), { noProgressMs: 300 });
      return screenRecords();`),
  ).toEqual([{ outcome: "closed", screen: "feedback", where: "during waitForReady" }]);
});

test("release() stops the set, and a later call that declares none closes nothing", async ({ page }) => {
  await page.setContent(behindSurvey);
  // A click held by the survey times out quickly; one the set clears the way for has time to.
  const next = (ms: number) => `return page.locator("#next").click({ timeout: ${ms} }).then(() => "clicked", () => "held");`;
  const held = next(300);
  const declaredSet = surveySet.replace("await optionalScreens", "const set = await optionalScreens");
  expect(await result(page, `${declaredSet} await set.release(); ${held}`)).toBe("held");
  // The set one call declares stops when the next call's code starts.
  expect(await result(page, `${surveySet} return "declared";`)).toBe("declared");
  expect(await result(page, held)).toBe("held");
  // And a set whose call has ended closes nothing.
  expect(await result(page, `${surveySet} ${held}`, "const __pomeradoCallEnds = Date.now() - 1;")).toBe("held");
  expect(await result(page, `${surveySet} ${next(2000)}`)).toBe("clicked");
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
  expect(answer.records.at(-1)).toEqual({ outcome: "loop", reason: "limit", screen: "survey", where: "during waitForValues" });
});

test("a call's budget of closes ends a screen that keeps opening", async ({ page }) => {
  const answer = await flow(
    page,
    { survey: "receipt", reopens: true },
    placeOrder(`
      const screens = await optionalScreens([{ name: "survey", screen: page.getByRole("dialog", { name: "Tell us how we did" }),
        close: page.getByRole("button", { name: "Close survey" }), limit: 10 }], { budget: 1 });`),
  );
  expect(answer.reason).toBe("optional_screen_loop");
  expect(answer.records.at(-1)).toEqual({ outcome: "loop", reason: "budget", screen: "survey", where: "during waitForValues" });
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

// A consent platform's banner over a button, with its accept and reject controls.
const consent = (reject: string) => `
  <button type="button" id="next">Next</button>
  <div id="onetrust-banner-sdk" style="position: fixed; inset: 0; background: white">
    <button type="button" id="onetrust-accept-btn-handler">Accept All Cookies</button>
    <button type="button" id="onetrust-reject-all-handler">${reject}</button>
  </div>
  <script>
    window.clicked = [];
    for (const id of ["onetrust-accept-btn-handler", "onetrust-reject-all-handler"])
      document.getElementById(id).onclick = () => {
        window.clicked.push(id);
        document.getElementById("onetrust-banner-sdk").hidden = true;
      };
    document.getElementById("next").onclick = () => window.clicked.push("next");
  </script>`;

test("the known consent banners are declined, never accepted", async ({ page }) => {
  const run = (ms: number) => `
    await optionalScreens([]);
    await page.locator("#next").click({ timeout: ${ms} }).catch(() => undefined);
    return { clicked: await page.evaluate(() => window.clicked), records: screenRecords() };`;
  await page.setContent(consent("Reject All"));
  expect(await result(page, run(2000))).toEqual({
    clicked: ["onetrust-reject-all-handler", "next"],
    records: [{ outcome: "closed", screen: "consent banner (OneTrust)", where: "before an action" }],
  });
  // A control at the reject control's place that reads as accepting, or as deciding something, is
  // never clicked.
  for (const [name, reason] of [["Allow all", "accepts"], ["Place order", "acts"]] as const) {
    await page.setContent(consent(name));
    expect({ name, ...(await result<object>(page, run(500))) }).toEqual({
      name,
      clicked: [],
      records: [{ outcome: "refused", reason, screen: "consent banner (OneTrust)", where: "before an action" }],
    });
  }
  // A platform whose banner has a class and no id is found as well.
  await page.setContent(`
    <button type="button" id="next">Next</button>
    <div><div class="cky-consent-container cky-box-bottom" style="position: fixed; inset: 0; background: white">
      <button type="button" class="cky-btn-accept">Accept All</button><button type="button" class="cky-btn-reject">Reject All</button>
    </div></div>
    <script>
      window.clicked = [];
      document.querySelector(".cky-btn-reject").onclick = () => {
        window.clicked.push("reject");
        document.querySelector(".cky-consent-container").hidden = true;
      };
      document.getElementById("next").onclick = () => window.clicked.push("next");
    </script>`);
  expect(await result(page, run(2000))).toEqual({
    clicked: ["reject", "next"],
    records: [{ outcome: "closed", screen: "consent banner (CookieYes)", where: "before an action" }],
  });
  // One that goes on without accepting, in any of the languages read, is the reject control.
  for (const name of ["Continuer sans accepter", "Continuar sin aceptar", "Continuar sem aceitar"]) {
    await page.setContent(consent(name));
    expect({ name, ...(await result<object>(page, run(2000))) }).toEqual({
      name,
      clicked: ["onetrust-reject-all-handler", "next"],
      records: [{ outcome: "closed", screen: "consent banner (OneTrust)", where: "before an action" }],
    });
  }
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
