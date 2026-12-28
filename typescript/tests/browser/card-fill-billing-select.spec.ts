import { expect, test } from "@playwright/test";
import type { Frame, Page } from "playwright";
import { Effect } from "effect";
import { runCardFill } from "../../src/destinations/card-fill.js";
import type { BillingSlot } from "../../src/destinations/payment-frames.js";
import { makeSecretHandles } from "../../src/mint/secret-handles.js";
import { type HostCall, hostKeyboard, hostPage } from "./autofill-host-page.js";

const site = "https://shop.example.test";
const stripe = "https://js.stripe.com";

// A separate process is essential here: Chromium must scope the resolved native node to its OOPIF.
test.use({ launchOptions: { args: ["--site-per-process"] } });

const cardForm = `<label for="payment-numberInput">Card number</label><input id="payment-numberInput" name="number" autocomplete="cc-number">
<label for="payment-expiryInput">Expiration date</label><input id="payment-expiryInput" name="expiry" autocomplete="cc-exp">`;

const optionsOf = (pairs: readonly (readonly [string, string])[]) =>
  pairs.map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
const countries = [
  ["CA", "Canada"],
  ["GE", "Georgia"],
  ["MX", "Mexico"],
  ["GB", "United Kingdom"],
  ["US", "United States"],
] as const;
const states = [
  ["AL", "Alabama"],
  ["CA", "California"],
  ["GA", "Georgia"],
  ["NY", "New York"],
  ["TX", "Texas"],
] as const;
const provinces = [
  ["AB", "Alberta"],
  ["BC", "British Columbia"],
  ["ON", "Ontario"],
  ["QC", "Quebec"],
] as const;
const select = (id: string, label: string, pairs: readonly (readonly [string, string])[], prompt = label) =>
  `<label for="${id}">${label}</label><select id="${id}" name="${id}"><option value="">${prompt}</option>${optionsOf(pairs)}</select>`;
const city = `<label for="city">City</label><input id="city" name="city" autocomplete="address-level2">`;
// Each change event the page sees, by the id of the field it came from.
const changes = `<script>window.changes = []; addEventListener("change", (event) => window.changes.push(event.target.id), true);</script>`;

/** A checkout whose card form and billing fields sit on the site's own page. */
const ownPage = async (page: Page, billing: string) => {
  await page.route(`${site}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<h1>Checkout</h1><form method="post" action="/pay">${cardForm}${billing}</form>${changes}`,
    }),
  );
  await page.goto(`${site}/checkout`);
  await page.locator("#payment-numberInput").waitFor();
};

