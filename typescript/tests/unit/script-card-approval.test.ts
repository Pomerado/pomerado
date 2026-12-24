import { Cause, Effect, Exit, Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ExecutionContext, makeEffectJournal } from "../../src/runtime/context.js";
import { Deadline } from "../../src/runtime/deadline.js";
import { OperationFailure } from "../../src/runtime/operation-failure.js";
import { executeKernelOperation } from "../../src/runtime/kernel-operation-run.js";
import type { KernelExecuteClient } from "../../src/runtime/kernel-operation.js";
import { defineOperation } from "../../src/runtime/operation.js";
import type {
  ScriptCardApprovalAnswer,
  ScriptCardApprovalRequest,
  ScriptCardFillRequest,
} from "../../src/runtime/script-card-fill.js";

/** A page that takes no call: an approval reads nothing from it. */
const noCalls: KernelExecuteClient = {
  browsers: {
    playwright: {
      execute: async () => {
        throw new Error("The script made no page call");
      },
    },
  },
};

const total = { amount: "0", currency: "USD" };

/** A script that asks the cardholder's approval of `request` and returns what it got. */
const approving = (request: unknown) =>
  defineOperation(
    { input: Schema.Struct({}), output: Schema.Unknown },
    async ({ approveCard, remainingMs }) => ({
      ...(await approveCard(request as ScriptCardApprovalRequest)),
      remainingMs: remainingMs(),
    }),
  );

/**
 * A script written as the caller-input skill says: it stops only on a refusal, which throws, and
 * goes on to fill the card on any answer, the host asking at the fill when it approved nothing.
 */
const approvingThenFilling = defineOperation(
  { input: Schema.Struct({}), output: Schema.Unknown },
  async ({ approveCard, fillCard }) => {
    const approval = await approveCard({ total });
    if (!approval.approved && approval.asksAtFill !== true)
      throw new Error("The card wasn't approved");
    return fillCard({ fields: [{ selector: "#number", slot: "card_number" }], total });
  },
);

const run = async (
  request: unknown,
  cardApproval?: (request: ScriptCardApprovalRequest) => Promise<ScriptCardApprovalAnswer>,
  // A clock that stands still unless a test moves it.
  deadline = Deadline.after(60_000, () => 0),
  script: typeof approvingThenFilling = approving(request),
  cardFill?: (request: ScriptCardFillRequest) => Promise<{ outcome: "filled"; fields: [] }>,
  host: {
    readonly noPaymentMethod?: boolean;
    readonly spendingCap?: { readonly amount: string; readonly currency: string };
  } = {},
) => {
  const journal = await Effect.runPromise(makeEffectJournal);
  return Effect.runPromiseExit(
    Effect.scoped(
      executeKernelOperation(
        script,
        {},
        {
          kernel: noCalls,
          sessionId: "session-1",
          ...(cardApproval === undefined ? {} : { cardApproval }),
          ...(cardFill === undefined ? {} : { cardFill }),
          ...host,
        },
      ).pipe(
        Effect.provideService(ExecutionContext, {
          deadline,
          journal,
          events: { emit: () => Effect.void },
          capture: { start: Effect.void, finish: Effect.void },
        }),
      ),
    ),
  );
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) throw new Error("Expected the script to fail");
  return Option.getOrUndefined(Cause.failureOption(exit.cause));
};

describe("a script's approveCard", () => {
  it("passes the total to the host and pauses the deadline while the cardholder approves", async () => {
    let now = 0;
    const seen: ScriptCardApprovalRequest[] = [];
    const exit = await run(
      { total },
      async (request) => {
        seen.push(request);
        // The cardholder takes longer than the whole budget.
        now += 25 * 60_000;
        return { outcome: "approved" };
      },
      Deadline.after(60_000, () => now),
    );
    expect(exit).toEqual(Exit.succeed({ approved: true, remainingMs: 60_000 }));
    expect(seen).toEqual([{ total }]);
  });

  it("approves nothing ahead on a host that asks only at the fill, and says the fill asks", async () => {
    const asksAtFill = { approved: false, asksAtFill: true, remainingMs: 60_000 };
    expect(await run({ total })).toEqual(Exit.succeed(asksAtFill));
    expect(await run({ total }, async () => ({ outcome: "not_needed" }))).toEqual(
      Exit.succeed(asksAtFill),
    );
  });

  it("lets a script go on to the fill when the host asks the cardholder there", async () => {
    const filled: ScriptCardFillRequest[] = [];
    const exit = await run(
      { total },
      async () => ({ outcome: "not_needed" }),
      undefined,
      approvingThenFilling,
      async (request) => {
        filled.push(request);
        return { outcome: "filled", fields: [] };
      },
    );
    expect(exit).toEqual(Exit.succeed({ outcome: "filled", fields: [] }));
    expect(filled).toEqual([{ fields: [{ selector: "#number", slot: "card_number" }], total }]);
  });

  it("fails as not sent with the host's reason when the host refused", async () => {
    const failure = failureOf(
      await run({ total }, async () => ({
        outcome: "refused",
        message: "Nothing was charged: payment_cancelled.",
      })),
    );
    expect(failure).toBeInstanceOf(OperationFailure);
    expect(failure).toMatchObject({
      message: "Nothing was charged: payment_cancelled.",
      dispatch: "not_sent",
    });
  });

  it("tells the script, before any hold, whether the host has no payment method for the run", async () => {
    const reading = defineOperation(
      { input: Schema.Struct({}), output: Schema.Unknown },
      async ({ noPaymentMethod }) => noPaymentMethod,
    );
    const none = { noPaymentMethod: true };
    expect(await run({}, undefined, undefined, reading, undefined, none)).toEqual(Exit.succeed(true));
    expect(await run({}, undefined, undefined, reading)).toEqual(Exit.succeed(false));
  });

  it("gives the script its run's spending cap read-only: amount and currency alone", async () => {
    const reading = defineOperation(
      { input: Schema.Struct({}), output: Schema.Unknown },
      async ({ spendingCap }) => ({ spendingCap, frozen: Object.isFrozen(spendingCap) }),
    );
    const host = { spendingCap: { amount: "50.00", currency: "EUR", minor: 5_000 } };
    expect(await run({}, undefined, undefined, reading, undefined, host)).toEqual(
      Exit.succeed({ spendingCap: { amount: "50.00", currency: "EUR" }, frozen: true }),
    );
    expect(await run({}, undefined, undefined, reading)).toEqual(
      Exit.succeed({ spendingCap: undefined, frozen: true }),
    );
  });

  it.each([
    ["names no total", {}],
    ["gives a total with a thousands separator", { total: { amount: "1,234.56", currency: "USD" } }],
    ["names fields beside the total", { total, fields: [{ selector: "#number", slot: "card_number" }] }],
  ])("refuses a request that %s, before the host", async (_, request) => {
    let called = false;
    const failure = failureOf(
      await run(request, async () => {
        called = true;
        return { outcome: "approved" };
      }),
    );
    expect(called).toBe(false);
    expect(failure).toMatchObject({ dispatch: "not_sent" });
  });
});
