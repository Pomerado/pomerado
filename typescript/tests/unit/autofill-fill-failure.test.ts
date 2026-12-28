import { Effect, Fiber, TestClock, TestContext } from "effect";
import { expect, it } from "vitest";
import { fillAutofillStep } from "../../src/destinations/autofill-fill.js";
import type { AutofillInspection, AutofillStep } from "../../src/destinations/autofill-step.js";
import { makeCredentialKeyboard } from "../../src/destinations/credential-keyboard.js";

const inspection: AutofillInspection = {
  page: "https://member.example.com/login",
  targets: { fields: [], submit: null },
  siteOrigin: "https://member.example.com",
  authenticationOrigins: [],
  screen: { origin: "https://member.example.com", fields: [], submit: null, buttons: [] },
};

it("does not type a card value when the focus reply is off the approved checkout", async () => {
  const typed: string[] = [];
  const report = await Effect.runPromise(
    fillAutofillStep({
      step: { fields: [{ slot: "card_number", selector: "#card" }] },
      values: ["synthetic-card"],
      inspection,
      page: {
        targetId: "primary",
        execute: () => Effect.succeed({ focused: true, url: "https://unapproved.example.org/" }),
      },
      keyboard: {
        insertText: (_target, value) =>
          Effect.sync(() => {
            typed.push(value);
            return "inserted" as const;
          }),
      },
      settleMs: 0,
    }),
  );
  expect(typed).toEqual([]);
  expect(report).toMatchObject({
    outcome: "refused",
    reason: "credential_target_refused",
    failureDetail: { context: { check: "top_document" } },
  });
});

const fieldTarget = {
  ownerUrl: inspection.screen.origin,
  documentOrigin: inspection.screen.origin,
  editable: true,
  control: "text" as const,
  actions: [],
  methods: [],
};

it.each([
  ["owner", { ownerUrl: "https://other.example.com" }],
  ["document", { documentOrigin: "https://other.example.com" }],
  ["ancestor", { ancestors: ["https://other.example.com"] }],
] as const)("does not type a credential when a control's %s origin changes after inspection", async (_kind, changes) => {
  const typed: string[] = [];
  let changed = true;
  const report = await Effect.runPromise(
    fillAutofillStep({
      step: { fields: [{ slot: "password", selector: "#password" }] },
      values: ["synthetic-value"],
      inspection: { ...inspection, lockOrigins: true, targets: { fields: [fieldTarget], submit: null } },
      page: {
        targetId: "primary",
        execute: () => Effect.sync(() => {
          if (!changed) return { focused: true, url: inspection.page };
          changed = false;
          return { changed: { fields: [{ ...fieldTarget, ...changes }], submit: null }, url: inspection.page };
        }),
      },
      keyboard: {
        insertText: (_target, value) =>
          Effect.sync(() => {
            typed.push(value);
            return "inserted" as const;
          }),
      },
      settleMs: 0,
    }),
  );
  expect(typed).toEqual([]);
  expect(report).toMatchObject({ outcome: "refused", reason: "credential_target_refused", target: 0 });
});

const lostReply = (step: AutofillStep, values: readonly string[], siteMutation: () => void) =>
  Effect.runPromise(
    fillAutofillStep({
      step,
      values,
      inspection,
      page: {
        targetId: "primary",
        execute: () =>
          Effect.suspend(() => {
            siteMutation();
            return Effect.fail(new Error("The page executed, but its reply was lost"));
          }),
      },
      keyboard: { insertText: () => Effect.succeed("inserted" as const) },
    }),
  );

it("reports uncertainty when the first date fill ran but its reply was lost", async () => {
  let dateOnSite = "";
  const report = await lostReply(
    { fields: [{ slot: "date_of_birth", selector: "#birth-date" }] },
    ["1990-01-01"],
    () => {
      dateOnSite = "1990-01-01";
    },
  );
  expect(dateOnSite).toBe("1990-01-01");
  expect(report).toMatchObject({ outcome: "uncertain", reason: "fill_call_failed" });
});

it("reports uncertainty when a submit-only method choice ran but its reply was lost", async () => {
  let chosenMethod: string | undefined;
  const report = await lostReply({ fields: [], submit: "#text-message" }, [], () => {
    chosenMethod = "sms";
  });
  expect(chosenMethod).toBe("sms");
  expect(report).toMatchObject({ outcome: "uncertain", reason: "fill_call_failed" });
});

it("refuses an initial focus whose reply was lost before any credential reached the site", async () => {
  const report = await lostReply(
    { fields: [{ slot: "password", selector: "#password" }], submit: "#sign-in" },
    ["synthetic-password"],
    () => {},
  );
  expect(report).toMatchObject({
    outcome: "refused",
    reason: "page_unavailable",
    failureDetail: { operation: "autofill.fill", context: { call: "focus", slot: "password" } },
  });
});