/** A checkout whose card form and billing fields sit in the payment processor's frame. */
const framed = async (page: Page, billing: string): Promise<Frame> => {
  await page.route(`${site}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<h1>Checkout</h1><iframe title="Secure payment input frame" src="${stripe}/v3/elements-inner.html"></iframe>`,
    }),
  );
  await page.route(`${stripe}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: `${cardForm}${billing}${changes}` }),
  );
  await page.goto(`${site}/checkout`);
  const frame = page.frames().find((candidate) => candidate.url().startsWith(stripe));
  if (!frame) throw new Error("Fixture frame missing");
  await frame.locator("#payment-numberInput").waitFor();
  return frame;
};

/**
 * A card fill from a payment method with the payer's billing details: the host's fill reports the
 * card fields filled, and core fills the billing fields itself.
 */
const fillBilling = async (
  page: Page,
  billingFields: readonly { readonly selector: string; readonly slot: BillingSlot }[],
  billing: { readonly [Slot in BillingSlot]?: string },
  unfillableCheck?: true,
) => {
  const host = await hostPage(page);
  const { keyboard } = await hostKeyboard(page);
  const outcome = await Effect.runPromise(
    runCardFill({
      step: {
        fields: [
          { selector: "#payment-numberInput", slot: "card_number" as const },
          { selector: "#payment-expiryInput", slot: "card_expiry" as const },
          ...billingFields,
        ],
        total: { amount: "12.50", currency: "USD" },
      },
      handles: makeSecretHandles(),
      page: host,
      keyboard,
      siteOrigin: site,
      review: () => Effect.void,
      beforeTyping: () => Effect.void,
      fillVia: ({ step }) =>
        Effect.succeed({
          outcome: "filled" as const,
          fields: step.fields.map(({ slot }) => ({ slot, status: "filled" as const })),
          submit: "none" as const,
          url: `${site}/checkout`,
          typed: true,
        }),
      billing,
      ...(unfillableCheck === undefined ? {} : { unfillableCheck }),
    }),
  );
  return { outcome, observed: JSON.parse(outcome.observations) as Record<string, unknown>, calls: host.calls };
};

/** No call's script holds the payer's detail: only the page's options and a place among them do. */
const expectNoScriptHolds = (calls: readonly HostCall[], value: string) => {
  expect(calls.length).toBeGreaterThan(0);
  for (const { script } of calls) expect(script.toLowerCase()).not.toContain(value.toLowerCase());
};

const changed = (scope: Page | Frame) => scope.evaluate(() => Reflect.get(window, "changes") as unknown);

test("chooses a billing country select's option by the payer's country code", async ({ page }) => {
  await ownPage(page, select("country", "Country", countries));
  const { outcome, observed, calls } = await fillBilling(
    page,
    [{ selector: "#country", slot: "billing_country" }],
    { billing_country: "US", billing_country_name: "United States" },
  );
  expect(outcome.status).toBe("filled");
  expect(observed["fields"]).toContainEqual({ slot: "billing_country", status: "filled" });
  expect(await page.locator("#country").inputValue()).toBe("US");
  expect(await changed(page)).toEqual(["country"]);
  expectNoScriptHolds(calls, "United States");
});

test("chooses a billing country select's option by the payer's country name", async ({ page }) => {
  // The site keys its countries by numbers of its own.
  const numbered = countries.map(([, label], place) => [String(100 + place), label] as const);
  await ownPage(page, select("country", "Country", numbered));
  const { outcome } = await fillBilling(
    page,
    [{ selector: "#country", slot: "billing_country_name" }],
    { billing_country: "US", billing_country_name: "United States" },
  );
  expect(outcome.status).toBe("filled");
  expect(await page.locator("#country option:checked").textContent()).toBe("United States");
});

test("chooses a billing state select's option in the payment processor's frame", async ({ page }) => {
  const frame = await framed(page, select("state", "State", states));
  const { outcome, calls } = await fillBilling(
    page,
    [{ selector: "#state", slot: "billing_region" }],
    { billing_country: "US", billing_region: "New York" },
  );
  expect(outcome.status).toBe("filled");
  expect(await frame.locator("#state").inputValue()).toBe("NY");
  expect(await changed(frame)).toEqual(["state"]);
  expectNoScriptHolds(calls, "New York");
});

test("chooses the billing country first, then the state from the list the country brought", async ({
  page,
}) => {
  // The state list follows the country, as a form that switches its regions by country does.
  await ownPage(
    page,
    `${select("country", "Country", countries)}${select("state", "State or province", states)}<script>
const regions = { US: ${JSON.stringify(states)}, CA: ${JSON.stringify(provinces)} };
document.querySelector("#country").addEventListener("change", (event) => {
  const state = document.querySelector("#state");
  state.replaceChildren(new Option("State or province", ""), ...(regions[event.target.value] ?? []).map(([value, label]) => new Option(label, value)));
});
</script>`,
  );
  await page.locator("#country").selectOption("US");
  // The step names the state first; the country still goes in before it.
  const { outcome } = await fillBilling(
    page,
    [
      { selector: "#state", slot: "billing_region" },
      { selector: "#country", slot: "billing_country" },
    ],
    { billing_country: "CA", billing_country_name: "Canada", billing_region: "ON" },
  );
  expect(outcome.status).toBe("filled");
  expect(await page.locator("#country").inputValue()).toBe("CA");
  expect(await page.locator("#state").inputValue()).toBe("ON");
});

test("chooses a region abroad only once the step set the payer's country", async ({ page }) => {
  // Limburg is a Dutch and a Belgian province; the list follows the country.
  const benelux = [
    ["BE", "Belgium"],
    ["DE", "Germany"],
    ["FR", "France"],
    ["LU", "Luxembourg"],
    ["NL", "Netherlands"],
  ] as const;
  const named = (...names: readonly string[]) =>
    names.map((name) => [name.slice(0, 3).toUpperCase(), name] as const);
  const provincesOf = {
    BE: named("Antwerpen", "Henegouwen", "Limburg", "Luik", "Namen", "Oost-Vlaanderen", "West-Vlaanderen"),
    NL: [
      ["DR", "Drenthe"],
      ["FL", "Flevoland"],
      ["FR", "Friesland"],
      ["GE", "Gelderland"],
      ["GR", "Groningen"],
      ["LI", "Limburg"],
      ["NB", "Noord-Brabant"],
      ["NH", "Noord-Holland"],
      ["OV", "Overijssel"],
      ["UT", "Utrecht"],
      ["ZE", "Zeeland"],
      ["ZH", "Zuid-Holland"],
    ] as const,
  };
  await ownPage(
    page,
    `${select("country", "Country", benelux)}${select("province", "Province", provincesOf.BE)}<script>
const provinces = ${JSON.stringify(provincesOf)};
document.querySelector("#country").addEventListener("change", (event) => {
  document.querySelector("#province").replaceChildren(new Option("Province", ""), ...(provinces[event.target.value] ?? []).map(([value, label]) => new Option(label, value)));
});
</script>`,
  );
  await page.locator("#country").selectOption("BE");
  await page.evaluate(() => Reflect.set(window, "changes", []));
  const billing = { billing_country: "NL", billing_country_name: "Netherlands", billing_region: "Limburg" };
  // With no country field, the Belgian list's Limburg is never taken for the Dutch one.
  const alone = await fillBilling(page, [{ selector: "#province", slot: "billing_region" }], billing);
  expect(alone.observed).toMatchObject({ option: { slot: "billing_region", reason: "not_region_list" } });
  expect(await page.locator("#province").inputValue()).toBe("");
  expect(await changed(page)).toEqual([]);
  // A step that sets the country first gets the payer's own country's list.
  const both = await fillBilling(
    page,
    [
      { selector: "#country", slot: "billing_country" },
      { selector: "#province", slot: "billing_region" },
    ],
    billing,
  );
  expect(both.outcome.status).toBe("filled");
  expect(await page.locator("#country").inputValue()).toBe("NL");
  expect(await page.locator("#province").inputValue()).toBe("LI");
});

/**
 * A custom dropdown: a box that opens its own list of options, as ARIA's select-only combobox does,
 * and shows the option pressed, firing a change event from the box.
 */
const dropdown = (id: string, label: string, pairs: readonly (readonly [string, string])[]) =>
  `<span id="${id}-label">${label}</span><div id="${id}" role="combobox" tabindex="0" aria-labelledby="${id}-label" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}-list">${label}</div><ul id="${id}-list" role="listbox" hidden>${pairs.map(([value, name]) => `<li role="option" data-value="${value}" aria-selected="false">${name}</li>`).join("")}</ul>`;
