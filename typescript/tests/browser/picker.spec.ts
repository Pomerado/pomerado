import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { Schema } from "effect";
import { pickedOptionMark } from "../../src/browser/form-controls.js";
import { matchAddressRows } from "../../src/browser/picker-address.js";
import { pickChoices } from "../../src/browser/picker.js";
import { type Api, call, callFailure, callRead, serve, submitted } from "./picker-fixture.js";

/** What `pickerAddressRows` returns. */
const Listed = Schema.Struct({
  rows: Schema.Array(Schema.Struct({ text: Schema.String, categorized: Schema.Boolean })),
  read: Schema.Boolean,
});

// The picker helper, run as a Kernel call body runs it, on synthetic pages that each model one
// kind of picker or one way a picker misbehaves. Chromium must generate the events: the widgets
// open, filter, highlight and commit only from real clicks, keys and scrolling.

/** An ARIA combobox that filters a local list as you type and commits a click. */
const combobox = `
<form><label for="person">Assignee</label>
<div class="field">
  <input id="person" role="combobox" aria-expanded="false" aria-controls="people" aria-autocomplete="list" autocomplete="off">
  <ul id="people" role="listbox" hidden style="margin:0;padding:0;list-style:none"></ul>
  <input type="hidden" name="person">
</div></form>
<script>
const people = [["1","Riley Hart"],["2","Morgan Ellis"],["3","Jordan Reyes"],["4","Casey Lund"],["5","Quinn Avery"],["6","Jordan Reyesford"]];
const input = document.getElementById("person"), list = document.getElementById("people"), hidden = document.querySelector("[name=person]");
const render = () => {
  const query = input.value.toLowerCase();
  list.innerHTML = people.filter(([, name]) => name.toLowerCase().includes(query))
    .map(([value, name]) => '<li role="option" id="p' + value + '" data-value="' + value + '">' + name + '</li>').join("");
  list.hidden = false;
  input.setAttribute("aria-expanded", "true");
};
input.addEventListener("input", render);
input.addEventListener("focus", render);
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option) return;
  hidden.value = option.dataset.value;
  input.value = option.textContent;
  list.hidden = true;
  input.setAttribute("aria-expanded", "false");
});
</script>`;

test("pickValue types into an ARIA combobox and clicks the matching option", async ({ page }) => {
  await serve(page, combobox);
  expect(
    await call(page, `return await pickValue(page.getByRole("combobox", { name: "Assignee" }), "jordan reyes", fast);`),
  ).toEqual({ result: { picked: true, kind: "typeahead", label: "Jordan Reyes", value: "3", rank: "normalized", refills: 0 } });
  expect(await submitted(page)).toEqual({ person: "3" });
});

test("pickValue counts a pick whose option opens its own page as done, with no wait for the field that went", async ({ page }) => {
  await serve(page, combobox.replace("hidden.value = option.dataset.value;", 'location.href = "/person/" + option.dataset.value;'), undefined, { "/person/3": "<h1>Jordan Reyes</h1>" });
  const started = Date.now();
  expect(
    await call(page, `return await pickValue(page.getByRole("combobox", { name: "Assignee" }), "jordan reyes", fast);`),
  ).toMatchObject({ result: { picked: true, label: "Jordan Reyes", refills: 0 } });
  // Waiting for the field to come back would take the action's 5 s.
  expect(Date.now() - started).toBeLessThan(3000);
  await page.waitForURL("**/person/3");
});

// A place search that lists matches for the typed words, and a name search behind "See more
// results" with other place data, as some ride and map sites show.
const moreResults = `
<form><label for="pickup">Pickup</label>
<div class="field">
  <input id="pickup" role="combobox" aria-expanded="false" aria-controls="places" autocomplete="off">
  <div id="drop" hidden><ul id="places" role="listbox" style="margin:0;padding:0;list-style:none"></ul><button type="button" id="more">See more results</button></div>
  <input type="hidden" name="pickup">
</div></form>
<script>
const shown = [["a1","Harbor Gallery","15 Third St, Example City, CA, USA"],["a2","Harbor Gallery Cafe","12 Pier Rd, Example City, CA, USA"]];
const more = [["b1","Example Museum of Harbor Art","15 3rd St, Example City, CA, US"],["b2","Harbor Gallery Annex","9 Bay St, Example City, CA, US"]];
const input = document.getElementById("pickup"), list = document.getElementById("places"), drop = document.getElementById("drop"), hidden = document.querySelector("[name=pickup]");
window.moreClicks = 0;
const words = (text) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const render = (rows) => {
  list.innerHTML = rows.map(([value, name, line]) => '<li role="option" data-value="' + value + '"><div>' + name + '</div><div>' + line + '</div></li>').join("");
  drop.hidden = input.value === "";
  input.setAttribute("aria-expanded", String(!drop.hidden));
};
input.addEventListener("input", () => render(shown.filter(([, name, line]) => words(input.value).every((word) => words(name + " " + line).includes(word)))));
document.getElementById("more").addEventListener("click", () => {
  window.moreClicks++;
  render(more.filter(([, name]) => name.toLowerCase().includes(input.value.toLowerCase().trim())));
});
drop.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option) return;
  hidden.value = option.dataset.value;
  input.value = option.firstElementChild.textContent;
  drop.hidden = true;
  input.setAttribute("aria-expanded", "false");
});
</script>`;

test("pickValue picks from the list shown for the typed text, opening more results only without a clean match there", async ({ page }) => {
  test.setTimeout(60_000);
  await serve(page, moreResults);
  const button = 'page.getByRole("button", { name: "See more results" })';
  const pick = (value: string, more = button, extra = "") =>
    `return await pickValue(page.getByRole("combobox", { name: "Pickup" }), ${JSON.stringify(value)}, { ...fast, timeout: 15000, more: ${more}${extra} });`;
  expect(await call(page, pick("Harbor Gallery, 15 Third St, Example City, CA"))).toEqual({
    result: { picked: true, kind: "typeahead", label: "Harbor Gallery", value: "a1", rank: "leading", refills: 0 },
  });
  expect(await page.evaluate(() => (window as unknown as { moreClicks: number }).moreClicks)).toBe(0);
  // With no clean match in either list, both lists' options come back, the shown list's first,
  // each by its lines joined with commas.
  const unclear = await call(page, pick("Harbor"));
  const candidates = [
    "Harbor Gallery, 15 Third St, Example City, CA, USA",
    "Harbor Gallery Cafe, 12 Pier Rd, Example City, CA, USA",
    "Example Museum of Harbor Art, 15 3rd St, Example City, CA, US",
    "Harbor Gallery Annex, 9 Bay St, Example City, CA, US",
  ];
  expect(unclear).toMatchObject({ result: { picked: false, reason: "option_unclear", matches: candidates } });
  // A candidate only the further results list, which a function opens here, is picked by its
  // first line typed alone, as written; typing the long candidate at a person's pace takes longer
  // than one action's limit.
  expect(await call(page, pick(candidates[2] ?? "", `() => ${button}.click()`), 30)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Example Museum of Harbor Art", value: "b1", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ pickup: "b1" });
  // A value with no ranked match for itself or its first comma part matches the site's first result
  // only as one that shares a word, so a write lists what both typings found; with query set, it is
  // typed once.
  expect(await call(page, pick("Gallery, Example City"), 30)).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: [candidates[0]], available: [candidates[0], candidates[1], candidates[3]] },
  });
  expect(await call(page, pick("Gallery, Example City", button, ', query: "Gallery, Example City"'), 30)).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: [candidates[0]], available: [candidates[0], candidates[1]] },
  });
});

// The first comma part's typing that never settles, as a list still loading, leaves the answer to
// the value's own typing instead of failing the call.
test("pickValue keeps the value's own answer when typing its first comma part alone fails", async ({ page }) => {
  await serve(
    page,
    moreResults.replace(
      'input.addEventListener("input", () => render(',
      'input.addEventListener("input", () => (input.value.includes(",") ? list.removeAttribute("aria-busy") : list.setAttribute("aria-busy", "true")));\ninput.addEventListener("input", () => input.value.includes(",") && render(',
    ),
  );
  expect(await call(page, `return await pickValue(page.getByRole("combobox", { name: "Pickup" }), "Gallery, Example City", { ...fast, timeout: 12000 });`, 30)).toEqual({
    result: {
      picked: false,
      reason: "option_unclear",
      wanted: "Gallery, Example City",
      available: ["Harbor Gallery, 15 Third St, Example City, CA, USA", "Harbor Gallery Cafe, 12 Pier Rd, Example City, CA, USA"],
      matches: ["Harbor Gallery, 15 Third St, Example City, CA, USA"],
    },
  });
});

// A site that lists a hotel named after a square first for the whole value, and the square first
// for its name alone: the square, named by its first line below a row that names it, stays a
// candidate rather than being picked from the shorter text's list.
test("pickValue keeps a first-line match an earlier row names as a candidate when the site reorders for the shorter text", async ({ page }) => {
  await serve(
    page,
    moreResults
      .replace(/const shown = .*;/, 'const shown = [["ht","The Sample Hotel - Example Square","10 Sample St, Exampleton, CA, US"],["sq","Example Square","Main St, Exampleton, CA, US"]];')
      .replace('render(shown.filter(', 'render((input.value.includes(",") ? shown : [...shown].reverse()).filter('),
  );
  expect(await call(page, `return await pickValue(page.getByRole("combobox", { name: "Pickup" }), "Example Square, Exampleton, CA", fast);`)).toMatchObject({
    result: {
      picked: false,
      reason: "option_unclear",
      matches: ["The Sample Hotel - Example Square, 10 Sample St, Exampleton, CA, US", "Example Square, Main St, Exampleton, CA, US"],
    },
  });
});

// A candidate the site lists only for its first line, passed back where the whole text's list
// withdraws a same-named row below one that names it, is still picked by its whole text.
test("pickValue picks a candidate by its whole text from the first line's list after the whole text's list withdrew another row", async ({ page }) => {
  await serve(
    page,
    moreResults
      .replace(
        /const shown = .*;/,
        'const shown = [["gr","Example Square Garage","1 Main St, Exampleton, CA, US"],["ud","Example Square","Main St, Union District, Exampleton, CA, US"],["sq","Example Square","Main St, Exampleton, CA, US"]];',
      )
      .replace('render(shown.filter(', 'render((input.value.includes(",") ? shown.slice(0, 2) : shown.slice(2)).filter('),
  );
  expect(await call(page, `return await pickValue(page.getByRole("combobox", { name: "Pickup" }), "Example Square, Main St, Exampleton, CA, US", fast);`)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Example Square", value: "sq", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ pickup: "sq" });
});

// In a dropdown, whose order is fixed, an option named as the value is picked though an option
// above it holds the value among its words.
test("pickValue picks the option named as the value in a dropdown of several-line options", async ({ page }) => {
  await serve(page, `<form><button type="button" id="pick" aria-label="Size" aria-haspopup="listbox" aria-expanded="false" aria-controls="sizes">Choose</button>
<ul id="sizes" role="listbox" hidden><li role="option" data-value="xs"><div>X-Small</div><div>Out of stock</div></li><li role="option" data-value="s"><div>Small</div><div>In stock</div></li></ul>
<input type="hidden" name="size"></form>
<script>
const button = document.getElementById("pick"), list = document.getElementById("sizes");
button.addEventListener("click", () => { list.hidden = !list.hidden; button.setAttribute("aria-expanded", String(!list.hidden)); });
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option) return;
  button.textContent = option.firstElementChild.textContent;
  document.querySelector("[name=size]").value = option.dataset.value;
  list.hidden = true;
  button.setAttribute("aria-expanded", "false");
});
</script>`);
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Size" }), "Small", fast);`)).toEqual({
    result: { picked: true, kind: "dropdown", label: "Small", value: "s", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ size: "s" });
});

// With the stem option, a word finds the one suggestion whose whole name is a word it begins, ahead
// of the suggestions that hold that word among others, but no stem is a clean match.
test("pickValue lists the suggestion whose whole name shares the value's stem when asked, never picking it", async ({ page }) => {
  const specialties = '[["1","Example Dentistry"],["2","Dentistry"],["3","Sample Dentistry"],["4","Placeholder Dentistry (Test Annex)"]]';
  await serve(page, combobox.replace("Assignee", "Specialty").replace(/const people = \[.*\];/, `const people = ${specialties};`));
  const field = 'page.getByRole("combobox", { name: "Specialty" })';
  // Without the stem option, as on a write, the value is refused as missing.
  expect(await call(page, `return await pickValue(${field}, "Dentist", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_missing" },
  });
  expect(await call(page, `return await pickValue(${field}, "Dentist", { ...fast, stem: true });`)).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: ["Dentistry"] },
  });
  expect(await submitted(page)).toEqual({ person: "" });
});

// An address field whose suggestions, every one for any text, show each of their lines in its own
// element, such as the street on one line and the town on the next.
const twoLines = (places: string, tag = "div") => `<form><label>Address <input id="address" role="combobox" aria-controls="places" autocomplete="off"></label>
<ul id="places" role="listbox" hidden></ul><input type="hidden" name="address"></form>
<script>
const input = document.getElementById("address"), list = document.getElementById("places");
const places = ${places};
input.addEventListener("input", () => {
  list.innerHTML = places.map(([value, ...lines]) => '<li role="option" data-value="' + value + '">' + lines.map((line) => "<${tag}>" + line + "</${tag}>").join("") + "</li>").join("");
  list.hidden = false;
});
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  document.querySelector("[name=address]").value = option.dataset.value;
  input.value = option.innerText.replace(/\\n/g, " ");
  list.hidden = true;
});
</script>`;

// A place search that lists places by name over a short address with no state or ZIP, and a last
// row that lists them again with their whole addresses, as some ride sites do.
const shortPlaces = `<form><label for="pickup">Pickup</label>
<input id="pickup" role="combobox" aria-controls="places" autocomplete="off">
<ul id="places" role="listbox" hidden></ul><input type="hidden" name="pickup"></form>
<script>
const input = document.getElementById("pickup"), list = document.getElementById("places");
const short = [["s1", "Example Building", "1 Example Bldg, Example City"], ["s2", "Example Building Garage", "5 Sample St, Example City"]];
const whole = [["w1", "Example Building", "1 Example Bldg, Example City, CA 94000, US"], ["w2", "Example Building Garage", "5 Sample St, Example City, CA 94000, US"]];
const render = (rows, more) => {
  list.innerHTML = rows.map(([value, ...lines]) => '<li role="option" data-value="' + value + '">' + lines.map((line) => "<div>" + line + "</div>").join("") + "</li>").join("") +
    (more ? '<li role="option" id="more">See more results for ' + input.value + "</li>" : "");
  list.hidden = false;
};
input.addEventListener("input", () => render(short, true));
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (option.id === "more") return render(whole, false);
  document.querySelector("[name=pickup]").value = option.dataset.value;
  input.value = option.firstElementChild.textContent;
  list.hidden = true;
});
</script>`;

/**
 * Resolves an address as a tool does: one call types it and reads the list's rows, the script
 * matches them with `matchAddressRows`, and the next call finds the row it took and clicks it.
 */
const pickAddressRow = async (page: Page, field: string, address: string, options: { readonly before?: string; readonly read?: boolean; readonly rows?: string } = {}) => {
  const listed = await call(
    page,
    `const field = ${field};