it("keeps atomic insertion uncertain when it reached the site but its reply was lost", async () => {
  let siteValue = "";
  const report = await Effect.runPromise(
    fillAutofillStep({
      step: { fields: [{ slot: "password", selector: "#password" }] },
      values: ["synthetic-password"],
      inspection,
      page: {
        targetId: "primary",
        execute: () => Effect.succeed({ focused: true, url: inspection.page }),
      },
      keyboard: {
        insertText: (_target, value) =>
          Effect.suspend(() => {
            siteValue = value;
            return Effect.fail(new Error("Private insertion reply lost"));
          }),
      },
    }),
  );
  expect(siteValue).toBe("synthetic-password");
  expect(report).toMatchObject({ outcome: "uncertain", reason: "fill_call_failed" });
});

it("gives up unticking a choice step's checkboxes within its limit when the page never answers", async () => {
  const calls: string[] = [];
  const fill = fillAutofillStep({
    step: { fields: [{ slot: "code", selector: "#grid" }], submit: "#go" },
    values: ["7 3 kite"],
    inspection: {
      ...inspection,
      screen: {
        ...inspection.screen,
        fields: [
          {
            tag: "ul",
            role: null,
            formMethod: null,
            type: null,
            name: null,
            id: "grid",
            autocomplete: null,
            inputmode: null,
            label: null,
            placeholder: null,
            ariaLabel: null,
            text: null,
            slot: "code",
            codeChoices: ["seven", "three", "kite"],
          },
        ],
      },
    },
    page: {
      targetId: "primary",
      // The ticks fail, and the untick after them never answers.
      execute: (code) => {
        calls.push(code);
        return calls.length === 1 ? Effect.succeed({ chosen: false, url: inspection.page }) : Effect.never;
      },
    },
    keyboard: { insertText: () => Effect.succeed("inserted" as const) },
  });
  const report = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(fill);
      for (let second = 0; second < 20; second++) yield* TestClock.adjust("1 second");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
  expect(report).toMatchObject({ outcome: "filled", submit: "not_attempted" });
  expect(calls).toHaveLength(2);
});

/** A DevTools stand-in holding one field marked with the binding key, in a child frame. */
const recordingCdp = () => {
  const sent: { readonly method: string; readonly params: Record<string, unknown> }[] = [];
  const cdp = {
    sessions: () => ["page"],
    send: (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      switch (method) {
        case "DOM.getDocument":
          return Promise.resolve({
            root: {
              backendNodeId: 1,
              children: [
                {
                  backendNodeId: 2,
                  frameId: "child-frame",
                  contentDocument: {
                    backendNodeId: 3,
                    children: [{ backendNodeId: 4, attributes: ["data-binding", ""] }],
                  },
                },
              ],
            },
          });
        case "DOM.resolveNode":
          return Promise.resolve({ object: { objectId: "field" } });
        case "Runtime.callFunctionOn":
          return Promise.resolve({ result: { value: "inserted" } });
        default:
          return Promise.resolve({});
      }
    },
  };
  return { cdp, sent };
};
const target = { bindingKey: "data-binding", documentOrigin: "https://member.example.com" };

it("types a credential in the bound field's main world with four DevTools commands", async () => {
  const { cdp, sent } = recordingCdp();
  expect(await Effect.runPromise(makeCredentialKeyboard(cdp).insertText(target, "s3cret"))).toBe(
    "inserted",
  );
  expect(sent.map(({ method }) => method)).toEqual([
    "DOM.getDocument",
    "DOM.resolveNode",
    "Runtime.callFunctionOn",
    "Runtime.releaseObject",
  ]);
  expect(sent[1]?.params).toEqual({ backendNodeId: 4 });
  expect(sent[2]?.params["arguments"]).toEqual([
    { value: "data-binding" },
    { value: "https://member.example.com" },
    { value: "s3cret" },
    { value: false },
  ]);
});

it("resolves the field in the execution context a host's binding world returns", async () => {
  const { cdp, sent } = recordingCdp();
  const bindings: unknown[] = [];
  const keyboard = makeCredentialKeyboard(cdp, undefined, (_cdp, binding) =>
    Effect.sync(() => {
      bindings.push(binding);
      return 42;
    }),
  );
  expect(await Effect.runPromise(keyboard.insertText(target, "s3cret"))).toBe("inserted");
  expect(bindings).toEqual([{ sessionId: "page", frameId: "child-frame" }]);
  expect(sent[1]).toEqual({
    method: "DOM.resolveNode",
    params: { backendNodeId: 4, executionContextId: 42 },
  });
});

