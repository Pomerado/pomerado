import { Data, Deferred, Effect, Exit, Fiber } from "effect";
import { expect, it } from "vitest";
import type { AutofillInspection, AutofillSlot, AutofillStepReport } from "../../src/destinations/autofill-step.js";
import { makeReplay } from "../../src/runtime/autofill-replay-session.js";
import type { AutofillReplayInput } from "../../src/runtime/autofill-replay-steps.js";

class TestFailure extends Data.TaggedError("TestFailure") {}

const origin = "https://example.test";
const page = `${origin}/login`;
const password = { selector: "#password", slot: "password" } as const;
const recovery = { selector: "#recovery", slot: "recovery_code" } as const;
const zip = { selector: "#zip", slot: "zip" } as const;
const code = { code: "synthetic-recovery-code", remaining: 1 };
const target = {
  documentOrigin: origin,
  ownerUrl: null,
  actions: [],
  methods: [],
  editable: true,
  control: "text",
} as const;

const inspection = (...slots: AutofillSlot[]): AutofillInspection => ({
  page,
  siteOrigin: origin,
  authenticationOrigins: [],
  targets: { fields: slots.map(() => target), submit: null },
  screen: {
    origin,
    fields: slots.map((slot) => ({
      slot,
      tag: "input",
      role: null,
      formMethod: null,
      type: "text",
      name: null,
      id: null,
      autocomplete: null,
      inputmode: null,
      label: null,
      placeholder: null,
      ariaLabel: null,
      text: null,
    })),
    submit: null,
    buttons: [],
  },
});

const fixture = (
  fill: AutofillReplayInput<TestFailure>["hooks"]["fill"],
  registeredSecretMatches: AutofillReplayInput<TestFailure>["broker"]["registeredSecretMatches"] =
    () => Effect.succeed([]),
) => {
  const settled: { taken: number; reached: boolean }[] = [];
  const input: AutofillReplayInput<TestFailure> = {
    recipe: {
      version: 1,
      steps: [{ page, fields: [zip] }],
      signedIn: { selector: "#signed-in" },
    },
    hooks: {
      open: () => Effect.void,
      inspect: () => Effect.succeed({
        ...inspection("zip"),
        page: "https://other.example.test/login",
      }),
      check: () => Effect.succeed({ signedIn: false, failed: "indicator_not_visible", url: page }),
      confirm: () => Effect.succeed({ signedIn: false, failed: "indicator_not_visible", url: page }),
      fill,
    },
    entryUrl: page,
    credentials: { username: "synthetic-user" },
    ask: () => Effect.dieMessage("Unexpected input request"),
    broker: { register: () => Effect.void, registeredSecretMatches },
    site: "example.test",
    correlation: undefined,
    emit: () => Effect.void,
    failures: { unanswered: () => new TestFailure(), unavailable: () => new TestFailure() },
    sent: { current: false },
    hosted: {
      settleRecoveryCodes: (codes, reached) => Effect.sync(() => {
        if (codes.length > 0) settled.push({ taken: codes.length, reached });
      }),
    },
  };
  return { replay: makeReplay(input), settled };
};

const report = (fields: AutofillStepReport & { outcome: "filled" }) => Effect.succeed(fields);

it("does not correct an extra value when the inspection's origin changes", async () => {
  let fills = 0;
  const { replay } = fixture(() => {
    fills += 1;
    return report({ outcome: "filled", fields: [{ slot: "zip", status: "filled" }], submit: "none", url: page });
  });
  const step = { fields: [zip] };
  await Effect.runPromise(replay.runStep(
    step, inspection("zip"), undefined, false, undefined, [], undefined,
    Effect.succeed({ step, values: ["01234"], recoveryCodes: [] }),
  ));
  replay.recordRejected(["zip"]);
  expect(await Effect.runPromise(replay.correctExtras(["zip"]))).toBe("screen_origin_changed");
  expect(fills).toBe(1);
});

it("releases a reserved recovery code when arming the fill fails", async () => {
  const { replay, settled } = fixture(
    () => Effect.dieMessage("Unexpected fill"),
    () => Effect.dieMessage("Broker unavailable"),
  );
  const step = { fields: [recovery] };
  const exit = await Effect.runPromiseExit(replay.runStep(
    step, inspection("recovery_code"), undefined, false, undefined, [], undefined,
    Effect.succeed({ step, values: [code.code], recoveryCodes: [code] }),
  ));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(settled).toEqual([{ taken: 1, reached: false }]);
});

it("releases an unattempted recovery code when an earlier field reaches the page", async () => {
  const { replay, settled } = fixture(() => report({
    outcome: "filled",
    fields: [
      { slot: "password", status: "filled" },
      { slot: "recovery_code", status: "not_attempted" },
    ],
    submit: "not_attempted",
    url: page,
  }));
  const step = { fields: [password, recovery] };
  await Effect.runPromise(replay.runStep(
    step, inspection("password", "recovery_code"), undefined, false, undefined, [], undefined,
    Effect.succeed({ step, values: ["synthetic-password", code.code], recoveryCodes: [code] }),
  ));
  expect(settled).toEqual([{ taken: 1, reached: false }]);
  expect(replay.sent.maySent.has("recovery_code")).toBe(false);
});

it("does not give back a recovery code that reached the page before a stopped retype", async () => {
  const fields = [
    { slot: "password", status: "failed" },
    { slot: "recovery_code", status: "not_attempted", reached: true },
  ] as const;
  const { replay, settled } = fixture(() => report({
    outcome: "filled", fields, typed: true, submit: "not_attempted", url: page,
  }));
  const step = { fields: [password, recovery] };
  await Effect.runPromise(replay.runStep(
    step, inspection("password", "recovery_code"), undefined, false, undefined, [], undefined,
    Effect.succeed({ step, values: ["synthetic-password", code.code], recoveryCodes: [code] }),
  ));
  expect(settled).toEqual([{ taken: 1, reached: true }]);
});

it("settles a reserved recovery code conservatively if its fill is interrupted", async () => {
  const settled = await Effect.runPromise(Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const { replay, settled } = fixture(() => Deferred.succeed(started, undefined).pipe(
      Effect.zipRight(Effect.never),
    ));
    const step = { fields: [recovery] };
    const fiber = yield* Effect.fork(replay.runStep(
      step, inspection("recovery_code"), undefined, false, undefined, [], undefined,
      Effect.succeed({ step, values: [code.code], recoveryCodes: [code] }),
    ));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    return settled;
  }));
  expect(settled).toEqual([{ taken: 1, reached: true }]);
});