const dropdowns = `<script>
for (const box of document.querySelectorAll("div[role=combobox]")) {
  const list = document.getElementById(box.getAttribute("aria-controls"));
  const show = (open) => { box.setAttribute("aria-expanded", String(open)); list.hidden = !open; };
  box.addEventListener("click", () => show(box.getAttribute("aria-expanded") !== "true"));
  list.addEventListener("click", (event) => {
    const option = event.target.closest("[role=option]");
    for (const other of list.querySelectorAll("[role=option]")) other.setAttribute("aria-selected", String(other === option));
    box.textContent = option.textContent;
    show(false);
    box.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
</script>`;

test("chooses a billing country and a state held as its ISO code in custom dropdowns", async ({ page }) => {
  // The site keys its countries by numbers of its own and its states by their codes.
  const numbered = [["AU", "Australia"], ...countries].map(([, name], place) => [String(100 + place), name] as const);
  const australian = [
    ["NSW", "New South Wales"],
    ["NT", "Northern Territory"],
    ["QLD", "Queensland"],
    ["VIC", "Victoria"],
    ["WA", "Western Australia"],
  ] as const;
  await ownPage(page, `${dropdown("country", "Country", numbered)}${dropdown("state", "State", australian)}${dropdowns}`);
  const { outcome, calls } = await fillBilling(
    page,
    [
      { selector: "#country", slot: "billing_country" },
      { selector: "#state", slot: "billing_region" },
    ],
    { billing_country: "AU", billing_country_name: "Australia", billing_region: "AU-WA" },
  );
  expect(outcome.status).toBe("filled");
  expect(await page.locator("#country").textContent()).toBe("Australia");
  expect(await page.locator("#state").textContent()).toBe("Western Australia");
  expect(await page.locator("#state-list").isHidden()).toBe(true);
  expect(await changed(page)).toEqual(["country", "state"]);
  expectNoScriptHolds(calls, "Australia");
});

