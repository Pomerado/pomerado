import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callerValuePicks } from "../../src/mint/caller-value-pick.js";

/** A synthetic fare search: `before` runs in the handler, then the Playwright code `choose`. */
const fareSearch = (choose: string, before = "") => `// Fares — a synthetic travel search.
import { Schema } from "effect";
import { defineOperation, pickerCode, waitCode } from "pomerado/browser";

export default defineOperation(
  {
    name: "search_fares",
    input: Schema.Struct({ cabin: Schema.String, origin: Schema.String }),
    output: Schema.Struct({ cabin: Schema.String }),
  },
  async ({ kernel, sessionId, input, errors }) => {
    const wanted = input.cabin.trim();
    ${before}
    const answer = await kernel.browsers.playwright.execute(sessionId, {
      timeout_sec: 60,
      code: \`
        \${waitCode}
        \${pickerCode}
        const cabin = \${JSON.stringify(wanted)};
        const origin = \${JSON.stringify(input.origin)};
        ${choose}
      \`,
    });
    if (!answer.success) throw new errors.OperationFailure(String(answer.error));
    return { cabin: input.cabin };
  },
);
`;

/** The text of each click the check finds, read back from its byte range. */
const clicks = (source: string, path = "src/tool.ts") =>
  callerValuePicks(path, source).map((pick) =>
    Buffer.from(source).subarray(pick.byteStart, pick.byteEnd).toString(),
  );

