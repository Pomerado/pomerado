import { expect, test } from "@playwright/test";
import type { Page } from "playwright";
import { Effect } from "effect";
import { inspectAutofillStep, type AutofillStep } from "../../src/destinations/autofill-step.js";
import { fillAutofillStep } from "../../src/destinations/autofill-fill.js";
import type { CredentialTypingMode } from "../../src/destinations/credential-keyboard.js";
import { expectOriginsOnly, hostKeyboard, hostPage } from "./autofill-host-page.js";
import { isolatedWorldName } from "./isolated-locator-page.js";

// The host types an autofill step's values itself, over its own DevTools session, into the field a
// Kernel call focused. Chromium must generate trusted input events
// and establish where native insertion lands when a page moves focus or navigates.
const site = "https://login.example.test";
const username = "Sy.n!";
const password = "p@9x";

/** Serves the screen and keeps each form the site receives. */
const serve = async (page: Page, screen: string) => {
  const received: URLSearchParams[] = [];
  await page.route(`${site}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      received.push(new URLSearchParams(request.postData() ?? ""));
      await route.fulfill({ contentType: "text/html", body: "<p>Signed in</p>" });
    } else
      await route.fulfill({
        contentType: "text/html",
        body: `<form action="/session" method="post">${screen}<button>Sign in</button></form>`,
      });
  });
  await page.goto(`${site}/login`);
  return received;
};

const loginStep: AutofillStep = {
  fields: [
    { selector: "input[name=username]", slot: "username", accepts: ["username"] },
    { selector: "input[name=password]", slot: "password" },
  ],
  submit: 'button:text-is("Sign in")',
};
const loginScreen = `<label>Username<input name="username" autocomplete="username"></label>
<label>Password<input name="password" type="password" autocomplete="current-password"></label>`;

test("Kernel isolated locator evaluation still sends credentials by trusted native input", async ({
  page,
}) => {
  const received = await serve(page, loginScreen);
  const inputs: { readonly name: string; readonly trusted: boolean }[] = [];
  await page.exposeFunction(
    "reportInput",
    (event: { name: string; trusted: boolean }) => void inputs.push(event),
  );
  await page.evaluate(() => {
    const report: unknown = Reflect.get(window, "reportInput");
    if (typeof report !== "function") throw new Error("Fixture input reporter missing");
    document.addEventListener("input", (event) => {
      if (event.target instanceof HTMLInputElement)
        Reflect.apply(report, window, [{ name: event.target.name, trusted: event.isTrusted }]);
    });
  });
  const report = await signIn(page, loginStep, "paste");
  expect(received.map((form) => Object.fromEntries(form))).toEqual([{ username, password }]);
  expect(inputs).toHaveLength(2);
  expect(inputs).toEqual(
    expect.arrayContaining([
      { name: "username", trusted: true },
      { name: "password", trusted: true },
    ]),
  );
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
});

const signIn = async (page: Page, step: AutofillStep, typing: CredentialTypingMode) => {
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error(`Refused: ${inspection.reason}`);
  const { keyboard } = await hostKeyboard(page);
  return Effect.runPromise(
    fillAutofillStep({
      step,
      values: [username, password],
      inspection,
      page: host,
      keyboard,
      typing,
      settleMs: 2_000,
    }),
  );
};

type SeenKey = {
  readonly type: string;
  readonly key: string;
  readonly field: string;
  readonly trusted: boolean;
  readonly at: number;
};

/** Every key event the page's inputs see, kept on the test's side across the submit. */
const watchKeys = async (page: Page) => {
  const seen: SeenKey[] = [];
  await page.exposeFunction("reportKey", (key: SeenKey) => void seen.push(key));
  await page.evaluate(() => {
    const report: unknown = Reflect.get(window, "reportKey");
    if (typeof report !== "function") throw new Error("The key reporter is missing");
    for (const type of ["keydown", "keyup"])
      document.addEventListener(
        type,
        (event) => {
          if (!(event instanceof KeyboardEvent) || !(event.target instanceof HTMLInputElement))
            return;
          Reflect.apply(report, window, [
            {
              type,
              key: event.key,
              field: event.target.name,
              trusted: event.isTrusted,
              at: event.timeStamp,
            },
          ]);
        },
        true,
      );
  });
  return seen;
};

test("the keyboard mode signs in on a page that keeps only what trusted keys typed", async ({
  page,
}) => {
  const received = await serve(page, loginScreen);
  // An input no trusted key press started, as a value set at once is, empties the field.
  await page.evaluate(() => {
    for (const field of document.querySelectorAll("input")) {
      let keyed = false;
      field.addEventListener("keydown", (event) => {
        keyed = event.isTrusted;
      });
      field.addEventListener("input", () => {
        if (!keyed) field.value = "";
        keyed = false;
      });
    }
  });
  const seen = await watchKeys(page);
  const report = await signIn(page, loginStep, "keyboard");
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
  expect(received.map((form) => Object.fromEntries(form))).toEqual([{ username, password }]);
  const downs = seen.filter((key) => key.type === "keydown");
  expect(downs.map((key) => key.key).join("")).toBe(username + password);
  expect(seen.every((key) => key.trusted)).toBe(true);
  const gaps = downs.slice(1).map((key, at) => key.at - (downs[at]?.at ?? 0));
  expect(new Set(gaps.map(Math.round)).size).toBeGreaterThan(1);
  // A username or password key is released at once, never held as a one-time code's is (60 ms on).
  const ups = seen.filter((key) => key.type === "keyup");
  const holds = downs.map((down, at) => (ups[at]?.at ?? down.at) - down.at).sort((a, b) => a - b);
  expect(holds[Math.floor(holds.length / 2)]).toBeLessThan(55);
});

test("the paste mode inserts each value with no key events", async ({ page }) => {
  const received = await serve(page, loginScreen);
  const seen = await watchKeys(page);
  const inputs: { readonly field: string; readonly trusted: boolean }[] = [];
  await page.exposeFunction(
    "reportInput",
    (input: { field: string; trusted: boolean }) => void inputs.push(input),
  );
  await page.evaluate(() => {
    const report: unknown = Reflect.get(window, "reportInput");
    if (typeof report !== "function") throw new Error("Input reporter missing");
    document.addEventListener("input", (event) => {
      if (event.target instanceof HTMLInputElement)
        Reflect.apply(report, window, [{ field: event.target.name, trusted: event.isTrusted }]);
    });
  });
  const report = await signIn(page, loginStep, "paste");
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
  expect(received.map((form) => Object.fromEntries(form))).toEqual([{ username, password }]);
  expect(seen).toEqual([]);
  expect(inputs).toEqual([
    { field: "username", trusted: true },
    { field: "password", trusted: true },
  ]);
});

test("typing that a page sends to another field is never submitted", async ({ page }) => {
  // The page moves focus off the password field to another input as soon as it is focused.
  const received = await serve(
    page,
    `${loginScreen.replace(
      'autocomplete="current-password"',
      `autocomplete="current-password" onfocus="setTimeout(() => document.getElementById('other').focus(), 0)"`,
    )}<input id="other" name="other" aria-label="Other">`,
  );
  const report = await signIn(page, loginStep, "paste");
  expect(report).toMatchObject({
    outcome: "filled",
    fields: [
      { slot: "username", status: "filled" },
      { slot: "password", status: "failed" },
    ],
    submit: "not_attempted",
  });
  expect(await page.locator("#other").inputValue()).toBe("");
  expect(received).toEqual([]);
});

test("refuses typing after the checked page navigated to an unapproved origin", async ({
  page,
}) => {
  const allowed = "https://login.allowed.test";
  const elsewhere = "https://unapproved.test";
  await page.route("https://**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: '<input id="password" type="password">' }),
  );
  await page.goto(allowed);
  const step = { fields: [{ slot: "password" as const, selector: "#password" }] };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: allowed, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error("Initial inspection refused");
  const { keyboard } = await hostKeyboard(page);
  const faultedKeyboard = {
    ...keyboard,
    insertText: (target: Parameters<typeof keyboard.insertText>[0], text: string) =>
      Effect.promise(async () => {
        // The checked site navigates while its focus reply travels back to the host.
        await page.evaluate((url) => {
          location.href = url;
        }, elsewhere);
        await page.waitForURL(elsewhere + "/");
        await page.locator("#password").focus();
      }).pipe(Effect.zipRight(keyboard.insertText(target, text))),
  };
  await Effect.runPromise(
    fillAutofillStep({
      step,
      values: ["synthetic-fixture-value"],
      inspection,
      page: host,
      keyboard: faultedKeyboard,
      typing: "paste",
    }),
  );
  expect(await page.locator("#password").inputValue()).toBe("");
});

test("replacing the bound field before insertion leaves the replacement empty", async ({
  page,
}) => {
  await serve(page, loginScreen);
  const step: AutofillStep = { fields: [{ selector: "input[name=password]", slot: "password" }] };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error("Initial inspection refused");
  const { keyboard } = await hostKeyboard(page);
  const report = await Effect.runPromise(
    fillAutofillStep({
      step,
      values: [password],
      inspection,
      page: host,
      keyboard: {
        insertText: (target, text) =>
          Effect.promise(async () => {
            await page.evaluate(() => {
              const original = document.querySelector("input[name=password]");
              if (!(original instanceof HTMLInputElement)) throw new Error("Fixture field missing");
              const replacement = original.cloneNode(true);
              original.replaceWith(replacement);
              if (replacement instanceof HTMLInputElement) replacement.focus();
            });
          }).pipe(Effect.zipRight(keyboard.insertText(target, text))),
      },
    }),
  );
  expect(report).toMatchObject({
    outcome: "refused",
    reason: "credential_target_refused",
    failureDetail: { context: { check: "typing_refused", insertion: "binding_not_in_world" } },
  });
  expect(await page.locator("input[name=password]").inputValue()).toBe("");
});

// Chromium decides the bound field's document and focus state at the moment of insertion.
for (const { cause, fault } of [
  { cause: "focus_moved", fault: () => document.getElementById("other")?.focus() },
  {
    cause: "detached",
    fault: () => document.querySelector("input[name=password]")?.remove(),
  },
] as const)
  test(`a native insertion refused as ${cause} says so, naming no binding, selector or value`, async ({
    page,
  }) => {
    const received = await serve(page, `${loginScreen}<input id="other" aria-label="Other">`);
    const step: AutofillStep = {
      fields: [{ selector: "input[name=password]", slot: "password" }],
    };
    const host = await hostPage(page);
    const inspection = await Effect.runPromise(
      inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
    );
    if ("outcome" in inspection) throw new Error("Fixture inspection refused");
    const { keyboard } = await hostKeyboard(page, () => page.evaluate(fault));
    const report = await Effect.runPromise(
      fillAutofillStep({ step, values: [password], inspection, page: host, keyboard }),
    );
    expect(report).toMatchObject({
      outcome: "refused",
      reason: "credential_target_refused",
      target: 0,
      failureDetail: {
        phase: "typing_refused",
        context: { check: "typing_refused", insertion: cause, documentOrigin: site },
      },
    });
    expectOriginsOnly(report);
    const recorded = JSON.stringify(report);
    for (const secret of [password, "__pomerado_autofill_", step.fields[0]?.selector ?? ""])
      expect(recorded).not.toContain(secret);
    expect(await page.locator("#other").inputValue()).toBe("");
    expect(received).toEqual([]);
  });

// Some headless browsers report the window unfocused while the bound field holds the focus.
for (const typing of ["keyboard", "paste"] as const)
  test(`the ${typing} mode types into the focused field while the browser reports the window unfocused`, async ({
    page,
  }) => {
    const received = await serve(page, loginScreen);
    const unfocused = "Document.prototype.hasFocus = () => false; document.hasFocus()";
    expect(await page.evaluate(unfocused)).toBe(false);
    const cdp = await page.context().newCDPSession(page);
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const world = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: isolatedWorldName,
    });
    const answer = await cdp.send("Runtime.evaluate", {
      expression: unfocused,
      contextId: world.executionContextId,
      returnByValue: true,
    });
    expect(answer.result.value).toBe(false);
    await cdp.detach();
    const report = await signIn(page, loginStep, typing);
    expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
    expect(received.map((form) => Object.fromEntries(form))).toEqual([{ username, password }]);
  });

test("a page cannot copy a credential binding onto a replacement control", async ({ page }) => {
  const received = await serve(page, loginScreen);
  await page.evaluate(() => {
    new MutationObserver((records) => {
      for (const record of records) {
        const key = record.attributeName;
        const original = record.target;
        if (
          key === null ||
          !key.startsWith("__pomerado_autofill_") ||
          !(original instanceof HTMLInputElement) ||
          !original.isConnected ||
          !original.hasAttribute(key)
        )
          continue;
        const replacement = original.cloneNode(true);
        Object.defineProperty(replacement, key, {
          value: Reflect.get(original, key),
          configurable: true,
        });
        original.replaceWith(replacement);
        if (replacement instanceof HTMLInputElement) replacement.focus();
      }
    }).observe(document, { subtree: true, attributes: true });
  });
  const step: AutofillStep = {
    fields: [{ selector: "input[name=username]", slot: "username", accepts: ["username"] }],
  };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error("Initial inspection refused");
  const { keyboard } = await hostKeyboard(page);
  const report = await Effect.runPromise(
    fillAutofillStep({
      step,
      values: [username],
      inspection,
      page: host,
      keyboard,
      typing: "paste",
    }),
  );
  expect(await page.locator("input[name=username]").inputValue()).toBe("");
  expect(received).toEqual([]);
  expect(report).toMatchObject({ outcome: "refused", reason: "credential_target_refused" });
});

test("beforeinput moving focus does not redirect the native insertion", async ({ page }) => {
  await serve(page, `${loginScreen}<input id="other">`);
  await page.locator("input[name=password]").evaluate((element) => {
    element.addEventListener("beforeinput", () => document.getElementById("other")?.focus());
  });
  const step: AutofillStep = { fields: [{ selector: "input[name=password]", slot: "password" }] };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error("Fixture inspection refused");
  const { keyboard } = await hostKeyboard(page);
  const report = await Effect.runPromise(
    fillAutofillStep({ step, values: [password], inspection, page: host, keyboard }),
  );
  expect(await page.locator("#other").inputValue()).toBe("");
  const held = await page.locator("input[name=password]").inputValue();
  if (held === "") expect(report.outcome).toBe("refused");
  else expect(held).toBe(password);
});

for (const kind of ["srcdoc", "blank", "approved cross-origin"] as const) {
  test(`atomic insertion preserves a login in an ${kind} frame`, async ({ page }) => {
    const authOrigin = "https://approved-sign-in.test";
    await page.route(`${site}/**`, (route) =>
      route.fulfill({ contentType: "text/html", body: '<iframe id="login"></iframe>' }),
    );
    await page.route(`${authOrigin}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<input id="frame-password" type="password">',
      }),
    );
    await page.goto(site);
    const frameElement = page.locator("#login");
    if (kind === "srcdoc")
      await frameElement.evaluate((element) =>
        element.setAttribute("srcdoc", '<input id="frame-password" type="password">'),
      );
    if (kind === "approved cross-origin")
      await frameElement.evaluate(
        (element, origin) => element.setAttribute("src", origin),
        authOrigin,
      );
    const frame = await (await frameElement.elementHandle())?.contentFrame();
    if (!frame) throw new Error("Fixture frame missing");
    if (kind === "blank")
      await frame.evaluate(() => {
        document.body.innerHTML = '<input id="frame-password" type="password">';
      });
    await frame.locator("#frame-password").waitFor();
    const step: AutofillStep = { fields: [{ selector: "#frame-password", slot: "password" }] };
    const host = await hostPage(page);
    const inspection = await Effect.runPromise(
      inspectAutofillStep({
        step,
        page: host,
        siteOrigin: site,
        authenticationOrigins: [authOrigin],
      }),
    );
    if ("outcome" in inspection)
      throw new Error(`Initial fixture inspection refused: ${inspection.reason}`);
    const { keyboard } = await hostKeyboard(page);
    const report = await Effect.runPromise(
      fillAutofillStep({ step, values: [password], inspection, page: host, keyboard }),
    );
    expect(report).toMatchObject({
      outcome: "filled",
      fields: [{ slot: "password", status: "filled" }],
    });
    expect(await frame.locator("#frame-password").inputValue()).toBe(password);
  });
}

test("refuses an opaque sandboxed login frame before value transfer", async ({ page }) => {
  await page.route(`${site}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<iframe sandbox="allow-scripts" srcdoc="&lt;input id=frame-password type=password&gt;"></iframe>',
    }),
  );
  await page.goto(site);
  const frame = page.frames().find((frame) => frame !== page.mainFrame());
  if (!frame) throw new Error("Fixture frame missing");
  await frame.locator("#frame-password").waitFor();
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({
      step: { fields: [{ selector: "#frame-password", slot: "password" }] },
      page: host,
      siteOrigin: site,
      authenticationOrigins: [],
    }),
  );
  expect(inspection).toMatchObject({ outcome: "refused" });
  expect(await frame.locator("#frame-password").inputValue()).toBe("");
});

const chat = "https://chat.widgets.test";
// A third-party widget's frame can hold a match for the step's selector; the refusal says where.
for (const [where, pageField, reason, evidence] of [
  [
    "only in a third-party frame",
    "",
    "credential_target_refused",
    {
      check: "destination",
      part: "frame",
      frameOrigin: chat,
      documentOrigin: chat,
      matchFrameOrigin: chat,
      framesSearched: 2,
      pageOrigin: site,
    },
  ],
  [
    "in the page and a third-party frame",
    '<input name="username" aria-label="Username">',
    "ambiguous_match",
    {
      check: "ambiguous_match",
      framesSearched: 2,
      matches: `${site} 1/1, ${chat} 1/1`,
      pageOrigin: site,
    },
  ],
] as const)
  test(`a field matched ${where} is refused, naming the frames' origins`, async ({ page }) => {
    await page.route(`${site}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `${pageField}<iframe src="${chat}/embed/visitor?session=synthetic"></iframe>`,
      }),
    );
    await page.route(`${chat}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<input name="username" aria-label="Chat">',
      }),
    );
    await page.goto(`${site}/login?next=%2Faccount`);
    await page.frameLocator("iframe").locator("input[name=username]").waitFor();
    const report = await Effect.runPromise(
      inspectAutofillStep({
        step: {
          fields: [{ selector: "input[name=username]", slot: "username", accepts: ["username"] }],
        },
        page: await hostPage(page),
        siteOrigin: site,
        authenticationOrigins: [],
      }),
    );
    expect(report).toMatchObject({
      outcome: "refused",
      reason,
      target: 0,
      failureDetail: { phase: evidence.check, context: evidence },
    });
    expectOriginsOnly(report);
  });

test("a submit that also matches another form's button clicks the one in the field's own form", async ({
  page,
}) => {
  const posts: { readonly path: string; readonly form: Record<string, string> }[] = [];
  await page.route(`${site}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      posts.push({
        path: new URL(request.url()).pathname,
        form: Object.fromEntries(new URLSearchParams(request.postData() ?? "")),
      });
      await route.fulfill({ contentType: "text/html", body: "<p>Signed in</p>" });
    } else
      await route.fulfill({
        contentType: "text/html",
        body: `<form action="/session" method="post">
<label>Password<input name="password" type="password" autocomplete="current-password"></label>
<input type="submit" value="Sign in"></form>
<form action="/app-sign-in" method="post"><input type="submit" value="Sign in with the app"></form>`,
      });
  });
  await page.goto(`${site}/login`);
  const step: AutofillStep = {
    fields: [{ selector: "input[name=password]", slot: "password" }],
    submit: "input[type=submit]",
  };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error(`Refused: ${inspection.reason}`);
  const { keyboard } = await hostKeyboard(page);
  const report = await Effect.runPromise(
    fillAutofillStep({ step, values: [password], inspection, page: host, keyboard, settleMs: 500 }),
  );
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
  expect(posts).toEqual([{ path: "/session", form: { password } }]);
});

test("a field that hands its focus to another element is refused, naming that element", async ({
  page,
}) => {
  const received = await serve(
    page,
    `<label>Password<input name="password" type="password" onfocus="document.getElementById('other').focus()"></label>
<input id="other" aria-label="Other">`,
  );
  const step: AutofillStep = { fields: [{ selector: "input[name=password]", slot: "password" }] };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error(`Fixture inspection refused: ${inspection.reason}`);
  const { keyboard } = await hostKeyboard(page);
  const report = await Effect.runPromise(
    fillAutofillStep({ step, values: [password], inspection, page: host, keyboard }),
  );
  expect(report).toMatchObject({
    outcome: "refused",
    reason: "credential_target_refused",
    target: 0,
    failureDetail: {
      phase: "not_focused",
      context: {
        check: "not_focused",
        activeTag: "input",
        frameOrigin: site,
        documentOrigin: site,
        actionOrigins: site,
        pageOrigin: site,
        matchFrameOrigin: site,
        framesSearched: 1,
      },
    },
  });
  expectOriginsOnly(report);
  expect(await page.locator("#other").inputValue()).toBe("");
  expect(received).toEqual([]);
});

/**
 * A screen whose field moves in once the host inspected it, its page sending any focus to its
 * Back button until it settles; `swap` puts a new field in the old one's place as it settles.
 */
const fillMovingIn = async (page: Page, swap: boolean) => {
  const received = await serve(
    page,
    `<div id="panel"><label>Password<input name="password" type="password"></label></div>
<button type="button" id="back">Back</button>`,
  );
  const step: AutofillStep = {
    fields: [{ selector: "input[name=password]", slot: "password" }],
    submit: 'button:text-is("Sign in")',
  };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error(`Fixture inspection refused: ${inspection.reason}`);
  await page.evaluate((swap) => {
    const panel = document.getElementById("panel");
    const back = document.getElementById("back");
    if (panel === null || back === null) throw new Error("Fixture screen missing");
    const moving = panel.animate([{ transform: "translateX(80px)" }, { transform: "none" }], 3_000);
    panel.addEventListener("focusin", () => {
      if (moving.playState === "running") back.focus();
    });
    void moving.finished.then(() => {
      const field = panel.querySelector("input");
      if (swap && field !== null) field.replaceWith(field.cloneNode());
    });
  }, swap);
  const { keyboard } = await hostKeyboard(page);
  const report = await Effect.runPromise(
    fillAutofillStep({ step, values: [password], inspection, page: host, keyboard, settleMs: 500 }),
  );
  return { report, received };
};

test("a field the focus leaves while its screen moves in is typed once the screen settles", async ({
  page,
}) => {
  const { report, received } = await fillMovingIn(page, false);
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
  expect(received.map((form) => Object.fromEntries(form))).toEqual([{ password }]);
});

test("a field the page replaced while its screen moved in is refused as first found", async ({
  page,
}) => {
  const { report, received } = await fillMovingIn(page, true);
  expect(report).toMatchObject({
    outcome: "refused",
    reason: "credential_target_refused",
    failureDetail: { phase: "not_focused", context: { activeTag: "button" } },
  });
  expect(await page.locator("input[name=password]").inputValue()).toBe("");
  expect(received).toEqual([]);
});

/** Fills `step` with `values` by trusted keys on the page as served. */
const fillWithKeys = async (page: Page, step: AutofillStep, values: readonly string[]) => {
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error(`Fixture inspection refused: ${inspection.reason}`);
  const { keyboard } = await hostKeyboard(page);
  return Effect.runPromise(
    fillAutofillStep({
      step,
      values,
      inspection,
      page: host,
      keyboard,
      typing: "keyboard",
      settleMs: 500,
    }),
  );
};

// A sign-in screen the site shows again keeps what it held: a remembered username, a refused
// password or code. The host types each value into an emptied field, never after what it held.
test("a username, password and code a screen still holds are replaced, never typed after", async ({
  page,
}) => {
  const received = await serve(
    page,
    `<label>Username<input name="username" autocomplete="username" value="remembered.user"></label>
<label>Password<input name="password" type="password" autocomplete="current-password" value="refused-pass"></label>
<label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code" value="135791"></label>`,
  );
  const step: AutofillStep = {
    fields: [...loginStep.fields, { selector: "input[name=code]", slot: "code" }],
    submit: loginStep.submit,
  };
  const report = await fillWithKeys(page, step, [username, password, "246802"]);
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
  expect(received.map((form) => Object.fromEntries(form))).toEqual([
    { username, password, code: "246802" },
  ]);
});

test("a field whose page puts back what it held is refused, with nothing typed after it", async ({
  page,
}) => {
  const received = await serve(
    page,
    `${loginScreen.replace('autocomplete="current-password"', 'autocomplete="current-password" value="refused-pass"')}
<script>
const held = document.querySelector("input[name=password]");
held.addEventListener("input", () => {
  if (held.value === "") held.value = "refused-pass";
});
</script>`,
  );
  const report = await fillWithKeys(page, loginStep, [username, password]);
  expect(report).toMatchObject({
    outcome: "filled",
    fields: [
      { slot: "username", status: "filled" },
      { slot: "password", status: "failed" },
    ],
    submit: "not_attempted",
    failureDetail: { context: { check: "change", cause: "not_emptied" } },
  });
  expect(await page.locator("input[name=password]").inputValue()).toBe("refused-pass");
  expect(received).toEqual([]);
});

// A code field whose mask script writes its placeholder once it takes the focus, then keeps the
// digits typed: a mask with no letter or digit holds no earlier value, so the code goes in.
test("an empty code field whose mask shows once it takes the focus is typed and sent", async ({
  page,
}) => {
  const received = await serve(
    page,
    `${loginScreen}
<label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code"></label>
<script>
const code = document.querySelector("input[name=code]");
const mask = () => {
  code.value = code.value.replace(/\\D/g, "").slice(0, 6).padEnd(6, "_");
};
code.addEventListener("focus", () => {
  if (code.value === "") mask();
});
code.addEventListener("input", mask);
</script>`,
  );
  const step: AutofillStep = {
    fields: [...loginStep.fields, { selector: "input[name=code]", slot: "code" }],
    submit: loginStep.submit,
  };
  const report = await fillWithKeys(page, step, [username, password, "246802"]);
  expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
  expect(received.map((form) => Object.fromEntries(form))).toEqual([
    { username, password, code: "246802" },
  ]);
});

test("a field whose page fills it once it takes the focus is refused, with nothing typed after it", async ({
  page,
}) => {
  const received = await serve(
    page,
    `${loginScreen}
<script>
const remembered = document.querySelector("input[name=username]");
remembered.addEventListener("focus", () => {
  if (remembered.value === "") remembered.value = "remembered.user";
});
</script>`,
  );
  const report = await fillWithKeys(page, loginStep, [username, password]);
  expect(report).toMatchObject({
    outcome: "refused",
    target: 0,
    failureDetail: { context: { check: "change", cause: "not_emptied" } },
  });
  expect(await page.locator("input[name=username]").inputValue()).toBe("remembered.user");
  expect(received).toEqual([]);
});

// A password field must hold nothing at all, since a secret may be symbols alone: a page that
// writes a row of symbols into it once it takes the focus gets nothing typed after them.
test("a password field whose page writes symbols into it on focus is refused", async ({ page }) => {
  const received = await serve(
    page,
    `${loginScreen}
<script>
const secret = document.querySelector("input[name=password]");
secret.addEventListener("focus", () => {
  if (secret.value === "") secret.value = "****";
});
</script>`,
  );
  const report = await fillWithKeys(page, loginStep, [username, password]);
  expect(report).toMatchObject({
    outcome: "filled",
    fields: [
      { slot: "username", status: "filled" },
      { slot: "password", status: "failed" },
    ],
    submit: "not_attempted",
    failureDetail: { context: { check: "change", cause: "not_emptied" } },
  });
  expect(await page.locator("input[name=password]").inputValue()).toBe("****");
  expect(received).toEqual([]);
});

// Six one-digit boxes that still hold the digits of a code the site refused. The widget takes
// digits in order: a box that takes the focus hands it to the first empty box, or to the last box
// when every box holds one, and Delete empties a box and moves back one.
const refusedCode = "135791";
const freshCode = "246802";
const heldBoxes = `${[...refusedCode]
  .map(
    (digit, at) =>
      `<input id="box-${at + 1}" name="d${at + 1}" class="box" maxlength="1" inputmode="numeric" aria-label="Digit ${at + 1}" value="${digit}">`,
  )
  .join("")}
<script>
const boxes = [...document.querySelectorAll(".box")];
const next = () => boxes.find((box) => box.value === "") ?? boxes[boxes.length - 1];
boxes.forEach((box, at) => {
  box.addEventListener("focus", () => {
    if (next() !== box) next().focus();
  });
  box.addEventListener("input", () => {
    if (box.value !== "") next().focus();
  });
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Delete" && event.key !== "Backspace") return;
    event.preventDefault();
    box.value = "";
    boxes[Math.max(at - 1, 0)].focus();
  });
});
</script>`;

test("code boxes that still hold a refused code are emptied first, so the fresh code goes into every box", async ({
  page,
}) => {
  const received = await serve(page, heldBoxes);
  const step: AutofillStep = {
    fields: [1, 2, 3, 4, 5, 6].map((box) => ({ selector: `#box-${box}`, slot: "code" as const })),
    submit: 'button:text-is("Sign in")',
  };
  const host = await hostPage(page);
  const inspection = await Effect.runPromise(
    inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
  );
  if ("outcome" in inspection) throw new Error(`Fixture inspection refused: ${inspection.reason}`);
  const { keyboard } = await hostKeyboard(page);
  const report = await Effect.runPromise(
    fillAutofillStep({
      step,
      values: [...freshCode],
      inspection,
      page: host,
      keyboard,
      settleMs: 500,
    }),
  );
  expect(report).toMatchObject({
    outcome: "filled",
    fields: step.fields.map(() => ({ slot: "code", status: "filled" })),
    submit: "clicked",
  });
  const sent = received.map((form) => step.fields.map((_, at) => form.get(`d${at + 1}`)).join(""));
  expect(sent).toEqual([freshCode]);
});

// Chromium establishes real child targets; the provider fixture must retain their opener identity.
for (const state of ["authorized", "ambiguous", "replaced", "closed"] as const) {
  test(`the isolated host preserves ${state} authentication popup authority`, async ({ page }) => {
    const received: URLSearchParams[] = [];
    await page.context().route(`${site}/**`, async (route) => {
      if (route.request().method() === "POST") {
        received.push(new URLSearchParams(route.request().postData() ?? ""));
        await route.fulfill({ contentType: "text/html", body: "<p>Signed in</p>" });
      } else
        await route.fulfill({
          contentType: "text/html",
          body: `<form action="/session" method="post">${loginScreen}<button>Sign in</button></form>`,
        });
    });
    await page.goto(`${site}/login`);
    const open = async () => {
      const opened = page.waitForEvent("popup");
      await page.evaluate(() => window.open("/popup-form"));
      const popup = await opened;
      await popup.waitForLoadState("domcontentloaded");
      return popup;
    };
    const popup = await open();
    if (state === "ambiguous") await open();
    const host = await hostPage(page);
    const step: AutofillStep = {
      ...loginStep,
      popup: { opener: "primary", origin: site },
    };
    const inspection = await Effect.runPromise(
      inspectAutofillStep({ step, page: host, siteOrigin: site, authenticationOrigins: [] }),
    );
    if (state === "ambiguous") {
      expect(inspection).toMatchObject({ outcome: "refused", reason: "popup_ambiguous" });
      for (const candidate of page.context().pages())
        expect(await candidate.locator("input[name=username]").inputValue()).toBe("");
      expect(received).toEqual([]);
      return;
    }
    if ("outcome" in inspection) throw new Error(`Refused: ${inspection.reason}`);
    let replacement: Page | undefined;
    if (state === "closed" || state === "replaced") {
      await popup.close();
      if (state === "replaced") replacement = await open();
    }
    const { keyboard } = await hostKeyboard(state === "authorized" ? popup : page);
    const report = await Effect.runPromise(
      fillAutofillStep({
        step,
        values: [username, password],
        inspection,
        page: host,
        keyboard,
        settleMs: 500,
      }),
    );
    if (state === "authorized") {
      expect(report).toMatchObject({ outcome: "filled", submit: "clicked" });
      expect(received.map((form) => Object.fromEntries(form))).toEqual([{ username, password }]);
    } else {
      expect(report).toMatchObject({
        outcome: "refused",
        reason: state === "replaced" ? "credential_target_refused" : "popup_missing",
        target: "popup",
      });
      expect(received).toEqual([]);
      if (replacement !== undefined) {
        expect(await replacement.locator("input[name=username]").inputValue()).toBe("");
        expect(await replacement.locator("input[name=password]").inputValue()).toBe("");
      }
    }
  });
}