test("types into a combobox that lists nothing until something is typed, as before", async ({ page }) => {
  await ownPage(
    page,
    `<label for="state">State</label><input id="state" role="combobox" aria-autocomplete="list" aria-expanded="false">`,
  );
  const { outcome } = await fillBilling(page, [{ selector: "#state", slot: "billing_region" }], {
    billing_country: "AU",
    billing_region: "AU-QLD",
  });
  expect(outcome.status).toBe("filled");
  expect(await page.locator("#state").inputValue()).toBe("QLD");
});

test("types into a combobox whose open list names no option until something is typed, as before", async ({
  page,
}) => {
  await ownPage(
    page,
    `${select("country", "Country", [["AU", "Australia"], ...countries])}
<label for="state">State</label><input id="state" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="state-list">
<ul id="state-list" role="listbox" hidden><li>Type to search</li></ul>
<script>
const state = document.getElementById("state");
state.addEventListener("click", () => {
  state.setAttribute("aria-expanded", "true");
  document.getElementById("state-list").hidden = false;
});
</script>`,
  );
  const { outcome } = await fillBilling(
    page,
    [
      { selector: "#country", slot: "billing_country" },
      { selector: "#state", slot: "billing_region" },
    ],
    { billing_country: "AU", billing_region: "AU-QLD" },
  );
  expect(outcome.status).toBe("filled");
  expect(await page.locator("#state-list").isVisible()).toBe(true);
  expect(await page.locator("#country").inputValue()).toBe("AU");
  expect(await page.locator("#state").inputValue()).toBe("QLD");
});

