import { AsyncLocalStorage } from "node:async_hooks";
import type { Browser } from "playwright";
import { cdpMethods, type NativeWorkerPhase } from "./playwright-protocol.js";

type Report = (
  phase: typeof NativeWorkerPhase.Type.phase,
  fields?: Pick<typeof NativeWorkerPhase.Type, "method" | "result">,
) => void;
interface Command {
  readonly method: number;
  readonly sentMs: number;
}
interface Call {
  readonly pending: Map<number, Command>;
  readonly snapshot: BigInt64Array;
  readonly report: Report;
  sent: boolean;
  replied: boolean;
  ended: boolean;
}
interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly error?: unknown;
}
interface Connection {
  _protocolLogger: (direction: "send" | "receive", message: CdpMessage) => void;
}

/** One atomic word lets the parent read the oldest command even if the worker stalls. */
const publishOldest = (call: Call) => {
  const oldest = call.pending.values().next().value;
  Atomics.store(
    call.snapshot,
    0,
    oldest === undefined ? 0n : (BigInt(oldest.sentMs) << 8n) | BigInt(oldest.method + 1),
  );
};

export const oldestCdpCommand = (snapshot: BigInt64Array, now: number) => {
  const word = Atomics.load(snapshot, 0);
  if (word === 0n) return {};
  return {
    method: cdpMethods[Number(word & 255n) - 1] ?? "other",
    outstandingMs: Math.max(0, now - Number(word >> 8n)),
  };
};

/** Observes the in-process Chromium protocol logger of the pinned Playwright libraries. */
export const observeCdp = (browser: Browser) => {
  const client = browser as Browser & {
    readonly _connection?: {
      toImpl?: (browser: Browser) => { readonly _connection?: Connection } | undefined;
    };
  };
  const current = new AsyncLocalStorage<Call>();
  const pending = new Map<number, Call>();
  try {
    const connection = client._connection?.toImpl?.(browser)?._connection;
    const original = connection?._protocolLogger;
    if (connection === undefined || typeof original !== "function") return undefined;
    connection._protocolLogger = function (direction, message) {
      original.call(this, direction, message);
      const { id, method } = message;
      if (id === undefined) return;
      if (direction === "send") {
        const call = current.getStore();
        if (call === undefined || call.ended) return;
        const index = Math.max(
          0,
          cdpMethods.findIndex((entry) => entry === method),
        );
        call.pending.set(id, { method: index, sentMs: Math.round(performance.now()) });
        pending.set(id, call);
        if (call.pending.size === 1) publishOldest(call);
        if (!call.sent) {
          call.sent = true;
          call.report("first_cdp_sent", { method: cdpMethods[index] ?? "other" });
        }
      } else {
        const call = pending.get(id);
        const command = call?.pending.get(id);
        if (call === undefined || command === undefined) return;
        const wasOldest = call.pending.keys().next().value === id;
        pending.delete(id);
        call.pending.delete(id);
        if (wasOldest) publishOldest(call);
        if (!call.replied) {
          call.replied = true;
          call.report("first_cdp_reply", {
            method: cdpMethods[command.method] ?? "other",
            result: message.error === undefined ? "ok" : "error",
          });
        }
      }
    };
  } catch {
    return undefined;
  }
  return (snapshot: SharedArrayBuffer, report: Report) => {
    const call: Call = {
      pending: new Map(),
      snapshot: new BigInt64Array(snapshot),
      report,
      sent: false,
      replied: false,
      ended: false,
    };
    return {
      run: <A>(work: () => A) => current.run(call, work),
      end: () => {
        call.ended = true;
        for (const id of call.pending.keys()) pending.delete(id);
        call.pending.clear();
        publishOldest(call);
      },
    };
  };
};