await pickerTypeAddress(field, ${JSON.stringify(address)}, fast);
${options.before ?? ""}
return await pickerAddressRows(field, { ...fast, ${options.rows ?? ""} });`,
    20,
    options.read === true ? "read" : "write",
  );
  const match = await matchAddressRows(address, Schema.decodeUnknownSync(Listed)(listed.result), { country: "US" });
  const clicked = await call(page, `const { row, ...match } = await pickerMatchAddress(${field}, ${JSON.stringify(match)}, { ...fast, ${options.rows ?? ""} });
await row?.click();
return match;`);
  return { rows: Schema.decodeUnknownSync(Listed)(listed.result).rows.map((row) => row.text), match, clicked: clicked.result };
};

// The address is typed with its unit split off; the short list, whose rows leave out the state and
// ZIP, is asked about, listing no control that lists more results; once the tool opens the whole
// addresses, the row that leaves out the caller's suite is taken, the suite for the unit field, and
// clicked.
test("pickerTypeAddress types the address, and the whole row is taken once the tool opens the site's whole addresses", async ({ page }) => {
  await serve(page, shortPlaces);
  const field = 'page.getByRole("combobox", { name: "Pickup" })';
  const address = "1 Example Building, Suite 5, Example City, CA 94000";
  const typed = await call(page, `return await pickerTypeAddress(${field}, ${JSON.stringify(address)}, fast);`);
  expect(typed).toEqual({ result: { query: "1 Example Building, Example City, CA 94000" } });
  const more = 'page.getByRole("option", { name: /^See more results/ })';
  const short = await pickAddressRow(page, field, address, { before: `await ${more}.waitFor();` });
  expect(short.match).toEqual({
    picked: false,
    reason: "option_unclear",
    wanted: address,
    available: ["Example Building, 1 Example Bldg, Example City", "Example Building Garage, 5 Sample St, Example City"],
    matches: ["Example Building, 1 Example Bldg, Example City"],
    unit: "Suite 5",
  });
  // Each press on a row, as a host that tells a script's own picks from core's sees it.
  await page.evaluate((mark) => {
    const presses: unknown[] = [];
    Reflect.set(window, "presses", presses);
    document.addEventListener("pointerdown", (event) => {
      presses.push((event.target as Element).closest(`[${mark}]`) !== null);
    }, true);
  }, pickedOptionMark);
  const whole = await pickAddressRow(page, field, address, { before: `await ${more}.click(); await ${more}.waitFor({ state: "detached" });` });
  expect(whole.clicked).toEqual({ picked: true, label: "Example Building, 1 Example Bldg, Example City, CA 94000, US", unit: "Suite 5" });
  expect(await submitted(page)).toEqual({ pickup: "w1" });
  // The script's own press on the list's control to list more is its own; the row core returned is core's.
  expect(await page.evaluate(() => Reflect.get(window, "presses"))).toEqual([false, true]);
});

// A row the list no longer shows, once the page changed it, is no row to click: the refusal quotes
// the caller's address, not the site's row.
test("pickerMatchAddress refuses a row the list no longer shows, quoting the caller's address", async ({ page }) => {
  await serve(page, shortPlaces);
  const address = "1 Example Building, Suite 5, Example City, CA 94000";
  const match = { picked: true, index: 0, label: "Example Building, 1 Example Bldg, Example City", unit: "Suite 5", wanted: address };
  const gone = await call(
    page,
    `const field = page.getByRole("combobox", { name: "Pickup" });
await pickerTypeAddress(field, ${JSON.stringify(address)}, fast);
await page.getByRole("option", { name: /^See more results/ }).click();
await page.getByRole("option", { name: /^See more results/ }).waitFor({ state: "detached" });
const { row, ...refused } = await pickerMatchAddress(field, ${JSON.stringify(match)}, fast);
return { row: row === undefined ? null : "row", match: refused };`,
  );
  expect(gone).toEqual({
    result: {
      row: null,
      match: {
        picked: false,
        reason: "option_missing",
        wanted: address,
        available: ["Example Building, 1 Example Bldg, Example City, CA 94000, US", "Example Building Garage, 5 Sample St, Example City, CA 94000, US"],
        matches: [],
        unit: "Suite 5",
      },
    },
  });
});

// A field that names no list, with the page's other lists about: suggestions in a plain list beside
// it are read over the page's longer menu, and suggestions in a listbox added to the page's end over
// a plain list beside it.
test("pickerAddressRows reads the popup, else the list closest to a field that names none", async ({ page }) => {
  const field = (list: string) => `<nav><ul><li>Home</li><li>Rides</li><li>Drive</li><li>Business</li><li>Help</li><li>Sign in</li></ul></nav>
<form><div><label>Pickup <input id="pickup" autocomplete="off"></label>${list}</div><input type="hidden" name="pickup"></form>
<script>
const input = document.getElementById("pickup");
input.addEventListener("input", () => {
  let list = document.querySelector(".suggestions");
  if (!list) {
    list = document.body.appendChild(document.createElement("div"));
    list.className = "suggestions";
    list.setAttribute("role", "listbox");
  }
  list.innerHTML = '<li data-value="w1"><div>Example Building</div><div>1 Example Bldg, Example City, CA 94000, US</div></li>';
  list.onclick = (event) => (document.querySelector("[name=pickup]").value = event.target.closest("li").dataset.value);
});
</script>`;
  for (const list of ['<ul class="suggestions"></ul>', '<ul class="rides"><li>Standard</li><li>Comfort</li><li>XL</li></ul>']) {
    await serve(page, field(list));
    const picked = await pickAddressRow(page, 'page.getByLabel("Pickup")', "1 Example Building, Example City, CA 94000", { before: 'await page.locator(".suggestions li").waitFor();' });
    expect(picked.clicked).toEqual({ picked: true, label: "Example Building, 1 Example Bldg, Example City, CA 94000, US", unit: "" });
    expect(await submitted(page)).toEqual({ pickup: "w1" });
  }
});

// A place's name with no house number: the row with that name is taken over a longer name the site
// lists first, a longer name alone is asked about, and a more-results control is never a row.
test("matchAddressRows takes a place by its name from the rows pickerAddressRows read, past a longer name and a more-results control", async ({ page }) => {
  const field = 'page.getByRole("combobox", { name: "Address" })';
  const first = 'await page.getByRole("option").first().waitFor();';
  const longer = ["f1", "Example Park Ferry Terminal", "Example City, CA, US"];
  const place = ["b1", "Example Park", "12 Sample Plaza, Example City, CA, US"];
  await serve(page, twoLines(JSON.stringify([longer, place])));
  expect((await pickAddressRow(page, field, "Example Park, Example City, CA", { before: first })).clicked).toEqual({
    picked: true,
    label: "Example Park, 12 Sample Plaza, Example City, CA, US",
    unit: "",
  });
  expect(await submitted(page)).toEqual({ address: "b1" });
  await serve(page, twoLines(JSON.stringify([longer])));
  expect((await pickAddressRow(page, field, "Example Park, Example City, CA", { before: first })).clicked).toMatchObject({
    picked: false,
    reason: "option_unclear",
    matches: ["Example Park Ferry Terminal, Example City, CA, US"],
  });
  const airport = "Example International Airport (EXA), Example City, CA";
  await serve(page, twoLines(JSON.stringify([
    ["m1", "See more results for " + airport],
    ["t2", "Terminal 2", "EXA"],
    ["a1", "Example International Airport (EXA)", "400 Sample Rd, Example City, CA, US"],
  ])));
  expect((await pickAddressRow(page, field, airport, { before: first })).clicked).toEqual({
    picked: true,
    label: "Example International Airport (EXA), 400 Sample Rd, Example City, CA, US",
    unit: "",
  });
  expect(await submitted(page)).toEqual({ address: "a1" });
});

// A map pin named as typed, beside the venue the site shows with a category: options.category
// marks the venue's row and leaves the category's text out of it; a write asks, a read in the area the
// caller gave takes the venue.
test("pickerAddressRows marks a row the site shows with a category, and a read takes the venue over a same-name pin", async ({ page }) => {
  const rows = JSON.stringify([
    ["p1", "Example Center", "Exampleton, NY, USA"],
    ["v1", "Jane Q. Example Convention Center", "<span class=kind>Convention center</span>", "429 Sample Ave, Exampleton, NY 10001, USA"],
  ]);
  const field = 'page.getByRole("combobox", { name: "Address" })';
  const options = { before: 'await page.getByRole("option").first().waitFor();', rows: 'category: ".kind"' };
  await serve(page, twoLines(rows));
  const venue = "Jane Q. Example Convention Center, 429 Sample Ave, Exampleton, NY 10001, USA";
  const asked = await pickAddressRow(page, field, "Example Center, Exampleton, NY", options);
  expect(asked.rows).toEqual(["Example Center, Exampleton, NY, USA", venue]);
  expect(asked.clicked).toMatchObject({ picked: false, reason: "option_unclear", matches: ["Example Center, Exampleton, NY, USA", venue] });
  const read = await pickAddressRow(page, field, "Example Center, Exampleton, NY", { ...options, read: true });
  expect(read.clicked).toEqual({ picked: true, label: venue, unit: "" });
  expect(await submitted(page)).toEqual({ address: "v1" });
});

test("pickValue picks a native select's option by label, value or another spelling", async ({ page }) => {
  await serve(page, `<form><label>State <select name="state">
<option value="">Choose a state</option><option value="CA">California</option><option value="NV">Nevada</option>
<option value="OR" disabled>Oregon</option></select></label></form>`);
  const state = 'page.getByLabel("State")';
  expect(await call(page, `return await pickValue(${state}, ["CA", "California"], fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "California", value: "CA", rank: "exact", refills: 0 },
  });
  expect(await call(page, `return await pickValue(${state}, "nevada", fast);`)).toMatchObject({ result: { value: "NV", rank: "normalized" } });
  expect(await submitted(page)).toEqual({ state: "NV" });
  // A disabled option is reported, and a missing one lists what the select offers, never its prompt.
  expect(await call(page, `return await pickValue(${state}, "Oregon", fast);`)).toEqual({
    result: { picked: false, reason: "option_disabled", wanted: "Oregon", available: ["California", "Nevada"], matches: ["Oregon"] },
  });
  expect(await call(page, `return await pickValue(${state}, "Texas", fast);`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Texas", available: ["California", "Nevada"], matches: [] },
  });
});

// A select whose options depend on another field, such as times on a date, still holds the old
// field's options when the pick starts right after that field was set: the picker reads the list
// again while it lacks the value or holds it disabled, rather than refusing a value the new list
// offers.
test("pickValue waits for a native select's options to load after the field they depend on", async ({ page }) => {
  const times: Record<string, readonly (readonly [string, string, boolean?])[]> = {
    "2030-03-04": [["17:00", "5:00 PM"], ["18:30", "6:30 PM", true], ["19:00", "7:00 PM"]],
    "2030-03-05": [["17:30", "5:30 PM"], ["18:00", "6:00 PM"], ["18:30", "6:30 PM"]],
  };
  await serve(
    page,
    `<form><label>Date <select name="date"><option value="2030-03-04">March 4</option><option value="2030-03-05">March 5</option></select></label>
<label>Time <select name="time"><option value="17:00">5:00 PM</option><option value="18:30" disabled>6:30 PM</option><option value="19:00">7:00 PM</option></select></label></form>
<script>
const date = document.querySelector("[name=date]"), time = document.querySelector("[name=time]");
date.addEventListener("change", async () => {
  const slots = await (await fetch("/times?date=" + date.value)).json();
  time.innerHTML = slots.map(([value, label, disabled]) => '<option value="' + value + '"' + (disabled ? " disabled" : "") + '>' + label + '</option>').join("");
});
</script>`,
    (params) => ({ body: times[params.get("date") ?? ""] ?? [], delayMs: 600 }),
  );
  expect(
    await call(page, `await page.getByLabel("Date").selectOption("2030-03-05");
return await pickValue(page.getByLabel("Time"), "6:00 PM", fast);`),
  ).toEqual({ result: { picked: true, kind: "select", label: "6:00 PM", value: "18:00", rank: "exact", refills: 0 } });
  expect(await submitted(page)).toEqual({ date: "2030-03-05", time: "18:00" });
  // A time the old date lists greyed out, open on the new date, is picked too.
  expect(
    await call(page, `await page.getByLabel("Date").selectOption("2030-03-04");
await page.getByLabel("Time").locator("option", { hasText: "5:00 PM" }).waitFor({ state: "attached" });
await page.getByLabel("Date").selectOption("2030-03-05");
return await pickValue(page.getByLabel("Time"), "6:30 PM", fast);`),
  ).toMatchObject({ result: { picked: true, label: "6:30 PM", value: "18:30" } });
  expect(await submitted(page)).toEqual({ date: "2030-03-05", time: "18:30" });
});