test("leaves a billing select as it is when no one option names the payer's detail", async ({ page }) => {
  await ownPage(
    page,
    `${select("state", "State", [...states, ["GEO", "Georgia"]])}${city}<script>document.querySelector("#state").value = "TX";</script>`,
  );
  const billingFields = [
    { selector: "#state", slot: "billing_region" as const },
    { selector: "#city", slot: "billing_city" as const },
  ];
  // Two options of different values name Georgia: neither is chosen, and the city is never typed.
  const ambiguous = await fillBilling(page, billingFields, {
    billing_country: "US",
    billing_region: "Georgia",
    billing_city: "Atlanta",
  });
  expect(ambiguous.outcome.status).toBe("failed");
  expect(ambiguous.observed).toMatchObject({
    fields: [
      { slot: "card_number", status: "filled" },
      { slot: "card_expiry", status: "filled" },
      { slot: "billing_region", status: "failed" },
      { slot: "billing_city", status: "not_attempted" },
    ],
    option: { slot: "billing_region", reason: "ambiguous" },
  });
  expect(ambiguous.outcome.observations).not.toContain("Georgia");
  // No option names a province of another country.
  const unmatched = await fillBilling(page, billingFields, {
    billing_country: "US",
    billing_region: "Ontario",
    billing_city: "Toronto",
  });
  expect(unmatched.observed).toMatchObject({ option: { slot: "billing_region", reason: "unmatched" } });
  // A country never goes into a list of states, Georgia the country included.
  const country = await fillBilling(page, [{ selector: "#state", slot: "billing_country_name" }], {
    billing_country: "GE",
    billing_country_name: "Georgia",
  });
  expect(country.observed).toMatchObject({ option: { slot: "billing_country_name", reason: "not_country_list" } });
  expect(await page.locator("#state").inputValue()).toBe("TX");
  expect(await page.locator("#city").inputValue()).toBe("");
  expect(await changed(page)).toEqual([]);
});

test("fails a billing select whose page puts its earlier option back", async ({ page }) => {
  await ownPage(
    page,
    `${select("state", "State", states)}<script>
const state = document.querySelector("#state");
state.value = "TX";
state.addEventListener("change", () => setTimeout(() => { state.value = "TX"; }, 0));
</script>`,
  );
  const { outcome, observed } = await fillBilling(page, [{ selector: "#state", slot: "billing_region" }], {
    billing_country: "US",
    billing_region: "NY",
  });
  expect(outcome.status).toBe("failed");
  expect(observed).toMatchObject({ option: { slot: "billing_region", reason: "reverted" } });
  expect(await page.locator("#state").inputValue()).toBe("TX");
});

test("fails a billing select that a later field's handler changes before the fill ends", async ({ page }) => {
  // The postal code looks up its own state, and the page sets the state the host chose again.
  await ownPage(
    page,
    `${select("state", "State", states)}<label for="zip">ZIP code</label><input id="zip" name="zip" autocomplete="billing postal-code"><script>
document.querySelector("#zip").addEventListener("input", () => setTimeout(() => { document.querySelector("#state").value = "TX"; }, 0));
</script>`,
  );
  const { outcome, observed } = await fillBilling(
    page,
    [
      { selector: "#state", slot: "billing_region" },
      { selector: "#zip", slot: "billing_postal_code" },
    ],
    { billing_country: "US", billing_region: "NY", billing_postal_code: "10001" },
  );
  expect(outcome.status).toBe("failed");
  expect(observed).toMatchObject({
    fields: [
      { slot: "card_number", status: "filled" },
      { slot: "card_expiry", status: "filled" },
      { slot: "billing_region", status: "failed" },
      { slot: "billing_postal_code", status: "filled" },
    ],
    option: { slot: "billing_region", reason: "reverted" },
  });
  expect(await page.locator("#zip").inputValue()).toBe("10001");
  expect(await page.locator("#state").inputValue()).toBe("TX");
});

