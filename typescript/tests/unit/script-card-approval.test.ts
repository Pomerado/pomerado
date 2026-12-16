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

const run = async (
  request: unknown,
  cardApproval?: (request: ScriptCardApprovalRequest) => Promise<ScriptCardApprovalAnswer>,
  // A clock that stands still unless a test moves it.
  deadline = Deadline.after(60_000, () => 0),
) => {
  const journal = await Effect.runPromise(makeEffectJournal);
  return Effect.runPromiseExit(
    Effect.scoped(
      executeKernelOperation(
        approving(request),
        {},
        {
          kernel: noCalls,
          sessionId: "session-1",
          ...(cardApproval === undefined ? {} : { cardApproval }),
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

  it("approves nothing ahead on a host that asks only at the fill", async () => {
    expect(await run({ total })).toEqual(Exit.succeed({ approved: false, remainingMs: 60_000 }));
    expect(await run({ total }, async () => ({ outcome: "not_needed" }))).toEqual(
      Exit.succeed({ approved: false, remainingMs: 60_000 }),
    );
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