it("types nothing when a host's binding world fails", async () => {
  const { cdp, sent } = recordingCdp();
  const keyboard = makeCredentialKeyboard(cdp, undefined, () =>
    Effect.fail(new Error("World unavailable")),
  );
  expect(await Effect.runPromise(keyboard.insertText(target, "s3cret"))).toBe("binding_unresolved");
  expect(sent.map(({ method }) => method)).toEqual(["DOM.getDocument"]);
});

it.each([0, 1])("reports whether an interrupted field received any keys (%i)", async (ready) => {
  const { cdp } = recordingCdp();
  let checks = 0;
  const keyboard = makeCredentialKeyboard({
    ...cdp,
    send: (method, params) => {
      if (method !== "Runtime.callFunctionOn") return cdp.send(method, params);
      return Promise.resolve({
        result: params["returnByValue"] === false
          ? { objectId: "guard" }
          : { value: checks++ < ready ? "ready" : "focus_moved" },
      });
    },
  });
  const report = await Effect.runPromise(
    fillAutofillStep({
      step: { fields: [{ slot: "username", selector: "#name" }] },
      values: ["sample"],
      inspection: { ...inspection, targets: { fields: [fieldTarget], submit: null } },
      page: {
        targetId: "primary",
        execute: () => Effect.succeed({ focused: true, url: inspection.page }),
      },
      keyboard: { insertText: (_target, value, options) => keyboard.insertText(target, value, options) },
      typing: "keyboard",
      settleMs: 0,
    }),
  );
  if (ready === 0) expect(report).toMatchObject({ outcome: "refused", reason: "credential_target_refused" });
  else expect(report).toMatchObject({
    outcome: "filled",
    typed: true,
    submit: "not_attempted",
    fields: [{ status: "failed" }],
  });
});

it("keeps per-field delivery evidence when a second fill ends early", async () => {
  const replies = [
    { dismiss: "not_shown" },
    { focused: true },
    { focused: true },
    { submit: "blocked", blockedBy: { tag: "div", role: "dialog" } },
    { closed: false },
    { dismiss: "clicked", emptied: true },
    { focused: false },
  ];
  const report = await Effect.runPromise(
    fillAutofillStep({
      step: {
        fields: [
          { slot: "username", selector: "#name" },
          { slot: "recovery_code", selector: "#code" },
        ],
        submit: "#continue",
        dismiss: "#dismiss",
      },
      values: ["sample", "placeholder"],
      inspection: { ...inspection, targets: { fields: [fieldTarget, fieldTarget], submit: null } },
      page: {
        targetId: "primary",
        execute: () => Effect.sync(() => ({ ...replies.shift(), url: inspection.page })),
      },
      keyboard: { insertText: () => Effect.succeed("inserted" as const) },
      settleMs: 0,
    }),
  );
  expect(report).toMatchObject({
    outcome: "filled",
    submit: "not_attempted",
    fields: [
      { slot: "username", status: "failed", reached: true },
      { slot: "recovery_code", status: "not_attempted", reached: true },
    ],
  });
});

// A page that keeps changing a control while the host waits for it to enable the submit is
// refused on the third change of the whole wait, not let off because each retry starts a new call.
it("refuses a page that keeps changing its controls while the submit stays disabled", async () => {
  const site = "https://member.example.com";
  const target = {
    ownerUrl: site,
    documentOrigin: site,
    actions: [`${site}/session`],
    methods: ["post"],
    submitMethod: "post",
    editable: true,
    control: "text" as const,
  };
  const submit = { ...target, editable: false, control: "other" as const };
  const step: AutofillStep = {
    fields: [{ slot: "password", selector: "#password" }],
    submit: "#continue",
  };
  let readOnly = false;
  let submitCalls = 0;
  const started = Date.now();
  const report = await Effect.runPromise(
    fillAutofillStep({
      step,
      values: ["synthetic-password"],
      inspection: {
        ...inspection,
        targets: { fields: [target], submit },
        screen: { ...inspection.screen, origin: site },
      },
      page: {
        targetId: "primary",
        execute: (code: string) =>
          Effect.sync(() => {
            if (!code.includes("guardKey")) return { focused: true, url: inspection.page };
            // Each retry first finds the password field toggled, then the submit still disabled.
            submitCalls++;
            if (submitCalls % 2 === 0) return { submit: "disabled", url: inspection.page };
            readOnly = !readOnly;
            return {
              changed: { fields: [{ ...target, editable: !readOnly }], submit },
              url: inspection.page,
            };
          }),
      },
      keyboard: { insertText: () => Effect.succeed("inserted" as const) },
      settleMs: 0,
    }),
  );
  expect(report).toMatchObject({
    outcome: "filled",
    fields: [{ slot: "password", status: "filled" }],
    submit: "refused",
    failureDetail: { phase: "change", context: { check: "change" } },
  });
  expect(submitCalls).toBe(5);
  expect(Date.now() - started).toBeLessThan(4_000);
}, 10_000);