// A town the list writes in one of the usual other forms, such as St for Saint, is picked; one it
// writes short in any other way, such as Pte for Pointe, is only a candidate.
test("pickValue picks a town the list writes with a usual short form, and lists one written short otherwise", async ({ page }) => {
  await serve(page, `<form><label>Town <select name="town">
<option value="">Choose a town</option><option value="1">St-Exemple-sur-Lac</option><option value="2">Pte-Exemple</option></select></label></form>`);
  expect(
    await call(page, `return await pickValue(page.getByLabel("Town"), "Saint-Exemple-sur-Lac", fast);`),
  ).toMatchObject({ result: { picked: true, label: "St-Exemple-sur-Lac", value: "1" } });
  expect(await call(page, `return await pickValue(page.getByLabel("Town"), "Pointe-Exemple", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: ["Pte-Exemple"] },
  });
  expect(await submitted(page)).toEqual({ town: "1" });
});

// A value the list lacks lists the options closest to it first, so the nearest ones survive the cap
// of 100 on a long list.
test("pickValue lists the options closest to a missing value first, within its cap", async ({ page }) => {
  const stores = Array.from({ length: 120 }, (_, index) => `<option value="${index + 1}">Store ${String(index + 1).padStart(3, "0")}</option>`).join("");
  await serve(page, `<form><label>Store <select name="store"><option value="">Choose a store</option>${stores}
<option value="near">Example Fifth Plaza</option></select></label></form>`);
  const refused = (await call(page, `return await pickValue(page.getByLabel("Store"), "Example Fifth Mall", fast);`)) as {
    readonly result: { readonly reason: string; readonly available: readonly string[] };
  };
  expect(refused.result.reason).toBe("option_missing");
  expect(refused.result.available[0]).toBe("Example Fifth Plaza");
  expect(refused.result.available).toHaveLength(100);
});

test("pickValue prefers an exact match and reports options that tie once case is ignored", async ({ page }) => {
  await serve(page, `<form><label>Plan <select name="plan">
<option value="1">Basic</option><option value="2">basic</option><option value="3">Basic plus</option></select></label></form>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Plan"), "basic", fast);`)).toMatchObject({
    result: { picked: true, value: "2", rank: "exact" },
  });
  expect(await call(page, `return await pickValue(page.getByLabel("Plan"), "BASIC", fast);`)).toEqual({
    result: { picked: false, reason: "option_ambiguous", wanted: "BASIC", available: ["Basic", "basic", "Basic plus"], matches: ["Basic", "basic"] },
  });
  expect(await submitted(page)).toEqual({ plan: "2" });
});

test("pickValue sets a hidden select behind a custom widget and the widget follows", async ({ page }) => {
  await serve(page, `<form><label id="size-label">Size</label>
<select name="size" aria-labelledby="size-label" style="position:absolute;width:1px;height:1px;clip:rect(0 0 0 0);overflow:hidden">
<option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select>
<span id="shown">Small</span></form>
<script>document.querySelector("select").addEventListener("change", (event) => {
  document.getElementById("shown").textContent = event.target.selectedOptions[0].textContent; });</script>`);
  expect(await call(page, `return await pickValue(page.locator("select[name=size]"), "Large", fast);`)).toMatchObject({
    result: { picked: true, kind: "select", value: "l" },
  });
  await expect(page.locator("#shown")).toHaveText("Large");
});

test("pickValue fills an input's datalist value", async ({ page }) => {
  await serve(page, `<form><label>Browser <input name="browser" list="browsers"></label>
<datalist id="browsers"><option value="chromium">Chromium</option><option value="firefox">Firefox</option></datalist></form>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Browser"), "Firefox", fast);`)).toEqual({
    result: { picked: true, kind: "datalist", label: "Firefox", value: "firefox", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ browser: "firefox" });
});

/**
 * An autocomplete whose suggestions come from the site's API: a "Loading..." panel shows while
 * the request runs, then a listbox the input owns, or "No options".
 */
const remoteAutocomplete = `
<form><label for="country">Country</label>
<input id="country" role="combobox" aria-expanded="false" aria-autocomplete="list" autocomplete="off">
<input type="hidden" name="country"></form>
<script>
const input = document.getElementById("country"), hidden = document.querySelector("[name=country]");
const popper = document.createElement("div");
popper.className = "autocomplete-popper";
popper.style.cssText = "position:absolute;top:40px;left:8px;width:300px;background:#fff;border:1px solid #ccc";
popper.hidden = true;
document.body.append(popper);
let generation = 0;
input.addEventListener("input", async () => {
  const mine = ++generation;
  popper.hidden = false;
  input.removeAttribute("aria-controls");
  popper.innerHTML = '<div class="autocomplete-loading">Loading…</div>';
  const answer = await (await fetch("/api/countries?q=" + encodeURIComponent(input.value))).json();
  if (mine !== generation) return;
  if (answer.length === 0) { popper.innerHTML = '<div class="autocomplete-noOptions">No options</div>'; return; }
  popper.innerHTML = '<ul role="listbox" id="country-list" style="margin:0;padding:0">' +
    answer.map((item) => '<li role="option" data-value="' + item.code + '">' + item.name + '</li>').join("") + "</ul>";
  input.setAttribute("aria-controls", "country-list");
  input.setAttribute("aria-expanded", "true");
});
popper.addEventListener("mousedown", (event) => event.preventDefault());
popper.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option) return;
  input.value = option.textContent;
  hidden.value = option.dataset.value;
  popper.hidden = true;
  input.setAttribute("aria-expanded", "false");
});
</script>`;
const countries = [
  ["CA", "Canada"], ["TD", "Chad"], ["CL", "Chile"], ["CN", "China"], ["CO", "Colombia"],
  ["AQ", "Chilean Antarctic Territory"], ["CU", "Cuba"],
] as const;
const countryApi = (params: URLSearchParams) => ({
  delayMs: 150,
  body: countries
    .filter(([, name]) => name.toLowerCase().includes((params.get("q") ?? "").toLowerCase()))
    .map(([code, name]) => ({ code, name })),
});

test("pickValue waits out an autocomplete's loading panel and picks among partial matches, listing a loose one", async ({ page }) => {
  await serve(page, remoteAutocomplete, countryApi);
  const country = 'page.getByRole("combobox", { name: "Country" })';
  // "Chile" also matches "Chilean Antarctic Territory" as a prefix: the exact name wins.
  expect(await call(page, `return await pickValue(${country}, "Chile", fast);`)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Chile", value: "CL", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ country: "CL" });
  // A whole word of one option's name is no clean match: it comes back as a candidate.
  expect(await call(page, `return await pickValue(${country}, "antarctic", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: ["Chilean Antarctic Territory"] },
  });
});

test("pickValue reports no match, with what the site suggested, instead of timing out", async ({ page }) => {
  await serve(page, remoteAutocomplete, countryApi);
  const country = 'page.getByRole("combobox", { name: "Country" })';
  expect(await call(page, `return await pickValue(${country}, "Atlantis", fast);`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Atlantis", available: [], matches: [] },
  });
  // A prefix is not a name: the options the site listed come back as available.
  expect(await call(page, `return await pickValue(${country}, "Chi", fast);`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Chi", available: ["Chile", "China", "Chilean Antarctic Territory"], matches: [] },
  });
});

test("pickValue types the value once more, its last key once the page goes quiet, when an older, slower answer to an earlier key landed last", async ({ page }) => {
  const cities = ["Sacramento", "Salem", "San Diego", "San Jose", "Santa Fe", "Santiago", "Seattle", "Spokane"];
  const asked: string[] = [];
  await serve(
    page,
    `<form><label>City <input id="city" autocomplete="off"></label><ul id="cities"></ul><input type="hidden" name="city"></form>
<script>
const input = document.getElementById("city"), list = document.getElementById("cities");
// Every key asks the API; the page draws whichever answer lands last.
input.addEventListener("keyup", async () => {
  const answer = await (await fetch("/api/cities?q=" + encodeURIComponent(input.value))).json();
  list.innerHTML = answer.map((name) => "<li>" + name + "</li>").join("");
});
list.addEventListener("click", (event) => {
  const item = event.target.closest("li");
  input.value = item.textContent;
  document.querySelector("[name=city]").value = item.textContent;
  list.innerHTML = "";
});
</script>`,
    (params) => {
      const query = params.get("q") ?? "";
      asked.push(query);
      // Shorter queries answer slower, so an early key's answer lands after the last key's.
      return {
        delayMs: Math.max(20, 400 - query.length * 60),
        body: cities.filter((name) => name.toLowerCase().startsWith(query.toLowerCase())).slice(0, 5),
      };
    },
  );
  expect(await call(page, `return await pickValue(page.getByLabel("City"), "Santiago", fast);`)).toMatchObject({
    result: { picked: true, label: "Santiago", rank: "exact" },
  });
  expect(await submitted(page)).toEqual({ city: "Santiago" });
});

test("pickValue picks on its first try, typing key by key, from a field whose page reacts only to keys", async ({ page }) => {
  const asked: string[] = [];
  await serve(
    page,
    `<form><label>Street <input id="street" role="combobox" aria-controls="streets" autocomplete="off"></label>
<ul id="streets" role="listbox"></ul><input type="hidden" name="street"></form>
<script>
const input = document.getElementById("street"), list = document.getElementById("streets");
// Only a key asks for suggestions; a value set at once asks nothing.
input.addEventListener("keyup", async () => {
  const answer = await (await fetch("/api/streets?q=" + encodeURIComponent(input.value))).json();
  list.innerHTML = answer.map((name) => '<li role="option">' + name + "</li>").join("");
});
list.addEventListener("click", (event) => {
  input.value = event.target.textContent;
  document.querySelector("[name=street]").value = event.target.textContent;
  list.innerHTML = "";
});
</script>`,
    (params) => {
      const query = params.get("q") ?? "";
      asked.push(query);
      return { delayMs: 40, body: ["Oak Lane", "Oak Street", "Orchard Road"].filter((name) => name.startsWith(query)) };
    },
  );
  expect(await call(page, `return await pickValue(page.getByLabel("Street"), "Oak Lane", fast);`)).toMatchObject({
    result: { picked: true, label: "Oak Lane", rank: "exact" },
  });
  expect(await submitted(page)).toEqual({ street: "Oak Lane" });
  // Typed once, a key at a time: the page asked for each prefix once, from the first key.
  expect(asked).toEqual(["O", "Oa", "Oak", "Oak ", "Oak L", "Oak La", "Oak Lan", "Oak Lane"]);
});

test("pickValue types the value once more when a slower, older answer replaced the list", async ({ page }) => {
  await serve(
    page,
    `<form><label>Destination <input id="to" role="combobox" aria-controls="to-list" autocomplete="off"></label>
<ul id="to-list" role="listbox"></ul></form>
<script>
const input = document.getElementById("to"), list = document.getElementById("to-list");
const draw = (names) => { list.innerHTML = names.map((name) => '<li role="option">' + name + "</li>").join(""); };
// Focus asks for recent places slowly; typing asks for matches quickly. Both draw on arrival.
input.addEventListener("focus", async () => draw(await (await fetch("/api/recent")).json()));
input.addEventListener("input", async () => {
  if (input.value === "") { draw([]); return; }
  draw(await (await fetch("/api/places?q=" + encodeURIComponent(input.value))).json());
});
list.addEventListener("click", (event) => { input.value = event.target.textContent; draw([]); });
</script>`,
    (params, path) =>
      path === "/api/recent"
        ? { delayMs: 400, body: ["Lisbon", "Porto"] }
        : { delayMs: 40, body: ["Madrid", "Malaga"].filter((name) => name.toLowerCase().startsWith((params.get("q") ?? "").toLowerCase())) },
  );
  expect(await call(page, `return await pickValue(page.getByLabel("Destination"), "Madrid", fast);`)).toMatchObject({
    result: { picked: true, label: "Madrid" },
  });
  await expect(page.getByLabel("Destination")).toHaveValue("Madrid");
});

/**
 * A search box that loads its search when it first takes focus, in a chain of its own requests
 * lasting about 2 s. Until they finish, typing draws only the box's "Search with AI" row, which the
 * author's `option` selector leaves out, and asks the site nothing; once they finish, typing also
 * asks the site for places.
 */
const startingUp = `
<form><label for="where">Destination</label>
<input id="where" role="combobox" aria-controls="where-list" aria-expanded="false" autocomplete="off">
<ul id="where-list" role="listbox" hidden></ul><input type="hidden" name="where"></form>
<script>
const input = document.getElementById("where"), list = document.getElementById("where-list");
let ready = false, loading = false, generation = 0;
input.addEventListener("focus", async () => {
  if (loading) return;
  loading = true;
  for (let step = 0; step < 8; step++) await fetch("/api/start?step=" + step);
  ready = true;
});
const draw = (places) => {
  list.innerHTML = places.map((place) => '<li role="option" data-value="' + place + '">' + place + "</li>").join("") +
    '<li role="option" aria-label="' + input.value + ' Search with AI">' + input.value + " · Search with AI</li>";
  list.hidden = false;
  input.setAttribute("aria-expanded", "true");
};
input.addEventListener("input", async () => {
  const mine = ++generation;
  draw([]);
  if (!ready || input.value === "") return;
  const places = await (await fetch("/api/places?q=" + encodeURIComponent(input.value))).json();
  if (mine === generation) draw(places);
});
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option || !option.dataset.value) return;
  input.value = option.dataset.value;
  document.querySelector("[name=where]").value = option.dataset.value;
  list.hidden = true;
  input.setAttribute("aria-expanded", "false");
});
</script>`;
const startingUpApi = (params: URLSearchParams, path: string) =>
  path === "/api/start"
    ? { delayMs: 250, body: {} }
    : {
        delayMs: 60,
        body: ["Tokyo", "Tokyo Bay", "Toronto", "Toulouse"].filter((place) =>
          place.toLowerCase().startsWith((params.get("q") ?? "").toLowerCase()),
        ),
      };
const notAiRow = `'[role="option"]:not([aria-label$="Search with AI"])'`;

test("pickValue types again key by key, once the page's own requests go quiet, when its option selector left no row", async ({ page }) => {
  await serve(page, startingUp, startingUpApi);
  expect(
    await call(page, `return await pickValue(page.getByLabel("Destination"), "Tokyo", { ...fast, tie: "first", option: ${notAiRow} });`),
  ).toEqual({ result: { picked: true, kind: "typeahead", label: "Tokyo", value: "Tokyo", rank: "exact", refills: 0 } });
  expect(await submitted(page)).toEqual({ where: "Tokyo" });
});

test("pickValue still refuses a place a starting-up page never offers, and its option selector's left-out row is no choice", async ({ page }) => {
  await serve(page, startingUp, startingUpApi);
  expect(
    await call(page, `return await pickValue(page.getByLabel("Destination"), "Qxzvw", { ...fast, tie: "first", option: ${notAiRow} });`),
  ).toEqual({ result: { picked: false, reason: "option_missing", wanted: "Qxzvw", available: [], matches: [] } });
  expect(await submitted(page)).toEqual({ where: "" });
});

// A value with a first comma part is typed once; on a page that drops that typing, as one still
// starting up does, typing the first part is the second try, and finding nothing then is the answer.
test("pickValue types a value's first comma part when the page ignored the value's own typing", async ({ page }) => {
  const queries: string[] = [];
  await serve(
    page,
    startingUp.replace(/input\.addEventListener\("focus"[\s\S]*?\n\}\);/, 'input.addEventListener("input", () => { if (input.value === "") ready = true; });'),
    (params) => {
      queries.push(params.get("q") ?? "");
      return { delayMs: 60, body: ["Tokyo, Japan", "Tokyo Bay, Japan", "Toronto, Canada"].filter((place) => place.startsWith(params.get("q") ?? "")) };
    },
  );
  const field = 'page.getByLabel("Destination")';
  expect(await call(page, `return await pickValue(${field}, "Tokyo, Japan", { ...fast, option: ${notAiRow} });`)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Tokyo, Japan", value: "Tokyo, Japan", rank: "exact", refills: 0 },
  });
  // The whole value was typed once, while the page ignored it, and never again.
  expect(queries.filter((query) => query.includes(","))).toEqual([]);
  await page.reload();
  expect(await call(page, `return await pickValue(${field}, "Qxzvw, Japan", { ...fast, option: ${notAiRow} });`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Qxzvw, Japan", available: [], matches: [] },
  });
});

/**
 * A search box that asks the site for its default list, with an empty term, when it takes focus,
 * and for matches as you type, drawing each answer as it lands. A new visitor's default list is
 * empty, and the slower empty-term answer lands after the typed term's. A term that matches no
 * city answers with popular cities.
 */
const defaultList = `
<form><label>City <input id="city" role="combobox" aria-controls="city-list" autocomplete="off"></label>
<ul id="city-list" role="listbox"></ul></form>
<script>
const input = document.getElementById("city"), list = document.getElementById("city-list");
const draw = (names) => { list.innerHTML = names.map((name) => '<li role="option">' + name + "</li>").join(""); };
const ask = async (term) => draw(await (await fetch("/api/suggest?q=" + encodeURIComponent(term))).json());
input.addEventListener("focus", () => ask(""));
input.addEventListener("input", () => { if (input.value !== "") ask(input.value); });
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => { input.value = event.target.textContent; draw([]); });
</script>`;
const defaultListApi = (params: URLSearchParams) => {
  const term = (params.get("q") ?? "").toLowerCase();
  if (term === "") return { delayMs: 400, body: [] };
  const found = ["Chicago", "Charlotte", "Cincinnati"].filter((name) => name.toLowerCase().startsWith(term));
  return { delayMs: 40, body: found.length > 0 ? found : ["Lisbon", "Porto"] };
};

test("pickValue types again key by key when an empty default list replaced the list", async ({ page }) => {
  await serve(page, defaultList, defaultListApi);
  expect(await call(page, `return await pickValue(page.getByLabel("City"), "Chicago", fast);`)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Chicago", value: "", rank: "exact", refills: 0 },
  });
  await expect(page.getByLabel("City")).toHaveValue("Chicago");
});

test("pickValue still refuses a city the site lacks after an empty default list, listing the cities it offered", async ({ page }) => {
  await serve(page, defaultList, defaultListApi);
  expect(await call(page, `return await pickValue(page.getByLabel("City"), "Qxzvw", fast);`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Qxzvw", available: ["Lisbon", "Porto"], matches: [] },
  });
});

test("pickValue leaves an empty list's typing to the author's type hook", async ({ page }) => {
  await serve(page, defaultList, defaultListApi);
  expect(
    await call(
      page,
      `const steps = [];
      const outcome = await pickValue(page.getByLabel("City"), "Chicago", { ...fast, type: async (field, query, step) => { steps.push(step); await field.fill(query); } });
      return { outcome, steps };`,
    ),
  ).toEqual({ result: { outcome: { picked: false, reason: "option_missing", wanted: "Chicago", available: [], matches: [] }, steps: [0] } });
});

test("pickValues with create makes the typed tag at once when the list shows nothing for it", async ({ page }) => {
  await serve(page, `<form><label for="tag-entry">Tags</label><div class="tag-input"><input id="tag-entry" role="combobox" aria-controls="tag-list" autocomplete="off"></div>
<ul id="tag-list" role="listbox" hidden></ul><input type="hidden" name="tags"></form>
<script>
const input = document.getElementById("tag-entry"), box = document.querySelector(".tag-input"), list = document.getElementById("tag-list");
window.keys = [];
input.addEventListener("input", () => { list.hidden = false; list.innerHTML = '<li class="no-results">No matches</li>'; });
input.addEventListener("keydown", (event) => {
  window.keys.push(event.key);
  if (event.key !== "Enter" || input.value.trim() === "") return;
  event.preventDefault();
  input.insertAdjacentHTML("beforebegin", '<span class="tag">' + input.value.trim() + '<button type="button" aria-label="Remove">×</button></span>');
  input.value = "";
  list.hidden = true;
  document.querySelector("[name=tags]").value = [...box.querySelectorAll(".tag")].map((tag) => tag.firstChild.textContent).join(",");
});
</script>`);
  expect(await call(page, `return await pickValues(page.getByLabel("Tags"), ["urgent"], { ...fast, create: true });`)).toEqual({
    result: { picked: true, kind: "typeahead", values: [{ label: "urgent", value: "", added: true }], removed: [] },
  });
  expect(await submitted(page)).toEqual({ tags: "urgent" });
  // Typed once, key by key, and committed with Enter: never typed again.
  expect(await page.evaluate(() => (window as unknown as { keys: string[] }).keys)).toEqual(["u", "r", "g", "e", "n", "t", "Enter"]);
});

test("pickValue types an empty list's search box again key by key, never with Enter", async ({ page }) => {
  // A popup search box in no form: any text the site lacks shows "No results", and an emptied box
  // changes nothing. Enter there would run the site's own search.
  await serve(page, `<button type="button" aria-label="Region" aria-haspopup="listbox" aria-controls="region-popup" aria-expanded="false">Choose</button>
<div id="region-popup" hidden><input aria-label="Find region" autocomplete="off">
<ul role="listbox" id="regions"><li role="option">North</li><li role="option">South</li></ul></div>
<script>
const button = document.querySelector("button"), popup = document.getElementById("region-popup"), search = popup.querySelector("input");
window.pressed = [];
button.addEventListener("click", () => { popup.hidden = false; button.setAttribute("aria-expanded", "true"); });
search.addEventListener("input", () => { if (search.value !== "") document.getElementById("regions").innerHTML = '<li class="no-results">No results</li>'; });
search.addEventListener("keydown", (event) => { if (event.key === "Enter") window.pressed.push(event.key); });
</script>`);
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Region" }), "Qxzvw", fast);`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Qxzvw", available: ["North", "South"], matches: [] },
  });
  expect(await page.evaluate(() => (window as unknown as { pressed: string[] }).pressed)).toEqual([]);
});