// With the check on, core fills each required box of the card form the step names none of whose
// autocomplete names a billing detail the payer's details hold, and leaves a payment
// processor's own email and phone boxes, its save-my-info offer such as Stripe Link's, empty and
// uncounted.
test("fills the payer's details into the card form's other required boxes, never a processor's sign-up offer", async ({
  page,
}) => {
  const frame = await framed(
    page,
    `<label for="zip">ZIP code</label><input id="zip" name="postalCode" autocomplete="billing postal-code" aria-required="true">
<label for="offer-email">Email</label><input id="offer-email" autocomplete="billing email" aria-required="true">
<label for="offer-phone">Mobile number</label><input id="offer-phone" autocomplete="billing tel" aria-required="true">`,
  );
  const payer = {
    billing_postal_code: "94110",
    billing_email: "pat@example.test",
    billing_phone: "4155550123",
  };
  const { outcome, observed } = await fillBilling(page, [], payer, true);
  expect(outcome.status).toBe("filled");
  expect(observed["fields"]).toContainEqual({ slot: "billing_postal_code", status: "filled" });
  expect(await frame.locator("#zip").inputValue()).toBe("94110");
  expect(await frame.locator("#offer-email").inputValue()).toBe("");
  expect(await frame.locator("#offer-phone").inputValue()).toBe("");
});

// On the site's own card form a phone box is the site's, so the payer's phone goes in. A box whose
// autocomplete names a card part is never taken for a phone, whatever its type.
test("fills a required phone box on the site's own card form, never a card part's box", async ({
  page,
}) => {
  await ownPage(
    page,
    `<label for="code">Security code</label><input id="code" type="tel" autocomplete="cc-csc" required>`,
  );
  const payer = { billing_phone: "4155550123" };
  expect((await fillBilling(page, [], payer, true)).outcome).toMatchObject({
    status: "refused",
    stop: { reason: "fields_unfillable", fields: ["Security code"] },
  });
  expect(await page.locator("#code").inputValue()).toBe("");
  await ownPage(page, `<label for="phone">Phone</label><input id="phone" autocomplete="tel" required>`);
  expect((await fillBilling(page, [], payer, true)).outcome.status).toBe("filled");
  expect((await page.locator("#phone").inputValue()).replace(/\D/gu, "")).toBe("4155550123");
});

test("chooses a billing postal code from a select of codes", async ({ page }) => {
  await ownPage(
    page,
    `<label for="zip">ZIP code</label><select id="zip" autocomplete="billing postal-code"><option value="">ZIP code</option><option>94110</option><option>10001</option></select>`,
  );
  const { outcome } = await fillBilling(page, [{ selector: "#zip", slot: "billing_postal_code" }], {
    billing_postal_code: "10001",
  });
  expect(outcome.status).toBe("filled");
  expect(await page.locator("#zip").inputValue()).toBe("10001");
});

test("chooses a caller's billing postal code answer from a select of codes", async ({ page }) => {
  await ownPage(
    page,
    `<label for="zip">ZIP code</label><select id="zip" autocomplete="billing postal-code"><option value="">ZIP code</option><option>94110</option><option>10001</option></select>`,
  );
  const handles = makeSecretHandles();
  const answers = handles.issue(
    {
      number: { type: "secret", value: "4242 4242 4242 4242" },
      expiry: { type: "secret", value: "12 / 34" },
      zip: { type: "secret", value: "10001" },
    },
    { number: "card_number", expiry: "card_expiry", zip: "billing_postal_code" },
  );
  const handleFor = (id: string) => {
    const answer = answers[id];
    if (answer?.type !== "secret") throw new Error("Not a secret");
    return answer.value;
  };
  const host = await hostPage(page);
  const { keyboard } = await hostKeyboard(page);
  const outcome = await Effect.runPromise(
    runCardFill({
      step: {
        fields: [
          { selector: "#payment-numberInput", handle: handleFor("number") },
          { selector: "#payment-expiryInput", handle: handleFor("expiry") },
          { selector: "#zip", handle: handleFor("zip") },
        ],
      },
      handles,
      page: host,
      keyboard,
      siteOrigin: site,
      review: () => Effect.void,
      beforeTyping: () => Effect.void,
    }),
  );
  expect(outcome.status).toBe("filled");
  expect(await page.locator("#payment-numberInput").inputValue()).toBe("4242 4242 4242 4242");
  expect(await page.locator("#zip").inputValue()).toBe("10001");
  expectNoScriptHolds(host.calls, "10001");
});