describe("callerValuePicks", () => {
  it.each([
    {
      name: "an option by its accessible name",
      choose: `await page.getByRole("option", { name: cabin }).click();`,
      click: `page.getByRole("option", { name: cabin }).click()`,
    },
    {
      name: "a menu item held in a variable",
      choose: `const item = page.getByRole("menuitem", { name: cabin, exact: true });
        await item.click({ timeout: 5000 });`,
      click: `item.click({ timeout: 5000 })`,
    },
    {
      name: "the first of several options",
      choose: `await page.getByRole("option", { name: cabin }).first().click();`,
      click: `page.getByRole("option", { name: cabin }).first().click()`,
    },
    {
      name: "text inside a listbox",
      choose: `const list = page.getByRole("listbox", { name: "Cabin" });
        await list.getByText(cabin).click();`,
      click: `list.getByText(cabin).click()`,
    },
    {
      name: "an option CSS selector filtered by text",
      choose: `await page.locator("[role=option]").filter({ hasText: cabin }).click();`,
      click: `page.locator("[role=option]").filter({ hasText: cabin }).click()`,
    },
    {
      name: "an option CSS selector with text",
      choose: `await page.locator('li[role="option"]', { hasText: cabin }).click();`,
      click: `page.locator('li[role="option"]', { hasText: cabin }).click()`,
    },
    {
      name: "an option named in shorthand",
      choose: `const name = cabin;
        await page.getByRole("option", { name }).click();`,
      click: `page.getByRole("option", { name }).click()`,
    },
    {
      name: "a visible option",
      choose: `await page.getByRole("option", { name: cabin }).filter({ visible: true }).click();`,
      click: `page.getByRole("option", { name: cabin }).filter({ visible: true }).click()`,
    },
    {
      name: "the caller's value written into the selector",
      choose: `await page.locator('[role=option][data-value="\${input.cabin}"]').click();`,
      click: `page.locator('[role=option][data-value="\${input.cabin}"]').click()`,
    },
  ])("finds a click on $name found by the caller's value", ({ choose, click }) => {
    expect(clicks(fareSearch(choose))).toEqual([click]);
  });

  it("finds the caller's value read from the handler's context too", () => {
    const tool = fareSearch(`await page.getByRole("option", { name: cabin }).click();`)
      .replace("async ({ kernel, sessionId, input, errors }) => {", "async (context) => {")
      .replace("const wanted = input.cabin.trim();", "const wanted = context.input.cabin;")
      .replaceAll("kernel.browsers", "context.kernel.browsers");
    expect(clicks(tool)).toEqual([`page.getByRole("option", { name: cabin }).click()`]);
  });

  it("finds the click in JavaScript too, and reads nothing else", () => {
    const choose = `await page.getByRole("option", { name: cabin }).click();`;
    expect(clicks(fareSearch(choose), "src/tool.mjs")).toHaveLength(1);
    expect(callerValuePicks("publication/definition.json", fareSearch(choose))).toEqual([]);
    expect(callerValuePicks("src/tool.ts", `${fareSearch(choose)} {`)).toEqual([]);
  });

  it.each([
    {
      name: "a value chosen with pickValue",
      choose: `return await pickValue(page.getByRole("combobox", { name: "Cabin" }), cabin);`,
    },
    {
      name: "a fixed option",
      choose: `await page.getByRole("option", { name: "Economy" }).click();`,
    },
    {
      name: "the caller's value typed into a text box",
      choose: `await page.getByRole("combobox", { name: "From" }).fill(origin);
        await page.getByRole("textbox", { name: "Cabin" }).pressSequentially(cabin);`,
    },
    {
      name: "a native select",
      choose: `await page.getByLabel("Cabin").selectOption(cabin);`,
    },
    {
      name: "a button named by the caller's value",
      choose: `await page.getByRole("button", { name: cabin }).click();`,
    },
    {
      name: "an option counted before the click",
      choose: `const option = page.getByRole("option", { name: cabin });
        if ((await option.count()) === 0) return { failure: "option_missing" };
        await option.click();`,
    },
    {
      name: "an option waited for before the click",
      choose: `const option = page.getByRole("option", { name: cabin });
        await waitForOutcome({ option });
        await option.click();`,
    },
    {
      name: "the option checked on a locator of its own first",
      choose: `if (!(await page.getByRole("option", { name: cabin }).isVisible()))
          return { failure: "option_missing" };
        await page.getByRole("option", { name: cabin }).click();`,
    },
    {
      name: "the value looked up in the options the page lists",
      choose: `const offered = await page.getByRole("option").allTextContents();
        if (!offered.includes(cabin)) return { failure: "option_missing", offered };
        await page.getByRole("option", { name: cabin }).click();`,
    },
    {
      name: "an option the page named itself",
      choose: `const label = await page.getByRole("option").first().textContent();
        await page.getByRole("option", { name: label }).click();`,
    },
  ])("finds nothing for $name", ({ choose }) => {
    expect(clicks(fareSearch(choose))).toEqual([]);
  });

  it("counts a check that comes after the click as none", () => {
    const choose = `await page.getByRole("option", { name: cabin }).click();
        const option = page.getByRole("option", { name: cabin });
        return (await option.count()) > 0;`;
    expect(clicks(fareSearch(choose))).toEqual([
      `page.getByRole("option", { name: cabin }).click()`,
    ]);
  });

  it("finds nothing once the handler looked the value up in the site's options first", () => {
    const before = `const offered = await readCabins(kernel, sessionId);
    if (!offered.includes(input.cabin)) throw new errors.InvalidInput("cabin", { available: offered });`;
    const choose = `await page.getByRole("option", { name: cabin }).click();`;
    expect(clicks(fareSearch(choose, before))).toEqual([]);
  });

  // A value the handler matched against the site's own options is the site's option: the
  // handler refused a missing one before any click.
  it.each([
    "offered.filter((option) => option === input.cabin)[0]",
    "rankChoices(offered, input.cabin)[0]",
  ])("finds nothing for the site's option the handler matched with %s", (match) => {
    const before = `const offered = await readCabins(kernel, sessionId);
    const chosen = ${match};
    if (!chosen) throw new errors.InvalidInput("cabin", { available: offered });`;
    const choose = `await page.getByRole("option", { name: \${JSON.stringify(chosen)} }).click();`;
    expect(clicks(fareSearch(choose, before))).toEqual([]);
  });

  // A caller value the handler passes on beside the site's options, as a fallback or a branch,
  // is still the caller's text.
  it.each([
    "offered[0] ?? input.cabin",
    "offered.length > 0 ? input.cabin : \"Economy\"",
    "(await hasCabins(kernel, sessionId)) ? input.cabin : \"Economy\"",
    "[...offered, input.cabin][offered.length]",
  ])("finds the caller's value passed on beside the site's options with %s", (pass) => {
    const before = `const offered = await readCabins(kernel, sessionId);
    const chosen = ${pass};`;
    const choose = `await page.getByRole("option", { name: \${JSON.stringify(chosen)} }).click();`;
    expect(clicks(fareSearch(choose, before))).toHaveLength(1);
  });

  it("points at the click in a file with CRLF line ends", () => {
    const choose = `await page.getByRole("option", { name: cabin }).click();`;
    const source = fareSearch(choose).replaceAll("\n", "\r\n");
    const [found] = clicks(source);
    expect(found).toContain(`page.getByRole("option", { name: cabin }).click()`);
  });

  // The core skill's references show the helpers and step-by-step pickers it asks for.
  it("finds nothing in the authoring examples", () => {
    const examples = join(import.meta.dirname, "../../authoring/examples");
    for (const file of readdirSync(examples))
      expect([file, callerValuePicks(file, readFileSync(join(examples, file), "utf8"))]).toEqual([
        file,
        [],
      ]);
  });
});