test("pickValue refuses as the empty list did when typing it again runs out of time", async ({ page }) => {
  // Typing draws "No matches" at once; each key also asks the site, which answers until it has
  // been asked for the whole term, then never answers again.
  let whole = false;
  await serve(
    page,
    `<form><label>Branch <input id="branch" role="combobox" aria-controls="branches" autocomplete="off"></label>
<ul id="branches" role="listbox" hidden></ul></form>
<script>
const input = document.getElementById("branch"), list = document.getElementById("branches");
input.addEventListener("input", () => { list.hidden = false; list.innerHTML = '<li class="no-results">No matches</li>'; });
input.addEventListener("keyup", () => { fetch("/api/branches?q=" + encodeURIComponent(input.value)); });
</script>`,
    (params) => {
      const delayMs = whole ? 20_000 : 0;
      if (params.get("q") === "Northside") whole = true;
      return { delayMs, body: [] };
    },
  );
  expect(await call(page, `return await pickValue(page.getByLabel("Branch"), "Northside", { ...fast, timeout: 3000 });`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Northside", available: [], matches: [] },
  });
});

test("pickValue still refuses, and never types again, when too little of its time is left", async ({ page }) => {
  // The site answers every term with nothing, 2.4 s after each key of the call's 4 s, so once typed
  // at a person's pace less than a third of the call is left.
  await serve(
    page,
    `<form><label>Branch <input id="branch" role="combobox" aria-controls="branches" autocomplete="off"></label>
<ul id="branches" role="listbox" hidden></ul></form>
<script>
const input = document.getElementById("branch"), list = document.getElementById("branches");
window.inputs = 0;
input.addEventListener("input", async () => {
  window.inputs++;
  await (await fetch("/api/branches?q=" + encodeURIComponent(input.value))).json();
  list.hidden = false;
  list.innerHTML = '<li class="no-results">No matches</li>';
});
</script>`,
    () => ({ delayMs: 2400, body: [] }),
  );
  expect(await call(page, `return await pickValue(page.getByLabel("Branch"), "Northside", { ...fast, timeout: 4000 });`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Northside", available: [], matches: [] },
  });
  // Typed once, key by key: never typed again.
  expect(await page.evaluate(() => (window as unknown as { inputs: number }).inputs)).toBe("Northside".length);
});

test("pickValue's wait for the page to go quiet is bounded on a page that never does", async ({ page }) => {
  // The page keeps a request of its own in flight, each to a new address, so none is a poll.
  await serve(
    page,
    `${defaultList}<script>let beat = 0; setInterval(() => fetch("/api/beacon?n=" + beat++), 100);</script>`,
    (params, path) => (path === "/api/beacon" ? { delayMs: 150, body: {} } : defaultListApi(params)),
  );
  const started = Date.now();
  expect(await call(page, `return await pickValue(page.getByLabel("City"), "Chicago", { ...fast, timeout: 10_000 });`)).toMatchObject({
    result: { picked: true, label: "Chicago" },
  });
  // About 1.3 s for each wait the page's requests stretch, and 2 s for the quiet the page never
  // reaches; waiting on until a third of the call is left would take over 9 s.
  expect(Date.now() - started).toBeLessThan(9000);
});

test("pickValue's confirm stops waiting on a request of the page's that stays open", async ({ page }) => {
  // Every 200 ms the page opens a request of its own to a new address, which the server holds
  // open for 6 s, as a long-poll does; the pick sends none of them.
  await serve(
    page,
    `<form><label>Quantity <select name="quantity"><option>1</option><option>2</option><option>3</option><option>4</option></select></label></form>
<script>let beat = 0; setInterval(() => fetch("/api/live?n=" + beat++, { method: "POST", body: "{}" }), 200);</script>`,
    () => ({ delayMs: 6000, body: {} }),
  );
  const started = Date.now();
  expect(await call(page, `return await pickValue(page.getByLabel("Quantity"), "4", fast);`)).toMatchObject({
    result: { picked: true, label: "4" },
  });
  // The requests that started within a second of the pick hold the confirm until they have been
  // open 2 s, about 3 s in all; waiting for them to end would take over 7 s.
  expect(Date.now() - started).toBeLessThan(5000);
});

test("pickValue's confirm waits for a slow save of the pick's own that puts the old value back", async ({ page }) => {
  // The pick's save takes 3 s, longer than a request of the page's own is waited for, then the
  // site sets the old value back.
  await serve(
    page,
    `<form><label>Quantity <select name="quantity"><option>1</option><option>2</option><option>3</option><option>4</option></select></label></form>
<script>const field = document.querySelector("select"); field.addEventListener("change", async () => { await fetch("/api/save"); field.value = "1"; });</script>`,
    () => ({ delayMs: 3000, body: {} }),
  );
  expect(await call(page, `return await pickValue(page.getByLabel("Quantity"), "4", { ...fast, refills: 1 });`)).toEqual({
    error: "not_committed",
  });
});

test("pickValue's confirm waits for a slow save that posts to the same address as the page's searches", async ({ page }) => {
  // The page's searches and the pick's 3 s save both post to /graphql, told apart only by their
  // operation names, then the site sets the old value back.
  await serve(
    page,
    `${combobox}<script>
const graphql = (operationName, query = "") => fetch("/graphql" + query, { method: "POST", body: JSON.stringify({ operationName, variables: { q: input.value } }) });
input.addEventListener("input", () => graphql("Search"));
list.addEventListener("click", async () => { await graphql("Save", "?wait=1"); input.value = ""; hidden.value = ""; });
</script>`,
    (params) => ({ delayMs: params.has("wait") ? 3000 : 0, body: {} }),
  );
  expect(
    await call(page, `return await pickValue(page.getByRole("combobox", { name: "Assignee" }), "jordan reyes", { ...fast, refills: 0 });`),
  ).toEqual({ error: "not_committed" });
});

test("pickValue waits for debounced suggestions that show no loading sign", async ({ page }) => {
  await serve(page, `<form><label>Fruit <input id="fruit" autocomplete="off"></label><div class="suggestions"></div></form>
<script>
const input = document.getElementById("fruit"), box = document.querySelector(".suggestions");
let timer;
input.addEventListener("input", () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    box.innerHTML = ["Apple", "Apricot", "Avocado"].filter((name) => name.toLowerCase().startsWith(input.value.toLowerCase()))
      .map((name) => '<div class="suggestion" data-value="' + name.toLowerCase() + '">' + name + "</div>").join("");
  }, 250);
});
box.addEventListener("click", (event) => { input.value = event.target.textContent; box.innerHTML = ""; });
</script>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Fruit"), "Apricot", fast);`)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Apricot", value: "apricot", rank: "exact", refills: 0 },
  });
});

/**
 * A grid row whose cell editor is an ARIA combobox. A commit sends a save; `reverts` times the
 * grid's refresh, which redraws the editor with the row's old value, answers the save.
 */
