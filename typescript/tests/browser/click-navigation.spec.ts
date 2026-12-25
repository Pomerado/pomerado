import { expect, test, type Page } from "@playwright/test";
import { Either, Schema } from "effect";
import { defineOperation } from "../../src/runtime/operation.js";
import { runExample } from "./authoring-fixture.js";

const origin = "https://apply.example.test";

// A tool clicks a link whose next page takes 1.5 s to start answering, with a 500 ms click
// timeout. Playwright clicks, then times out waiting for that page. The runtime counts the click
// as done once the page commits, so the run succeeds on the new page.
const openCourses = defineOperation(
  { input: Schema.Struct({ link: Schema.String }), output: Schema.String },
  async ({ kernel, sessionId, input, errors }) => {
    const answer = await kernel.browsers.playwright.execute(sessionId, {
      timeout_sec: 10,
      code: `await page.getByRole("link", { name: ${JSON.stringify(input.link)}, exact: true }).click({ timeout: 500 });
        return await page.getByRole("heading").textContent({ timeout: 500 });`,
    });
    if (!answer.success)
      throw new errors.OperationFailure(String(answer.error), { stderr: answer.stderr });
    return String(answer.result);
  },
);

// The second link also changes the URL in place as it is clicked, which is no page load.
for (const link of ["Add course", "Save draft and add course"])
  test(`a click on "${link}" whose only timeout is its slow next page counts as done`, async ({
    page,
  }) => {
    await page.context().route(`${origin}/**`, async (route) => {
      if (new URL(route.request().url()).pathname === "/courses") {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return route.fulfill({ contentType: "text/html", body: "<h1>Courses</h1>" });
      }
      return route.fulfill({
        contentType: "text/html",
        body: `<a href="/courses">Add course</a>
          <a href="/courses" onclick="history.replaceState(null, '', '/draft')">Save draft and add course</a>`,
      });
    });
    await page.goto(`${origin}/`);
    const run = await runExample(page, openCourses, { link }, { siteOrigin: origin });
    expect(run.result).toEqual(Either.right("Courses"));
  });

// A tool clicks a button with a 500 ms click timeout. On "/", the site's loading overlay covers
// the button until its request answers 1.5 s after the page opens: the runtime clicks again while
// the page answers and the overlay goes. On "/offer", a pop-up covers it for good: the click ends
// naming the pop-up.
const deliver = defineOperation(
  { input: Schema.Struct({}), output: Schema.String },
  async ({ kernel, sessionId, errors }) => {
    const answer = await kernel.browsers.playwright.execute(sessionId, {
      timeout_sec: 20,
      code: `await page.getByRole("button", { name: "Deliver here" }).click({ timeout: 500 });
        return await page.getByRole("heading").textContent({ timeout: 500 });`,
    });
    if (!answer.success)
      throw new errors.OperationFailure(String(answer.error), { stderr: answer.stderr });
    return String(answer.result);
  },
);

const covered = async (page: Page, path: string) => {
  await page.context().route(`${origin}/**`, async (route) => {
    const at = new URL(route.request().url()).pathname;
    if (at === "/slow") {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return route.fulfill({ body: "{}" });
    }
    const cover =
      at === "/offer"
        ? `<div id="offer" role="dialog" style="position:fixed;inset:0">Get 10% off</div>`
        : `<div id="spinner" style="position:fixed;inset:0"></div>
          <script>fetch("/slow").then(() => document.getElementById("spinner").remove())</script>`;
    return route.fulfill({
      contentType: "text/html",
      body: `<h1>Address</h1>
        <button onclick="document.querySelector('h1').textContent = 'Delivered'">Deliver here</button>
        ${cover}`,
    });
  });
  await page.goto(`${origin}${path}`);
  return runExample(page, deliver, {}, { siteOrigin: origin, deadlineMs: 30_000 });
};

test("a click a loading overlay covers until the page answers lands once it clears", async ({
  page,
}) => {
  expect((await covered(page, "/")).result).toEqual(Either.right("Delivered"));
});

test("a click a pop-up covers for good ends naming the pop-up", async ({ page }) => {
  expect((await covered(page, "/offer")).result).toMatchObject({
    _tag: "Left",
    left: { message: expect.stringContaining('. Covered by <div id="offer" role="dialog">') },
  });
});