const gridEditor = (reverts: "once" | "always") => `
<table><tbody><tr><td>Row 1</td><td id="cell"></td></tr></tbody></table>
<output id="saves">0</output>
<script>
const owners = ["Avery Lee", "Blake Moss", "Casey Ng"];
let saved = "Avery Lee", refreshes = 0;
const draw = (value) => {
  document.getElementById("cell").innerHTML =
    '<input aria-label="Owner" role="combobox" aria-controls="owner-list" autocomplete="off" value="' + value + '">' +
    '<ul id="owner-list" role="listbox" hidden></ul>';
  const input = document.querySelector("[aria-label=Owner]"), list = document.getElementById("owner-list");
  input.addEventListener("input", () => {
    list.hidden = false;
    list.innerHTML = owners.filter((name) => name.toLowerCase().includes(input.value.toLowerCase()))
      .map((name) => '<li role="option">' + name + "</li>").join("");
  });
  list.addEventListener("click", async (event) => {
    input.value = event.target.textContent;
    list.hidden = true;
    const chosen = input.value;
    document.getElementById("saves").textContent++;
    await fetch("/api/save");
    refreshes++;
    if (${JSON.stringify(reverts)} === "always" || refreshes === 1) draw(saved);
    else saved = chosen;
  });
};
draw(saved);
</script>`;

test("pickValue picks again when a grid refresh puts the old value back", async ({ page }) => {
  await serve(page, gridEditor("once"), () => ({ delayMs: 80, body: {} }));
  expect(await call(page, `return await pickValue(page.getByLabel("Owner"), "Casey Ng", fast);`)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Casey Ng", value: "", rank: "exact", refills: 1 },
  });
  await expect(page.getByLabel("Owner")).toHaveValue("Casey Ng");
  await expect(page.locator("#saves")).toHaveText("2");
});

test("pickValue gives up as not_committed after a bounded number of refills", async ({ page }) => {
  await serve(page, gridEditor("always"), () => ({ delayMs: 40, body: {} }));
  expect(await call(page, `return await pickValue(page.getByLabel("Owner"), "Casey Ng", { ...fast, refills: 1 });`)).toEqual({
    error: "not_committed",
  });
  await expect(page.locator("#saves")).toHaveText("2");
});

/** A button that opens a listbox of `options` (`[value, text, title?, disabled?]`). */
const dropdown = (options: readonly (readonly [string, string, string?, boolean?])[]) => `
<form><button type="button" id="pick" aria-label="Customer" aria-haspopup="listbox" aria-expanded="false" aria-controls="customers">Choose</button>
<div id="customers" role="listbox" hidden>${options
  .map(
    ([value, text, title, disabled]) =>
      `<div role="option" data-value="${value}"${title ? ` title="${title}"` : ""}${disabled ? ' aria-disabled="true"' : ""}>${text}</div>`,
  )
  .join("")}</div><input type="hidden" name="customer"></form>
<script>
const button = document.getElementById("pick"), list = document.getElementById("customers");
button.addEventListener("click", () => { list.hidden = !list.hidden; button.setAttribute("aria-expanded", String(!list.hidden)); });
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option || option.getAttribute("aria-disabled") === "true") return;
  button.textContent = option.title || option.innerText.split("\\n")[0];
  document.querySelector("[name=customer]").value = option.dataset.value;
  list.hidden = true;
  button.setAttribute("aria-expanded", "false");
});
</script>`;

test("pickValue matches an option by the name in its title or the value in its data attribute", async ({ page }) => {
  const options = [
    ["ACM-2", "Acme Insur…", "Acme Insurance Group"],
    ["ACM-3", "Acme Indus…", "Acme Industrial Supply"],
  ] as const;
  await serve(page, dropdown(options));
  const customer = 'page.getByRole("button", { name: "Customer" })';
  expect(await call(page, `return await pickValue(${customer}, "Acme Insurance Group", fast);`)).toEqual({
    result: { picked: true, kind: "dropdown", label: "Acme Insur…", value: "ACM-2", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ customer: "ACM-2" });
  expect(await call(page, `return await pickValue(${customer}, "acm-3", fast);`)).toMatchObject({
    result: { picked: true, value: "ACM-3", rank: "normalized" },
  });
  expect(await submitted(page)).toEqual({ customer: "ACM-3" });
});

test("pickValue opens a menu whose given listbox the page adds only once open, with no wait for it first", async ({ page }) => {
  await serve(page, `<form><button type="button" aria-label="Size">Choose</button><input type="hidden" name="size"></form>
<script>
const button = document.querySelector("button");
button.addEventListener("click", () => {
  const list = document.createElement("ul");
  list.id = "sizes";
  list.setAttribute("role", "listbox");
  list.innerHTML = '<li role="option" data-value="s">Small</li><li role="option" data-value="m">Medium</li>';
  list.addEventListener("click", (event) => {
    document.querySelector("[name=size]").value = event.target.dataset.value;
    button.textContent = event.target.textContent;
    list.hidden = true;
  });
  document.body.append(list);
});
</script>`);
  const started = Date.now();
  expect(
    await call(page, `return await pickValue(page.getByRole("button", { name: "Size" }), "Medium", { ...fast, listbox: page.locator("#sizes") });`),
  ).toEqual({ result: { picked: true, kind: "dropdown", label: "Medium", value: "m", rank: "exact", refills: 0 } });
  // Waiting for the listbox before the click took the call's whole budget.
  expect(Date.now() - started).toBeLessThan(4000);
  expect(await submitted(page)).toEqual({ size: "m" });
});

test("pickValue and pickerOptions end with no wait for a given listbox the page removes once it closes", async ({ page }) => {
  await serve(page, `<form><button type="button" aria-label="Size">Choose</button><input type="hidden" name="size"></form>
<script>
const button = document.querySelector("button");
const close = () => document.getElementById("sizes")?.remove();
button.addEventListener("click", () => {
  const list = document.createElement("ul");
  list.id = "sizes";
  list.setAttribute("role", "listbox");
  list.innerHTML = '<li role="option" data-value="s">Small</li><li role="option" data-value="m">Medium</li>';
  list.addEventListener("click", (event) => {
    document.querySelector("[name=size]").value = event.target.dataset.value;
    button.textContent = event.target.textContent;
    close();
  });
  document.body.append(list);
});
document.addEventListener("keydown", (event) => event.key === "Escape" && close());
</script>`);
  let started = Date.now();
  expect(
    await call(page, `return await pickValue(page.getByRole("button", { name: "Size" }), "Medium", { ...fast, listbox: page.locator("#sizes") });`),
  ).toEqual({ result: { picked: true, kind: "dropdown", label: "Medium", value: "m", rank: "exact", refills: 0 } });
  // Waiting for the removed listbox in the reads after the pick took the call's whole budget.
  expect(Date.now() - started).toBeLessThan(4000);
  expect(await submitted(page)).toEqual({ size: "m" });
  await expect(page.getByRole("button", { name: "Size" })).toHaveText("Medium");
  started = Date.now();
  expect(
    await call(page, `return (await pickerOptions(page.getByRole("button", { name: "Size" }), { ...fast, listbox: page.locator("#sizes") })).options.map((option) => option.label);`),
  ).toEqual({ result: ["Small", "Medium"] });
  expect(Date.now() - started).toBeLessThan(4000);
  await expect(page.locator("#sizes")).toHaveCount(0);
});

test("pickValue reports two options with one label as ambiguous, each by its full text", async ({ page }) => {
  await serve(
    page,
    dropdown([
      ["17", "John Smith<br><small>john.s@example.com</small>"],
      ["42", "John Smith<br><small>jsmith@example.org</small>"],
      ["50", "Jane Smith"],
      ["61", "Jon Smithers", "", true],
    ]),
  );
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Customer" }), "John Smith", fast);`)).toEqual({
    result: {
      picked: false,
      reason: "option_ambiguous",
      wanted: "John Smith",
      available: ["John Smith, john.s@example.com", "John Smith, jsmith@example.org", "Jane Smith"],
      matches: ["John Smith, john.s@example.com", "John Smith, jsmith@example.org"],
    },
  });
  expect(await submitted(page)).toEqual({ customer: "" });
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Customer" }), "Jon Smithers", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_disabled", matches: ["Jon Smithers"] },
  });
});

// A place that only a longer name holds among its parts, such as a hotel named after it, is no
// clean match: the options come back, each by its full text, and one passed back is picked.
test("pickValue returns the options by their full text when no match is clean, even with tie first", async ({ page }) => {
  await serve(
    page,
    dropdown([
      ["sq", "Example Square<br>First St, Otherton, IL, US"],
      ["mk", "Example Square<br>Second St, Otherton, IL, US"],
      ["ht", "The Sample Hotel - Example Square, Sample Collection<br>10 Sample St, Exampleton, IL, US"],
    ]),
  );
  const field = 'page.getByRole("button", { name: "Customer" })';
  expect(await call(page, `return await pickValue(${field}, "Example Square, Exampleton, IL", { ...fast, tie: "first" });`)).toEqual({
    result: {
      picked: false,
      reason: "option_unclear",
      wanted: "Example Square, Exampleton, IL",
      available: [
        "Example Square, First St, Otherton, IL, US",
        "Example Square, Second St, Otherton, IL, US",
        "The Sample Hotel - Example Square, Sample Collection, 10 Sample St, Exampleton, IL, US",
      ],
      matches: ["The Sample Hotel - Example Square, Sample Collection, 10 Sample St, Exampleton, IL, US"],
    },
  });
  expect(await submitted(page)).toEqual({ customer: "" });
  expect(await call(page, `return await pickValue(${field}, "Example Square, Second St, Otherton, IL, US", fast);`)).toMatchObject({
    result: { picked: true, value: "mk", rank: "exact" },
  });
  // Options that tie cleanly still take the first with tie first, and one in its town is a place.
  expect(await call(page, `return await pickValue(${field}, "example square", { ...fast, tie: "first" });`)).toMatchObject({
    result: { picked: true, value: "sq", rank: "normalized", tied: ["Example Square, First St, Otherton, IL, US", "Example Square, Second St, Otherton, IL, US"] },
  });
  expect(await call(page, `return await pickValue(${field}, "Example Square, Otherton, IL", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_ambiguous", matches: ["Example Square, First St, Otherton, IL, US", "Example Square, Second St, Otherton, IL, US"] },
  });
});

// The hotel named after the place is a loose match, the place itself being in another town: a
// write asks among the site's options, the hotel first, and picks the answer passed back; a read
// takes it and says it was loose.
test("pickValue in a write lists a loose match first to ask about, and in a read takes it and names it", async ({ page }) => {
  await serve(
    page,
    dropdown([
      ["sq", "Example Square<br>First St, Otherton, WI, US"],
      ["ht", "The Sample Hotel - Example Square, Sample Collection<br>10 Sample St, Exampleton, IL, US"],
    ]),
  );
  const field = 'page.getByRole("button", { name: "Customer" })';
  const hotel = "The Sample Hotel - Example Square, Sample Collection, 10 Sample St, Exampleton, IL, US";
  const asked = await call(page, `return await pickValue(${field}, "Example Square, Exampleton, IL", fast);`, 20, "write");
  expect(asked).toMatchObject({ result: { picked: false, reason: "option_unclear", matches: [hotel] } });
  const { options } = pickChoices((asked as { result: { available: string[]; matches: string[] } }).result);
  expect(options).toEqual([
    { value: hotel, label: hotel },
    { value: "Example Square, First St, Otherton, WI, US", label: "Example Square, First St, Otherton, WI, US" },
  ]);
  expect(await submitted(page)).toEqual({ customer: "" });
  expect(await call(page, `return await pickValue(${field}, ${JSON.stringify(options[0]?.value)}, fast);`, 20, "write")).toMatchObject({
    result: { picked: true, value: "ht", rank: "exact" },
  });
  expect(await callRead(page, `return await pickValue(${field}, "Example Square, Exampleton, IL", fast);`)).toEqual({
    result: { picked: true, kind: "dropdown", label: "The Sample Hotel - Example Square, Sample Collection", value: "ht", rank: "anyOrder", refills: 0, loose: true },
  });
  expect(await submitted(page)).toEqual({ customer: "ht" });
});

// A state's code stands only for its own state, so a write never takes another state for it.
test("pickValue in a write never takes another place for a short word with known forms", async ({ page }) => {
  await serve(page, `<form><label>Store <select name="store">
<option value="">Choose a store</option><option value="mo">Jackson, Missouri</option><option value="tn">Jackson, Tennessee</option>
</select></label></form>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Store"), "Jackson, MS", fast);`, 20, "write")).toMatchObject({
    result: { picked: false, reason: "option_missing" },
  });
  expect(await submitted(page)).toEqual({ store: "" });
});

// The same name written another way is clean, so a write picks it without asking.
test("pickValue in a write picks a name written short, with a hyphen for a space, or without an apostrophe", async ({ page }) => {
  await serve(page, `<form><label>Place <select name="place">
<option value="">Choose a place</option><option value="us">Union Square</option><option value="ut">Union Station</option>
<option value="ex">29 59 Example Ave</option><option value="jo">Joe's on Union Square</option></select></label></form>`);
  const place = 'page.getByLabel("Place")';
  expect(await call(page, `return await pickValue(${place}, "Union Sq", fast);`, 20, "write")).toEqual({
    result: { picked: true, kind: "select", label: "Union Square", value: "us", rank: "alike", refills: 0 },
  });
  expect(await call(page, `return await pickValue(${place}, "29-59 Example Ave", fast);`, 20, "write")).toMatchObject({
    result: { picked: true, value: "ex", rank: "alike" },
  });
  expect(await call(page, `return await pickValue(${place}, "joes on union sq", fast);`, 20, "write")).toMatchObject({
    result: { picked: true, value: "jo", rank: "alike" },
  });
  expect(await submitted(page)).toEqual({ place: "jo" });
});

// A number followed only by the value's own unit, however the site spells, spaces or cases the
// unit, is the value; a count never takes an option in a unit, a pack or a deal.
test("pickValue in a write picks the value's number in its own unit however the site writes it, and none for a count", async ({ page }) => {
  const labels = ["2lb", "2 lbs", "2 pounds", "2 LB"];
  await serve(page, `<form>${labels.map((label, index) => `<label>Weight ${index} <select name="w${index}">
<option value="">Choose</option><option value="kg">2 kg</option><option value="lb">${label}</option></select></label>`).join("")}
<label>Quantity <select name="quantity"><option value="">Choose</option><option value="a">2 lb</option>
<option value="b">Pack of 2</option><option value="c">2-pack</option><option value="d">2 for $5</option></select></label>
<label>Small <select name="small"><option value="">Choose</option><option>.5 lb</option><option>1 lb</option><option>10 lb</option></select></label>
<label>Bit <select name="bit"><option value="">Choose</option><option>.5mm</option><option>.7mm</option><option>0.9mm</option></select></label>
<label>Size <select name="size"><option value="">Choose</option><option>2"</option><option>3 in</option></select></label></form>`);
  for (const [index, label] of labels.entries())
    expect(await call(page, `return await pickValue(page.getByLabel("Weight ${index}"), "2 lb", fast);`, 20, "write")).toEqual({
      result: { picked: true, kind: "select", label, value: "lb", rank: label === "2 LB" ? "normalized" : "alike", refills: 0 },
    });
  expect(await call(page, `return await pickValue(page.getByLabel("Quantity"), "2", fast);`, 20, "write")).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: ["2 lb", "Pack of 2", "2-pack", "2 for $5"] },
  });
  // A decimal's leading point is part of its number, so 5 is never .5, and a state's code is no unit.
  expect(await call(page, `return await pickValue(page.getByLabel("Small"), "5 lb", fast);`, 20, "write")).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: [".5 lb"] },
  });
  for (const [field, wanted] of [["Small", "5 pounds"], ["Bit", "5 mm"], ["Size", "2 Indiana"]])
    expect(await call(page, `return await pickValue(page.getByLabel("${field}"), "${wanted}", fast);`, 20, "write")).toMatchObject({
      result: { picked: false, reason: "option_missing" },
    });
  expect(await submitted(page)).toEqual({ w0: "lb", w1: "lb", w2: "lb", w3: "lb", quantity: "", small: "", bit: "", size: "" });
});

// A read takes a name holding the value among other words, and says so; a write, or code the
// runtime declared nothing for, lists it to ask about.
test("pickValue in a read takes a product holding the value among other words, and a write lists it", async ({ page }) => {
  await serve(page, `<form><label>Product <select name="product">
<option value="">Choose a product</option><option value="ab">Apple Bag</option><option value="bb">Banana Bunch</option></select></label></form>`);
  const product = 'page.getByLabel("Product")';
  expect(await call(page, `return await pickValue(${product}, "banana", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: ["Banana Bunch"] },
  });
  expect(await callRead(page, `return await pickValue(${product}, "banana", fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "Banana Bunch", value: "bb", rank: "words", refills: 0, loose: true },
  });
  expect(await submitted(page)).toEqual({ product: "bb" });
});

// The site's search answers the typed text: its first result is taken in a read when it shares a
// word with the value, listed to ask about in a write, and never taken when it shares none.
test("pickValue takes the site's first search result that shares a word only in a read, and none that shares no word", async ({ page }) => {
  const results: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
    "push mower": [["mb", "Mower Blade 21 in"], ["gh", "Garden Hose"]],
    "lawn mower": [["gh", "Garden Hose"], ["lb", "Leaf Blower"]],
  };
  await serve(page, remoteAutocomplete.replace(/Country/g, "Product"), (params) => ({
    delayMs: 100,
    body: (results[params.get("q") ?? ""] ?? []).map(([code, name]) => ({ code, name })),
  }));
  const product = 'page.getByRole("combobox", { name: "Product" })';
  expect(await call(page, `return await pickValue(${product}, "push mower", fast);`, 20, "write")).toMatchObject({
    result: { picked: false, reason: "option_unclear", matches: ["Mower Blade 21 in"] },
  });
  expect(await callRead(page, `return await pickValue(${product}, "lawn mower", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_missing", available: ["Garden Hose", "Leaf Blower"] },
  });
  expect(await callRead(page, `return await pickValue(${product}, "push mower", fast);`)).toEqual({
    result: { picked: true, kind: "typeahead", label: "Mower Blade 21 in", value: "mb", rank: "searched", refills: 0, loose: true },
  });
  expect(await submitted(page)).toEqual({ country: "mb" });
});

test("pickValue with tie first takes the first of the options that tie, in the site's order, and names them", async ({ page }) => {
  await serve(page, `<form><label>City <select name="city">
<option value="">Choose a city</option><option value="spf-il">Springfield, Illinois</option>
<option value="spf-mo">Springfield, Missouri</option><option value="shb">Shelbyville</option></select></label></form>`);
  const city = 'page.getByLabel("City")';
  // Without the option a tie is refused, as before.
  expect(await call(page, `return await pickValue(${city}, "Springfield", fast);`)).toEqual({
    result: {
      picked: false,
      reason: "option_ambiguous",
      wanted: "Springfield",
      available: ["Springfield, Illinois", "Springfield, Missouri", "Shelbyville"],
      matches: ["Springfield, Illinois", "Springfield, Missouri"],
    },
  });
  expect(await submitted(page)).toEqual({ city: "" });
  expect(await call(page, `return await pickValue(${city}, "Springfield", { ...fast, tie: "first" });`)).toEqual({
    result: {
      picked: true,
      kind: "select",
      label: "Springfield, Illinois",
      value: "spf-il",
      rank: "leading",
      refills: 0,
      tied: ["Springfield, Illinois", "Springfield, Missouri"],
    },
  });
  expect(await submitted(page)).toEqual({ city: "spf-il" });
  // One match is picked as before, with no tie to report, and a value the site lacks is still refused.
  expect(await call(page, `return await pickValue(${city}, "Shelbyville", { ...fast, tie: "first" });`)).toEqual({
    result: { picked: true, kind: "select", label: "Shelbyville", value: "shb", rank: "exact", refills: 0 },
  });
  expect(await call(page, `return await pickValue(${city}, "Capital City", { ...fast, tie: "first" });`)).toEqual({
    result: {
      picked: false,
      reason: "option_missing",
      wanted: "Capital City",
      available: ["Springfield, Illinois", "Springfield, Missouri", "Shelbyville"],
      matches: [],
    },
  });
  expect(await submitted(page)).toEqual({ city: "shb" });
});

test("pickValue takes the first of an option listed twice, and still refuses options with one label and other values", async ({ page }) => {
  await serve(page, `<form><label>Country <select name="country"><option value="">Choose a country</option>
<option value="US">United States</option><option value="CA">Canada</option><option value="US">United States</option></select></label>
<label>Branch <select name="branch"><option value="">Choose a branch</option>
<option value="b-40">Springfield</option><option value="b-12">Springfield</option></select></label></form>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Country"), "United States", fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "United States", value: "US", rank: "exact", refills: 0 },
  });
  expect(await call(page, `return await page.getByLabel("Country").evaluate((select) => select.selectedIndex);`)).toEqual({ result: 1 });
  expect(await call(page, `return await pickValue(page.getByLabel("Branch"), "Springfield", fast);`)).toEqual({
    result: {
      picked: false,
      reason: "option_ambiguous",
      wanted: "Springfield",
      available: ["Springfield [b-40]", "Springfield [b-12]"],
      matches: ["Springfield [b-40]", "Springfield [b-12]"],
    },
  });
  // An option listed twice is one option among those available, and one passed back as listed is picked.
  expect(await call(page, `return (await pickValue(page.getByLabel("Country"), "Mexico", fast)).available;`)).toEqual({ result: ["United States", "Canada"] });
  expect(await call(page, `return await pickValue(page.getByLabel("Branch"), "Springfield [b-12]", fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "Springfield", value: "b-12", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ country: "US", branch: "b-12" });
});

test("pickValue takes a city whose name before its comma is the value over one holding it as a word, with or without tie first", async ({ page }) => {
  await serve(page, `<form><label>City <select name="city">
<option value="">Choose a city</option><option value="nyc">New York</option>
<option value="yrk">York, UK</option><option value="ykt">Yorktown</option><option value="spf">Springfield, IL, USA</option>
<option value="aus">Austin, TX, USA</option></select></label></form>`);
  const city = 'page.getByLabel("City")';
  // York, UK is York before its comma, while New York only holds York as a word, so nothing ties.
  expect(await call(page, `return await pickValue(${city}, "York", fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "York, UK", value: "yrk", rank: "leading", refills: 0 },
  });
  expect(await call(page, `return await pickValue(${city}, "Springfield", fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "Springfield, IL, USA", value: "spf", rank: "leading", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ city: "spf" });
  // The value may itself run to a later comma of the name.
  expect(await call(page, `return await pickValue(${city}, "Austin, TX", fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "Austin, TX, USA", value: "aus", rank: "leading", refills: 0 },
  });
  expect(await call(page, `return await pickValue(${city}, "York", { ...fast, tie: "first" });`)).toEqual({
    result: { picked: true, kind: "select", label: "York, UK", value: "yrk", rank: "leading", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ city: "yrk" });
  expect(await call(page, `return await pickValue(${city}, "New York", fast);`)).toEqual({
    result: { picked: true, kind: "select", label: "New York", value: "nyc", rank: "exact", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ city: "nyc" });
});

test("pickValue with tie first picks options with one label by position, skipping a greyed-out one", async ({ page }) => {
  await serve(page, `<form>
<label>Branch <select name="branch"><option value="">Choose a branch</option>
<option value="b-40">Springfield</option><option value="b-12">Springfield</option><option value="b-7">Shelbyville</option></select></label>
<label>Depot <select name="depot"><option value="">Choose a depot</option>
<option value="d-1" disabled>Springfield</option><option value="d-2">Springfield</option><option value="d-3">Springfield</option></select></label>
<label>Yard <select name="yard"><option value="">Choose a yard</option>
<option value="y-1" disabled>Springfield</option><option value="y-2" disabled>Springfield</option><option value="y-3">Shelbyville</option></select></label>
</form>`);
  const tie = '{ ...fast, tie: "first" }';
  expect(await call(page, `return await pickValue(page.getByLabel("Branch"), "Springfield", ${tie});`)).toEqual({
    result: {
      picked: true,
      kind: "select",
      label: "Springfield",
      value: "b-40",
      rank: "exact",
      refills: 0,
      tied: ["Springfield [b-40]", "Springfield [b-12]"],
    },
  });
  expect(await call(page, `return await pickValue(page.getByLabel("Depot"), "Springfield", ${tie});`)).toEqual({
    result: {
      picked: true,
      kind: "select",
      label: "Springfield",
      value: "d-2",
      rank: "exact",
      refills: 0,
      tied: ["Springfield [d-1]", "Springfield [d-2]", "Springfield [d-3]"],
    },
  });
  // Every tied option greyed out is a value the site does not offer now.
  expect(await call(page, `return await pickValue(page.getByLabel("Yard"), "Springfield", ${tie});`)).toEqual({
    result: {
      picked: false,
      reason: "option_disabled",
      wanted: "Springfield",
      available: ["Shelbyville"],
      matches: ["Springfield [y-1]", "Springfield [y-2]"],
    },
  });
  expect(await submitted(page)).toEqual({ branch: "b-40", depot: "d-2", yard: "" });
});

test("pickValue leaves a greyed-out option out of the ones that tie, so a refusal lists only what a caller can choose", async ({ page }) => {
  await serve(page, `<form><label>Town <select name="town"><option value="">Choose...</option>
<option value="e" disabled>Springfield, East</option><option value="w">Springfield, West</option><option value="n">Springfield, North</option></select></label>
<label>Yard <select name="yard"><option value="">Choose...</option>
<option value="e" disabled>Springfield, East</option><option value="w" disabled>Springfield, West</option><option value="s">Shelbyville</option></select></label></form>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Town"), "Springfield", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_ambiguous", matches: ["Springfield, West", "Springfield, North"] },
  });
  // None of the ones that tie can be chosen: the site does not offer the value now.
  expect(await call(page, `return await pickValue(page.getByLabel("Yard"), "Springfield", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_disabled", available: ["Shelbyville"] },
  });
});

test("pickValue with tie first clicks the first of identical options in a dropdown, not one found again by its label", async ({ page }) => {
  // The options carry no value, so only their position tells them apart; the page records the
  // position of the one clicked.
  await serve(page, `<form><button type="button" id="pick" aria-label="Office" aria-haspopup="listbox" aria-expanded="false" aria-controls="offices">Choose</button>
<div id="offices" role="listbox" hidden><div role="option">Shelbyville</div><div role="option">Springfield</div><div role="option">Springfield</div></div>
<input type="hidden" name="office"></form>
<script>
const button = document.getElementById("pick"), list = document.getElementById("offices");
button.addEventListener("click", () => { list.hidden = !list.hidden; button.setAttribute("aria-expanded", String(!list.hidden)); });
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option) return;
  button.textContent = option.textContent;
  document.querySelector("[name=office]").value = String([...list.children].indexOf(option));
  list.hidden = true;
  button.setAttribute("aria-expanded", "false");
});
</script>`);
  const office = 'page.getByRole("button", { name: "Office" })';
  expect(await call(page, `return await pickValue(${office}, "Springfield", fast);`)).toEqual({
    result: { picked: false, reason: "option_ambiguous", wanted: "Springfield", available: ["Shelbyville", "Springfield"], matches: ["Springfield", "Springfield"] },
  });
  expect(await submitted(page)).toEqual({ office: "" });
  expect(await call(page, `return await pickValue(${office}, "Springfield", { ...fast, tie: "first" });`)).toEqual({
    result: { picked: true, kind: "dropdown", label: "Springfield", value: "", rank: "exact", refills: 0, tied: ["Springfield", "Springfield"] },
  });
  expect(await submitted(page)).toEqual({ office: "1" });
});

test("pickValue with tie first clicks the first enabled of identical options in a dropdown when the first is greyed out", async ({ page }) => {
  // The options carry no value and share one label, so only their position tells them apart; the
  // first is greyed out and ignores clicks, and the page records the position of the one clicked.
  await serve(page, `<form><button type="button" id="pick" aria-label="Office" aria-haspopup="listbox" aria-expanded="false" aria-controls="offices">Choose</button>
<div id="offices" role="listbox" hidden><div role="option">Shelbyville</div><div role="option" aria-disabled="true">Springfield</div><div role="option">Springfield</div><div role="option">Springfield</div></div>
<input type="hidden" name="office"></form>
<script>
const button = document.getElementById("pick"), list = document.getElementById("offices");
button.addEventListener("click", () => { list.hidden = !list.hidden; button.setAttribute("aria-expanded", String(!list.hidden)); });
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  if (!option || option.getAttribute("aria-disabled") === "true") return;
  button.textContent = option.textContent;
  document.querySelector("[name=office]").value = String([...list.children].indexOf(option));
  list.hidden = true;
  button.setAttribute("aria-expanded", "false");
});
</script>`);
  const office = 'page.getByRole("button", { name: "Office" })';
  expect(await call(page, `return await pickValue(${office}, "Springfield", { ...fast, tie: "first" });`)).toEqual({
    result: { picked: true, kind: "dropdown", label: "Springfield", value: "", rank: "exact", refills: 0, tied: ["Springfield", "Springfield", "Springfield"] },
  });
  expect(await submitted(page)).toEqual({ office: "2" });
});

test("pickValue scrolls a virtualized list to an option it has not rendered yet", async ({ page }) => {
  await serve(page, `<form><button type="button" aria-label="Item" aria-haspopup="listbox" aria-controls="items" aria-expanded="false">Choose</button>
<div id="items" role="listbox" hidden style="height:200px;overflow-y:auto;position:relative">
<div id="spacer" style="position:relative"></div></div><input type="hidden" name="item"></form>
<script>
const button = document.querySelector("button"), list = document.getElementById("items"), spacer = document.getElementById("spacer");
const total = 200, height = 24;
spacer.style.height = total * height + "px";
// Only the rows in view, and a few beyond, are in the page.
const render = () => {
  const first = Math.max(0, Math.floor(list.scrollTop / height) - 2);
  spacer.innerHTML = "";
  for (let index = first; index < Math.min(total, first + 20); index++)
    spacer.insertAdjacentHTML("beforeend", '<div role="option" data-value="i' + index + '" style="position:absolute;top:' + index * height + 'px;height:' + height + 'px">Item ' + index + "</div>");
};
list.addEventListener("scroll", render);
button.addEventListener("click", () => { list.hidden = false; button.setAttribute("aria-expanded", "true"); render(); });
list.addEventListener("click", (event) => {
  const option = event.target.closest("[role=option]");
  button.textContent = option.textContent;
  document.querySelector("[name=item]").value = option.dataset.value;
  list.hidden = true;
  button.setAttribute("aria-expanded", "false");
});
</script>`);
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Item" }), "Item 150", fast);`)).toMatchObject({
    result: { picked: true, label: "Item 150", value: "i150", rank: "exact" },
  });
  expect(await submitted(page)).toEqual({ item: "i150" });
});

test("pickValue scrolls a list that loads more options from the site as it scrolls", async ({ page }) => {
  await serve(
    page,
    `<form><button type="button" aria-label="Region" aria-haspopup="listbox" aria-controls="regions" aria-expanded="false">Choose</button>
<ul id="regions" role="listbox" hidden style="height:150px;overflow-y:auto;margin:0"></ul></form>
<script>
const button = document.querySelector("button"), list = document.getElementById("regions");
let next = 0, busy = false;
const more = async () => {
  if (busy || next >= 100) return;
  busy = true;
  list.setAttribute("aria-busy", "true");
  const names = await (await fetch("/api/regions?from=" + next)).json();
  list.insertAdjacentHTML("beforeend", names.map((name) => '<li role="option" style="height:20px">' + name + "</li>").join(""));
  next += names.length;
  list.removeAttribute("aria-busy");
  busy = false;
};
list.addEventListener("scroll", () => { if (list.scrollTop + list.clientHeight >= list.scrollHeight - 10) more(); });
button.addEventListener("click", () => { list.hidden = false; button.setAttribute("aria-expanded", "true"); if (next === 0) more(); });
list.addEventListener("click", (event) => { button.textContent = event.target.textContent; list.hidden = true; button.setAttribute("aria-expanded", "false"); });
</script>`,
    (params) => {
      const from = Number(params.get("from"));
      return { delayMs: 60, body: Array.from({ length: 20 }, (_, index) => `Region ${from + index}`) };
    },
  );
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Region" }), "Region 87", fast);`)).toMatchObject({
    result: { picked: true, label: "Region 87" },
  });
  await expect(page.getByRole("button", { name: "Region" })).toHaveText("Region 87");
});

/**
 * A dropdown of `total` locations the site sends 100 at a time, the next page once the list scrolls
 * to its bottom, asked for `lateMs` after it does. With a search box, it lists the locations holding
 * the box's text. `window.pages` counts the pages of the whole list it asked for.
 */
const locations = (search: boolean, lateMs = 0, total = 3000) => `<form><button type="button" aria-label="Location" aria-haspopup="listbox" aria-controls="location-popup" aria-expanded="false">Choose</button>
<div id="location-popup" hidden>${search ? '<input aria-label="Find location" autocomplete="off">' : ""}
<ul role="listbox" id="locations" style="height:200px;overflow-y:auto;margin:0;padding:0"></ul></div></form>
<script>
const button = document.querySelector("button"), popup = document.getElementById("location-popup"), list = document.getElementById("locations"), search = popup.querySelector("input");
const rows = async (from, q) => (await (await fetch("/api/locations?from=" + from + "&q=" + encodeURIComponent(q))).json())
  .map((name) => '<li role="option" style="height:20px">' + name + "</li>").join("");
window.pages = 0;
let next = 0, busy = false;
const more = async () => {
  if (busy || next >= ${total} || search?.value) return;
  busy = true;
  if (next > 0) await new Promise((resolve) => setTimeout(resolve, ${lateMs}));
  window.pages++;
  list.insertAdjacentHTML("beforeend", await rows(next, ""));
  next += 100;
  busy = false;
};
list.addEventListener("scroll", () => { if (list.scrollTop + list.clientHeight >= list.scrollHeight - 10) more(); });
button.addEventListener("click", () => { popup.hidden = false; button.setAttribute("aria-expanded", "true"); if (next === 0) more(); });
search?.addEventListener("input", async () => { list.innerHTML = await rows(0, search.value); });
list.addEventListener("click", (event) => { button.textContent = event.target.textContent; popup.hidden = true; button.setAttribute("aria-expanded", "false"); });
</script>`;
const locationApi: Api = (params) => {
  const query = (params.get("q") ?? "").toLowerCase();
  const from = Number(params.get("from"));
  const names = Array.from({ length: 3000 }, (_, index) => `Location ${index + 1}`).filter((name) => name.toLowerCase().includes(query));
  return { body: names.slice(from, from + 100) };
};

test("pickValue reads a long list with no search box to its end, or fails as options_loading, never refusing from part of it", async ({ page }) => {
  test.setTimeout(90_000);
  await serve(page, locations(false), locationApi);
  // Read to its end, the list gives the value; a slower machine may run out of time first.
  const read = await call(
    page,
    `try { const { picked, label } = await pickValue(page.getByRole("button", { name: "Location" }), "Location 2500", { ...fast, timeout: 40000 }); return { picked, label }; }
    catch (error) { return { failed: error.message }; }`,
    60,
  );
  expect([{ picked: true, label: "Location 2500" }, { failed: "options_loading" }]).toContainEqual(read.result);
  await page.reload();
  expect(
    await call(
      page,
      `try { return await pickValue(page.getByRole("button", { name: "Location" }), "Location 2500", { ...fast, timeout: 3000 }); }
      catch (error) { return { name: error.name, message: error.message, listRead: error.loading?.listRead > 0 }; }`,
    ),
  ).toEqual({ result: { name: "PickerFailure", message: "options_loading", listRead: true } });
});

test("pickValue narrows a list longer than 50 options with its search box once the first lack the value", async ({ page }) => {
  await serve(page, locations(true), locationApi);
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Location" }), "Location 2500", fast);`)).toMatchObject({
    result: { picked: true, label: "Location 2500", rank: "exact" },
  });
  await expect(page.getByRole("button", { name: "Location" })).toHaveText("Location 2500");
  // One page of the whole list, then the search: never scrolled on through it.
  expect(await page.evaluate(() => (window as unknown as { pages: number }).pages)).toBe(1);
  // A value among the first 50 is still searched for, so an option that ties further down shows.
  await page.reload();
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Location" }), "Location 20", fast);`)).toMatchObject({
    result: { picked: true, label: "Location 20", rank: "exact" },
  });
  expect(await page.getByLabel("Find location").inputValue()).toBe("Location 20");
});

// A search that shows only a looser match than the list showed leaves the list's clean match, which
// shows again once the search box is emptied.
test("pickValue keeps a clean match the list showed when its search box finds only a looser one", async ({ page }) => {
  const names = ["Union Sq", "Union Square Park", "Harbor Point", "Elm Grove"];
  await serve(page, locations(true, 0, names.length), (params) => {
    const query = (params.get("q") ?? "").toLowerCase();
    return { body: Number(params.get("from")) > 0 ? [] : names.filter((name) => name.toLowerCase().includes(query)) };
  });
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Location" }), "Union Square", fast);`, 20, "write")).toMatchObject({
    result: { picked: true, label: "Union Sq", rank: "alike" },
  });
  await expect(page.getByRole("button", { name: "Location" })).toHaveText("Union Sq");
});

test("pickValue waits for the next page a scroll asks for a moment late before calling the list's end", async ({ page }) => {
  await serve(page, locations(false, 250, 300), locationApi);
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Location" }), "Location 250");`)).toMatchObject({
    result: { picked: true, label: "Location 250" },
  });
});

test("pickValue works inside a shadow root", async ({ page }) => {
  await serve(page, `<form><picker-box></picker-box></form>
<script>
customElements.define("picker-box", class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = '<label>Team <input role="combobox" aria-controls="teams" autocomplete="off"></label><ul id="teams" role="listbox" hidden></ul>';
    const input = root.querySelector("input"), list = root.getElementById("teams");
    input.addEventListener("input", () => {
      list.hidden = false;
      list.innerHTML = ["Design", "Data", "Development"].filter((name) => name.toLowerCase().startsWith(input.value.toLowerCase()))
        .map((name) => '<li role="option">' + name + "</li>").join("");
    });
    list.addEventListener("click", (event) => { input.value = event.target.textContent; list.hidden = true; });
  }
});
</script>`);
  expect(await call(page, `return await pickValue(page.getByRole("combobox", { name: "Team" }), "Data", fast);`)).toMatchObject({
    result: { picked: true, label: "Data", rank: "exact" },
  });
  await expect(page.getByRole("combobox", { name: "Team" })).toHaveValue("Data");
});

test("pickValue works inside an iframe", async ({ page }) => {
  await serve(page, `<iframe src="/frame" style="width:400px;height:300px"></iframe>`, undefined, { "/frame": combobox });
  expect(
    await call(page, `return await pickValue(page.frameLocator("iframe").getByRole("combobox", { name: "Assignee" }), "Quinn Avery", fast);`),
  ).toMatchObject({ result: { picked: true, label: "Quinn Avery", value: "5" } });
  await expect(page.frameLocator("iframe").locator("[name=person]")).toHaveValue("5");
});

/** A combobox whose options ignore the mouse: ArrowDown moves the active option, Enter commits. */
const keyboardOnly = `
<form><label>Priority <input id="priority" role="combobox" aria-controls="levels" aria-expanded="false" autocomplete="off"></label>
<ul id="levels" role="listbox" hidden></ul><input type="hidden" name="priority"></form>
<script>
const input = document.getElementById("priority"), list = document.getElementById("levels");
const levels = ["Low", "Normal", "High", "Urgent"];
let active = -1;
const draw = () => {
  const shown = levels.filter((name) => name.toLowerCase().includes(input.value.toLowerCase()));
  list.innerHTML = shown.map((name, index) => '<li role="option" id="lvl-' + index + '"' + (index === active ? ' class="is-active"' : "") + ">" + name + "</li>").join("");
  input.setAttribute("aria-activedescendant", active >= 0 ? "lvl-" + active : "");
  list.hidden = false;
  input.setAttribute("aria-expanded", "true");
};
input.addEventListener("input", () => { active = -1; draw(); });
input.addEventListener("keydown", (event) => {
  const count = list.querySelectorAll("[role=option]").length;
  if (event.key === "ArrowDown") { active = Math.min(count - 1, active + 1); draw(); event.preventDefault(); }
  if (event.key === "Enter" && active >= 0) {
    input.value = list.querySelectorAll("[role=option]")[active].textContent;
    document.querySelector("[name=priority]").value = input.value;
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    event.preventDefault();
  }
});
</script>`;

test("pickValue falls back to ArrowDown and Enter when a click does not commit", async ({ page }) => {
  await serve(page, keyboardOnly);
  expect(await call(page, `return await pickValue(page.getByLabel("Priority"), "High", fast);`)).toMatchObject({
    result: { picked: true, label: "High", refills: 1 },
  });
  expect(await submitted(page)).toEqual({ priority: "High" });
});

test("pickValue selects with the keyboard alone when asked", async ({ page }) => {
  await serve(page, keyboardOnly);
  expect(await call(page, `return await pickValue(page.getByLabel("Priority"), "Urgent", { ...fast, commit: "keyboard" });`)).toMatchObject({
    result: { picked: true, label: "Urgent", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ priority: "Urgent" });
});

test("pickValue blurs the field when the site commits a choice only on blur", async ({ page }) => {
  await serve(page, `<form><label>Airport <input id="airport" autocomplete="off"></label>
<ul id="airports" role="listbox"></ul><output id="chosen"></output></form>
<script>
const input = document.getElementById("airport"), list = document.getElementById("airports");
const airports = ["Oslo (OSL)", "Osaka (KIX)"];
input.addEventListener("input", () => {
  list.innerHTML = airports.filter((name) => name.toLowerCase().includes(input.value.toLowerCase())).map((name) => '<li role="option">' + name + "</li>").join("");
});
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => { input.value = event.target.textContent; list.innerHTML = ""; });
// The choice counts only once the field loses focus holding a listed name.
input.addEventListener("blur", () => { if (airports.includes(input.value)) document.getElementById("chosen").textContent = input.value; });
</script>`);
  expect(
    await call(page, `return await pickValue(page.getByLabel("Airport"), "Oslo (OSL)", { ...fast, committed: page.locator("#chosen") });`),
  ).toMatchObject({ result: { picked: true, label: "Oslo (OSL)", rank: "exact", refills: 0 } });
  await expect(page.locator("#chosen")).toHaveText("Oslo (OSL)");
});

/** A grid cell editor that saves only when Tab leaves it. */
const tabCommit = `
<table><tr><td><input aria-label="Status" role="combobox" aria-controls="statuses" autocomplete="off"><ul id="statuses" role="listbox" hidden></ul></td>
<td id="status-cell">Open</td><td><input aria-label="Notes"></td></tr></table>
<script>
const input = document.querySelector("[aria-label=Status]"), list = document.getElementById("statuses");
const statuses = ["Open", "In progress", "Closed"];
let active = -1;
const draw = () => {
  const shown = statuses.filter((name) => name.toLowerCase().includes(input.value.toLowerCase()));
  list.innerHTML = shown.map((name, index) => '<li role="option" id="st-' + index + '">' + name + "</li>").join("");
  input.setAttribute("aria-activedescendant", active >= 0 ? "st-" + active : "");
  list.hidden = false;
};
input.addEventListener("input", () => { active = -1; draw(); });
list.addEventListener("mousedown", (event) => event.preventDefault());
list.addEventListener("click", (event) => { input.value = event.target.textContent; list.hidden = true; });
input.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown") { active++; draw(); event.preventDefault(); }
  if (event.key === "Enter" && active >= 0) { input.value = list.querySelectorAll("li")[active].textContent; list.hidden = true; event.preventDefault(); }
  if (event.key === "Tab" && statuses.includes(input.value)) document.getElementById("status-cell").textContent = input.value;
});
</script>`;

test("pickValue presses Tab to commit when asked, and tries Tab on a refill when it was not", async ({ page }) => {
  await serve(page, tabCommit);
  const cell = 'page.locator("#status-cell")';
  expect(
    await call(page, `return await pickValue(page.getByLabel("Status"), "Closed", { ...fast, blur: "tab", committed: ${cell} });`),
  ).toMatchObject({ result: { picked: true, label: "Closed", refills: 0 } });
  await expect(page.locator("#status-cell")).toHaveText("Closed");
  expect(
    await call(page, `return await pickValue(page.getByLabel("Status"), "In progress", { ...fast, committed: ${cell} });`),
  ).toMatchObject({ result: { picked: true, label: "In progress", refills: 1 } });
  await expect(page.locator("#status-cell")).toHaveText("In progress");
});

test("pickValue opens a dropdown built from plain divs and reads the choice back from it", async ({ page }) => {
  await serve(page, `<form><div class="field"><span>Size</span>
<div class="dd" id="size" tabindex="0">Pick a size</div>
<div class="dd-menu" style="display:none;border:1px solid #999">
  <div class="dd-item" data-value="s"><span class="dd-item-label">Small</span></div>
  <div class="dd-item" data-value="m"><span class="dd-item-label">Medium</span></div>
  <div class="dd-item" data-value="l"><span class="dd-item-label">Large</span></div>
</div></div><input type="hidden" name="size"></form>
<script>
const control = document.getElementById("size"), menu = document.querySelector(".dd-menu");
control.addEventListener("click", () => { menu.style.display = menu.style.display === "none" ? "block" : "none"; });
menu.addEventListener("click", (event) => {
  const item = event.target.closest(".dd-item");
  control.textContent = item.textContent.trim();
  document.querySelector("[name=size]").value = item.dataset.value;
  menu.style.display = "none";
});
</script>`);
  expect(await call(page, `return await pickValue(page.locator("#size"), "medium", fast);`)).toEqual({
    result: { picked: true, kind: "dropdown", label: "Medium", value: "m", rank: "normalized", refills: 0 },
  });
  expect(await submitted(page)).toEqual({ size: "m" });
});

test("pickValue never picks an Add or Create row for a value the list lacks", async ({ page }) => {
  await serve(page, `<form><label>Vendor <input id="vendor" role="combobox" aria-controls="vendors" autocomplete="off"></label>
<ul id="vendors" role="listbox"></ul></form>
<script>
const input = document.getElementById("vendor"), list = document.getElementById("vendors");
input.addEventListener("input", () => {
  const names = ["Northwind Traders", "Contoso Supplies"].filter((name) => name.toLowerCase().includes(input.value.toLowerCase()));
  list.innerHTML = names.map((name) => '<li role="option">' + name + "</li>").join("") +
    '<li role="option" class="create-option">Add "' + input.value + '"</li>';
});
</script>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Vendor"), "Fabrikam", fast);`)).toEqual({
    result: { picked: false, reason: "option_missing", wanted: "Fabrikam", available: [], matches: [] },
  });
});

test("pickValue fails fast as popup_missing when the control opens nothing", async ({ page }) => {
  await serve(page, `<button type="button" aria-label="Broken" aria-haspopup="listbox">Choose</button>`);
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Broken" }), "Anything", fast);`)).toEqual({
    error: "popup_missing",
  });
});

test("pickValue fails as options_loading when the list never finishes loading", async ({ page }) => {
  await serve(page, `<label>Account <input id="account" autocomplete="off"></label><div id="box"></div>
<script>document.getElementById("account").addEventListener("input", () => {
  document.getElementById("box").innerHTML = '<div class="spinner" role="progressbar" style="width:20px;height:20px">…</div>';
});</script>`);
  // The reason stays fixed, as code compares it; the stack's first line, which a host logs, and
  // the failure's loading say what still showed: kinds and counts, never the page's text.
  expect(await callFailure(page, `return await pickValue(page.getByLabel("Account"), "Savings", { ...fast, timeout: 2000 });`)).toEqual({
    error: "options_loading",
    stack: "PickerFailure: options_loading (1 new loading sign: progress bar (div) on the page)",
  });
  expect(
    await call(
      page,
      `try { await pickValue(page.getByLabel("Account"), "Savings", { ...fast, timeout: 2000 }); }
      catch (error) { return { name: error.name, message: error.message, loading: error.loading }; }`,
    ),
  ).toEqual({
    result: {
      name: "PickerFailure",
      message: "options_loading",
      loading: {
        signs: 1,
        kinds: [{ sign: "progressbar", tag: "div", where: "page" }],
        rows: 0,
        listBusy: false,
        requests: 0,
        requestTypes: [],
        oldestRequestMs: 0,
        answered: null,
      },
    },
  });
});

test("pickValue's options_loading names the requests its typing started that never answered", async ({ page }) => {
  await serve(
    page,
    `<label>Account <input id="account" autocomplete="off"></label><ul id="accounts" role="listbox"></ul>
<script>document.getElementById("account").addEventListener("input", (event) => { fetch("/accounts?q=" + encodeURIComponent(event.target.value)); });</script>`,
    () => ({ body: [], delayMs: 5000 }),
  );
  const failed = await callFailure(page, `return await pickValue(page.getByLabel("Account"), "Savings", { ...fast, timeout: 2000 });`);
  expect(failed.error).toBe("options_loading");
  expect(failed.stack).toMatch(/^PickerFailure: options_loading \(7 requests it started in flight \(fetch, the oldest \d+\.\d s\)\)$/u);
});

test("pickValue waits for a site's own answered signal when given one", async ({ page }) => {
  await serve(page, `<label>Code <input id="code" role="combobox" aria-controls="codes" autocomplete="off"></label>
<ul id="codes" role="listbox" data-query=""></ul>
<script>
const input = document.getElementById("code"), list = document.getElementById("codes");
input.addEventListener("input", () => {
  // The old options stay until the new answer for what was typed, which arrives in two parts.
  const query = input.value;
  setTimeout(() => { list.insertAdjacentHTML("beforeend", '<li role="option">' + query + '-A</li>'); }, 150);
  setTimeout(() => { list.innerHTML = '<li role="option">' + query + '</li><li role="option">' + query + '-B</li>'; list.dataset.query = query; }, 450);
});
list.addEventListener("click", (event) => { input.value = event.target.textContent; list.innerHTML = ""; });
</script>`);
  expect(
    await call(
      page,
      `return await pickValue(page.getByLabel("Code"), "ZX9", { ...fast, answered: async (popup, query) => (await popup.getAttribute("data-query")) === query });`,
    ),
  ).toMatchObject({ result: { picked: true, label: "ZX9", rank: "exact" } });
});

// The answer can land after the picker read the list and before answered() looks at the marker:
// answered() is then true while the options read are still the older answer's. Here the site's
// answer lands exactly then, as answered() starts its look, once the older answer has held still.
test("pickValue never ranks options it read before the site's answered signal turned true", async ({ page }) => {
  await serve(page, `<label>Code <input id="code" role="combobox" aria-controls="codes" autocomplete="off"></label>
<ul id="codes" role="listbox" data-query=""></ul>
<script>
const input = document.getElementById("code"), list = document.getElementById("codes");
const show = (query, names) => { list.innerHTML = names.map((name) => '<li role="option">' + name + "</li>").join(""); list.dataset.query = query; };
let typed = "", typedAt = 0;
// An older query's answer shows at once; the answer for what was typed waits for answerLate.
input.addEventListener("input", () => { typed = input.value; typedAt = Date.now(); show("ZX", ["ZX10", "ZX9 Legacy"]); });
window.answerLate = () => { if (list.dataset.query !== typed && Date.now() - typedAt >= 1000) show(typed, [typed, typed + " Legacy"]); };
list.addEventListener("click", (event) => { input.value = event.target.textContent; list.innerHTML = ""; });
</script>`);
  expect(
    await call(
      page,
      `return await pickValue(page.getByLabel("Code"), "ZX9", { ...fast, answered: async (popup, query) => {
        await popup.evaluate(() => window.answerLate());
        return (await popup.getAttribute("data-query")) === query;
      } });`,
    ),
  ).toMatchObject({ result: { picked: true, label: "ZX9", rank: "exact" } });
});

test("pickValue fails as timeout, a fixed reason, when its control never shows", async ({ page }) => {
  await serve(page, `<p>No picker here</p>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Missing"), "Anything", { ...fast, timeout: 500 });`)).toEqual({
    error: "timeout",
  });
});

test("pickValue never presses Enter in a form when no option became active, so the form is not submitted", async ({ page }) => {
  await serve(page, `<form id="ticket"><label>Severity <input id="severity" role="combobox" aria-controls="levels" autocomplete="off"></label>
<ul id="levels" role="listbox" hidden></ul><button type="submit">Save</button></form><output id="submits">0</output>
<script>
const input = document.getElementById("severity"), list = document.getElementById("levels");
// The saved choice is marked selected; clicks and keys change nothing.
input.addEventListener("input", () => {
  list.hidden = false;
  list.innerHTML = ["Low", "High"].map((name) => '<li role="option"' + (name === "High" ? ' aria-selected="true"' : "") + ">" + name + "</li>").join("");
});
document.getElementById("ticket").addEventListener("submit", (event) => { event.preventDefault(); document.getElementById("submits").textContent++; });
</script>`);
  expect(await call(page, `return await pickValue(page.getByLabel("Severity"), "High", { ...fast, refills: 1 });`)).toEqual({ error: "not_committed" });
  await expect(page.locator("#submits")).toHaveText("0");
});

test("pickValue ignores a page's background polling while it waits", async ({ page }) => {
  await serve(page, `${combobox}<script>setInterval(() => fetch("/api/heartbeat"), 150);</script>`, () => ({ delayMs: 60, body: {} }));
  expect(await call(page, `return await pickValue(page.getByRole("combobox", { name: "Assignee" }), "Quinn Avery", fast);`)).toMatchObject({
    result: { picked: true, label: "Quinn Avery", value: "5" },
  });
});

test("pickValue reads a virtualized list to its end and reports a tie further down", async ({ page }) => {
  await serve(page, `<button type="button" aria-label="Contact" aria-haspopup="listbox" aria-controls="contacts" aria-expanded="false">Choose</button>
<div id="contacts" role="listbox" hidden style="height:200px;overflow-y:auto;position:relative"><div id="rows" style="position:relative"></div></div>
<script>
const button = document.querySelector("button"), list = document.getElementById("contacts"), rows = document.getElementById("rows");
const total = 160, height = 24;
const name = (index) => (index === 3 || index === 150 ? "Ana Silva" : "Contact " + index);
rows.style.height = total * height + "px";
const render = () => {
  const first = Math.max(0, Math.floor(list.scrollTop / height) - 2);
  rows.innerHTML = "";
  for (let index = first; index < Math.min(total, first + 20); index++)
    rows.insertAdjacentHTML("beforeend", '<div role="option" data-value="c' + index + '" style="position:absolute;top:' + index * height + 'px">' + name(index) + "</div>");
};
list.addEventListener("scroll", render);
button.addEventListener("click", () => { list.hidden = false; button.setAttribute("aria-expanded", "true"); render(); });
</script>`);
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Contact" }), "Ana Silva", fast);`)).toMatchObject({
    result: { picked: false, reason: "option_ambiguous", matches: ["Ana Silva [c3]", "Ana Silva [c150]"] },
  });
});

test("pickValue waits for a refill's own save and reports a choice the page reverts again", async ({ page }) => {
  // The save takes longer than the hold window, and the same save is sent again on the refill.
  await serve(page, gridEditor("always"), () => ({ delayMs: 500, body: {} }));
  expect(await call(page, `return await pickValue(page.getByLabel("Owner"), "Casey Ng", { ...fast, refills: 1 });`)).toEqual({
    error: "not_committed",
  });
  await expect(page.getByLabel("Owner")).toHaveValue("Avery Lee");
});

test("pickValue keeps options whose names start like a prompt", async ({ page }) => {
  await serve(page, dropdown([["a", "Type A"], ["b", "Type B"], ["m", "Enter manually"], ["o", "Other"]]).replace(/ data-value="[a-z]"/g, ""));
  expect(await call(page, `return await pickValue(page.getByRole("button", { name: "Customer" }), "Type B", fast);`)).toMatchObject({
    result: { picked: true, label: "Type B", rank: "exact" },
  });
  await expect(page.getByRole("button", { name: "Customer" })).toHaveText("Type B");
});

test("pickValue never mistakes its own repeated saves for a page's poller, however many refills it has", async ({ page }) => {
  await serve(page, gridEditor("always"), () => ({ delayMs: 500, body: {} }));
  expect(await call(page, `return await pickValue(page.getByLabel("Owner"), "Casey Ng", { ...fast, refills: 3, timeout: 15000 });`)).toEqual({
    error: "not_committed",
  });
  await expect(page.getByLabel("Owner")).toHaveValue("Avery Lee");
});
