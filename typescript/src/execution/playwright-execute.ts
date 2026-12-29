import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { Browser, BrowserServer } from "playwright";
import { Cause, Data, Deferred, Effect, Exit, Fiber, FiberId, Schema, type Scope } from "effect";
import {
  CredentialReadBack,
  type CredentialKeyboard,
} from "../destinations/credential-keyboard.js";
import { BrowserExecuteResponse, type BrowserExecute } from "../runtime/browser-execution.js";
import type { Dispatch } from "../runtime/errors.js";
import type { HostExecute } from "../runtime/host-execute.js";
import { oldestCdpCommand } from "./playwright-cdp-phases.js";
import {
  NativeWorkerAttach,
  NativeWorkerLoaded,
  NativeWorkerOptions,
  NativeWorkerReply,
  NativeWorkerWarm,
  NativeWorkerRequest,
  type NativeWorkerPhase,
  PlaywrightLibrary,
  makeCallGate,
} from "./playwright-protocol.js";

type NativePayload<A = typeof NativeWorkerRequest.Type> = A extends { readonly id: string }
  ? Omit<A, "id" | "cdpSnapshot">
  : never;
export type { PlaywrightLibrary };

/**
 * A running Chromium reached through its DevTools websocket, such as one started with
 * `--remote-debugging-port` or a cloud browser's CDP URL. The executor leaves each `alert`,
 * `confirm` and `prompt` in the browser's own context open for the host or a script's own listener
 * to answer, and accepts a `beforeunload` no listener takes.
 */
export interface PlaywrightCdpAttach {
  /** The websocket URL. The executor connects to it once, so a URL that works once will do. */
  readonly url: string;
  /** The page to drive, by its CDP target id. The default context's first page when absent. */
  readonly targetId?: string;
}

export interface PlaywrightOptions {
  /** A Playwright server's websocket endpoint, as `launchServer` or `playwright run-server` give. */
  readonly endpoint?: string;
  /** Attach over CDP to a running browser's own page instead; exclusive with `endpoint`. */
  readonly cdp?: PlaywrightCdpAttach;
  /** The Playwright build the executor drives the browser with. Defaults to `playwright`. */
  readonly library?: PlaywrightLibrary;
  readonly headless?: boolean;
  readonly startupTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  /**
   * The most bytes a script's result may take as JSON, for a caller whose scripts read large page
   * state. A positive integer of at most 64 MiB; 1 MiB when absent. A larger result fails the call
   * and names the limit. Console output keeps its own 1 MiB limit.
   */
  readonly resultLimitBytes?: number;
  /**
   * How many plain page calls (`execute`, `executeResponse`) may run on the page at once, for a
   * caller whose calls don't depend on each other, such as several fetches each in a context of its
   * own. An integer from 1 to 64; 1 when absent, so calls take turns. A typing watch or credential
   * call always runs alone, and calls sent after it wait for it. The calls share one `page`, so give
   * each its own context and don't navigate the shared page. A call that runs past its time still
   * stops the executor, and every other call running on it then fails as uncertain, never replayed.
   */
  readonly callsAtOnce?: number;
  /**
   * Keeps one worker thread started, with its Playwright library loaded, for the next executor
   * opened with the same library, which then skips that load (most of an open over CDP). The spare
   * is started once the executor opened with this is ready, not while its own worker still loads,
   * and only when the open succeeds; it holds no browser and never keeps the process running. A
   * host that limits how many executors open at once can count the spare's load as part of an
   * open by awaiting `prewarmPlaywrightSpare` after it, which waits for that same spare.
   */
  readonly warmSpare?: boolean;
  /**
   * The most the executor's worker thread lets its young generation grow to, in MiB, for a host
   * that keeps many executors open at once. V8 grows a thread's young generation with its
   * allocation rate, up to its default ceiling, and keeps that size once grown, so a thread that
   * only allocated quickly for a while keeps the memory it needed then. A low limit keeps each
   * thread's resident size small at the cost of more frequent minor garbage collections. An
   * integer from 1 to 1024; the engine's default when absent. A warm spare serves only executors
   * opened with its limit.
   */
  readonly workerYoungGenerationMb?: number;
}
/**
 * An answered script and which watched values its typing calls delivered, by index, each with the
 * URLs of the frames it may have gone into: when the call started and once it completed, and for
 * keys typed with nothing focused every address a frame of the page loaded while the call ran.
 */
const WatchedResponse = Schema.Struct({
  ...BrowserExecuteResponse.fields,
  typed: Schema.optionalWith(
    Schema.Array(Schema.Tuple(Schema.Number, Schema.Array(Schema.String))),
    { exact: true },
  ),
});

/**
 * Page code run while the host watches for `values`. A value counts as typed once a `fill`,
 * `type` or `pressSequentially` call on a page, frame, locator or keyboard got it as the text to
 * enter, completed without error and typed it where `where` accepts every URL reported for it: the
 * frame's when the call started and once it completed, and for keys typed with nothing focused
 * every frame's of the page and every address one loaded while the call ran. A call that failed
 * or typed elsewhere, or code that never ran, types nothing.
 */
export interface TypingWatch {
  readonly executeResponse: BrowserExecute;
  /** The indexes into `values` that a completed typing call delivered where wanted so far. */
  readonly typed: () => ReadonlySet<number>;
}

/** An answer to a native call: Kernel's, with `timedOut` on the answer to a call past its time. */
const NativeResponse = Schema.Struct({
  ...BrowserExecuteResponse.fields,
  timedOut: Schema.optionalWith(Schema.Literal(true), { exact: true }),
});

/**
 * `BrowserExecute` with the grace Kernel's client waits past Kernel's own `timeout_sec`. Given
 * `graceSec`, a call whose code is still running at `timeoutSec` while the browser answers gets
 * Kernel's answer to it, `{ success: false, error: "Execution timed out" }`, with `timedOut: true`
 * so a host can tell it from a script's own error of those words, and the executor stops, which
 * ends the code, as Kernel ends the call; only a call left unanswered `graceSec` longer fails, as
 * uncertain. Without it, a call still running at `timeoutSec` fails then.
 */
export type NativeExecute = (
  code: string,
  timeoutSec?: number,
  graceSec?: number,
  onPhase?: (phase: NativeCallPhase) => void,
) => Effect.Effect<typeof NativeResponse.Type, Error>;

export interface NativeCallPhase {
  readonly phase: typeof NativeWorkerPhase.Type.phase | "posted" | "timed_out";
  readonly monotonicMs: number;
  readonly timeoutMs: number;
  readonly graceMs: number;
  readonly method?: NonNullable<typeof NativeWorkerPhase.Type.method>;
  readonly result?: NonNullable<typeof NativeWorkerPhase.Type.result>;
  readonly outstandingMs?: number;
}

/** Why a native executor stopped; `failed` is another failure, such as a malformed worker reply. */
export type NativeStopReason =
  | "timeout"
  | "cancelled"
  | "disconnected"
  | "worker_exited"
  | "closed"
  | "failed";

/**
 * A call that failed because its executor stopped, with fixed codes beside its message, which
 * stays as it was. `dispatch` is `not_sent` for a call refused because the executor had already
 * stopped, which reached no page, and `unknown` for one that may have run. `reason` says why the
 * executor stopped: a call ran past its time or was cancelled, the browser disconnected, the worker
 * thread ended (out of memory too), or the executor was closed. A stop whose cleanup is unconfirmed
 * fails as an `AggregateError` whose first error is this one.
 */
export class NativeExecutorStopped extends Data.TaggedError("NativeExecutorStopped")<{
  readonly message: string;
  readonly dispatch: Exclude<Dispatch, "sent">;
  readonly reason: NativeStopReason;
  /** The worker's own error, when its thread ended on one. */
  readonly cause?: unknown;
}> {}
const stoppedBy = (reason: NativeStopReason, message: string) =>
  new NativeExecutorStopped({ message, dispatch: "unknown", reason });

export interface PlaywrightExecutor {
  readonly sessionId: string;
  readonly targetId: string;
  /** The IANA zone the page ran in when the executor started, a script's `browserTimeZone`. */
  readonly timeZone?: string;
  readonly executeResponse: NativeExecute;
  /** Runs page code as `executeResponse` does, watching which of `values` it types `where`. */
  readonly watchTyping: (
    values: readonly string[],
    where: (frameUrl: string) => boolean,
  ) => TypingWatch;
  readonly execute: HostExecute;
  readonly keyboard: CredentialKeyboard;
  readonly close: Effect.Effect<void, Error>;
}

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error("Native Playwright transport failed", { cause });
const promise = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: asError });
const loadChromium = (library: PlaywrightLibrary) =>
  promise(async () => ((await import(library)) as typeof import("playwright")).chromium);
const duration = (value: number, name: string) => {
  if (!Number.isFinite(value) || value <= 0 || value > 300_000)
    throw new Error(`${name} must be positive and at most 300000 ms`);
  return value;
};
const resultLimit = (value: number) => {
  if (!Number.isInteger(value) || value <= 0 || value > 67_108_864)
    throw new Error("resultLimitBytes must be a positive integer and at most 67108864 bytes");
  return value;
};

const youngGenerationLimit = (value: number) => {
  if (!Number.isInteger(value) || value < 1 || value > 1024)
    throw new Error("workerYoungGenerationMb must be an integer from 1 to 1024");
  return value;
};

const callsLimit = (value: number) => {
  if (!Number.isInteger(value) || value < 1 || value > 64)
    throw new Error("callsAtOnce must be an integer from 1 to 64");
  return value;
};

interface PendingResponse {
  readonly complete: (result: Effect.Effect<unknown, Error>) => void;
  readonly report?: (phase: Omit<NativeCallPhase, "timeoutMs" | "graceMs">) => void;
}
interface NativeOwnership {
  readonly remote: boolean;
  readonly cleanupTimeoutMs: number;
  readonly pending: Map<string, PendingResponse>;
  server?: BrowserServer;
  supervisor?: Browser;
  worker?: Worker;
  contextId?: string;
  /** Why the executor stopped, once it has. */
  stopped?: NativeStopReason;
  stopFiber?: Fiber.RuntimeFiber<void, Error>;
}

const verifyOwnedContextClosed = (owner: NativeOwnership) =>
  Effect.gen(function* () {
    const { supervisor, contextId } = owner;
    if (contextId === undefined) return;
    if (supervisor === undefined || !supervisor.isConnected()) {
      if (owner.remote)
        return yield* Effect.fail(
          new Error("Browser disconnected; owned remote context cleanup is unconfirmed"),
        );
      return;
    }
    const cdp = yield* promise(() => supervisor.newBrowserCDPSession());
    return yield* Effect.gen(function* () {
      while (true) {
        const { browserContextIds } = yield* promise(() => cdp.send("Target.getBrowserContexts"));
        if (!browserContextIds.includes(contextId)) return;
        yield* Effect.sleep(10);
      }
    }).pipe(
      Effect.ensuring(
        promise(() => cdp.detach()).pipe(
          Effect.timeoutFail({
            duration: owner.cleanupTimeoutMs,
            onTimeout: () =>
              new Error("Ownership inspection detach timed out; cleanup unconfirmed"),
          }),
          Effect.interruptible,
          Effect.orDie,
        ),
      ),
    );
  });

/** Stops the executor for `reason`; any other call still running on it fails with `others`. */
const releaseNativeOwnership = (owner: NativeOwnership, reason: Error, others: Error) =>
  Effect.gen(function* () {
    const failures: Error[] = [];
    const release = (run: Effect.Effect<unknown, Error>, operation: string) =>
      run.pipe(
        Effect.interruptible,
        Effect.timeoutFail({
          duration: owner.cleanupTimeoutMs,
          onTimeout: () => new Error(`${operation} timed out; remote cleanup is unconfirmed`),
        }),
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) failures.push(asError(Cause.squash(exit.cause)));
          }),
        ),
      );
    if (owner.worker !== undefined) {
      const worker = owner.worker;
      yield* release(
        promise(() => worker.terminate()),
        "Native execution stop",
      );
    }
    // Disconnect owns every context this worker created, including script-created contexts.
    yield* release(verifyOwnedContextClosed(owner), "Owned context cleanup verification");
    if (owner.supervisor !== undefined) {
      const supervisor = owner.supervisor;
      yield* release(
        promise(() => supervisor.close()),
        "Native supervisor disconnect",
      );
    }
    if (owner.server !== undefined) {
      const server = owner.server;
      yield* release(
        promise(() => server.close()),
        "Owned Chromium shutdown",
      );
    }
    const unconfirmed = (error: Error) =>
      failures.length > 0
        ? new AggregateError([error, ...failures], "Native execution stopped; cleanup unconfirmed")
        : error;
    const othersFailure = unconfirmed(others);
    for (const { complete } of owner.pending.values()) complete(Effect.fail(othersFailure));
    owner.pending.clear();
    if (failures.length > 0) return yield* Effect.fail(unconfirmed(reason));
  });

const stopNative = (owner: NativeOwnership, reason: Error, others = reason) =>
  Effect.suspend(() => {
    owner.stopped ??= reason instanceof NativeExecutorStopped ? reason.reason : "failed";
    owner.stopFiber ??= Effect.runFork(
      releaseNativeOwnership(owner, reason, others).pipe(Effect.interruptible),
    );
    return Fiber.join(owner.stopFiber);
  }).pipe(Effect.uninterruptible);

const stopFromCallback = <A>(
  owner: NativeOwnership,
  reason: Error,
  resume: (result: Effect.Effect<A, Error>) => void,
  others = reason,
) =>
  Effect.runCallback(stopNative(owner, reason, others), {
    onExit: (exit) =>
      resume(Effect.fail(Exit.isFailure(exit) ? asError(Cause.squash(exit.cause)) : reason)),
  });

/** Kernel's answer to a call still running at its limit: the executor stops, ending its code. */
const answeredTimeout = (owner: NativeOwnership) =>
  stopNative(
    owner,
    stoppedBy("timeout", "Native browser execution timed out and was stopped"),
    stoppedBy(
      "timeout",
      "Native browser execution stopped because another call timed out; completion uncertain; call was not replayed",
    ),
  ).pipe(Effect.as({ success: false, error: "Execution timed out", timedOut: true }));

const bindNativeWorker = (owner: NativeOwnership, worker: Worker, startupTimeoutMs: number) =>
  Effect.async<{ targetId: string; timeZone?: string }, Error>((resume) => {
    const fail = (error: Error) => {
      clearTimeout(timer);
      stopFromCallback(owner, error, resume);
    };
    const timer = setTimeout(
      () => fail(new Error("Native browser startup timed out")),
      startupTimeoutMs,
    );
    worker.on("message", (message: unknown) => {
      const decoded = Schema.decodeUnknownEither(NativeWorkerReply)(message);
      if (decoded._tag === "Left") {
        fail(new Error("Malformed native worker response", { cause: decoded.left }));
        return;
      }
      const reply = decoded.right;
      if (reply.kind === "ready") {
        clearTimeout(timer);
        if (reply.contextId !== undefined) owner.contextId = reply.contextId;
        resume(
          Effect.succeed({
            targetId: reply.targetId,
            ...(reply.timeZone === undefined ? {} : { timeZone: reply.timeZone }),
          }),
        );
      } else if (reply.kind === "disconnected") {
        if (!owner.stopped)
          fail(stoppedBy("disconnected", "Native browser disconnected; completion uncertain"));
      } else if (reply.kind === "loaded") {
        // A warm worker's library load, which a spare's own listener tracks.
      } else if (reply.kind === "phase") {
        const { phase, monotonicMs, method, result, outstandingMs } = reply;
        owner.pending.get(reply.id)?.report?.({
          phase,
          monotonicMs,
          ...(method === undefined ? {} : { method }),
          ...(result === undefined ? {} : { result }),
          ...(outstandingMs === undefined ? {} : { outstandingMs }),
        });
      } else {
        if (owner.stopped) return;
        const complete = owner.pending.get(reply.id);
        owner.pending.delete(reply.id);
        complete?.complete(
          reply.kind === "failure"
            ? Effect.fail(new Error(reply.error))
            : reply.kind === "timeout"
              ? answeredTimeout(owner)
              : Effect.succeed(reply.value),
        );
      }
    });
    // The thread ends after an error it didn't catch, such as running out of memory.
    worker.on("error", (error) =>
      fail(
        new NativeExecutorStopped({
          message: asError(error).message,
          dispatch: "unknown",
          reason: "worker_exited",
          cause: error,
        }),
      ),
    );
    worker.on("exit", (code) => {
      if (!owner.stopped)
        fail(
          stoppedBy(
            "worker_exited",
            `Native execution worker exited (${code}); completion uncertain`,
          ),
        );
    });
    owner.supervisor?.on("disconnected", () => {
      if (!owner.stopped)
        fail(stoppedBy("disconnected", "Native browser disconnected; completion uncertain"));
    });
    return Effect.sync(() => clearTimeout(timer)).pipe(
      Effect.zipRight(stopNative(owner, new Error("Native browser startup cancelled"))),
      Effect.orDie,
    );
  });

const dispatchNative = (
  owner: NativeOwnership,
  worker: Worker,
  payload: NativePayload,
  timeoutSec: number,
  graceSec?: number,
  onPhase?: (phase: NativeCallPhase) => void,
) =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => {
        if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 300)
          throw new Error("timeout_sec must be an integer between 1 and 300");
        if (
          graceSec !== undefined &&
          (!Number.isInteger(graceSec) || graceSec < 1 || graceSec > 300)
        )
          throw new Error("graceSec must be an integer between 1 and 300");
        if (owner.stopped)
          throw new NativeExecutorStopped({
            message: "Native executor invalidated; execution was not replayed",
            dispatch: "not_sent",
            reason: owner.stopped,
          });
      },
      catch: asError,
    });
    return yield* Effect.async<unknown, Error>((resume) => {
      const id = randomUUID();
      const snapshot =
        onPhase === undefined ? undefined : new BigInt64Array(new SharedArrayBuffer(8));
      const report: PendingResponse["report"] =
        onPhase === undefined
          ? undefined
          : (phase) => {
              try {
                onPhase({
                  ...phase,
                  timeoutMs: timeoutSec * 1_000,
                  graceMs: (graceSec ?? 0) * 1_000,
                });
              } catch {}
            };
      // A call that ends early stops the executor; the other calls running on it say why.
      const timer = setTimeout(
        () => {
          if (snapshot !== undefined) {
            const monotonicMs = Math.round(performance.now());
            report?.({
              phase: "timed_out",
              monotonicMs,
              result: "timeout",
              ...oldestCdpCommand(snapshot, monotonicMs),
            });
          }
          owner.pending.delete(id);
          stopFromCallback(
            owner,
            stoppedBy(
              "timeout",
              "Native browser execution timed out; completion uncertain; call was not replayed",
            ),
            resume,
            stoppedBy(
              "timeout",
              "Native browser execution stopped because another call timed out; completion uncertain; call was not replayed",
            ),
          );
        },
        (timeoutSec + (graceSec ?? 0)) * 1_000,
      );
      owner.pending.set(id, {
        complete: (result) => {
          clearTimeout(timer);
          resume(result);
        },
        ...(report === undefined ? {} : { report }),
      });
      try {
        const monotonicMs = report === undefined ? undefined : Math.round(performance.now());
        // Given a grace, the worker answers at `timeoutSec` itself, as Kernel does.
        worker.postMessage({
          id,
          ...payload,
          ...(graceSec === undefined ? {} : { timeoutSec }),
          ...(snapshot === undefined ? {} : { cdpSnapshot: snapshot.buffer }),
        });
        if (monotonicMs !== undefined) report?.({ phase: "posted", monotonicMs });
      } catch (cause) {
        clearTimeout(timer);
        owner.pending.delete(id);
        stopFromCallback(owner, asError(cause), resume);
      }
      return Effect.sync(() => {
        clearTimeout(timer);
        owner.pending.delete(id);
      }).pipe(
        Effect.zipRight(
          stopNative(
            owner,
            stoppedBy(
              "cancelled",
              "Native browser execution cancelled; completion uncertain; call was not replayed",
            ),
            stoppedBy(
              "cancelled",
              "Native browser execution stopped because another call was cancelled; completion uncertain; call was not replayed",
            ),
          ),
        ),
        Effect.orDie,
      );
    });
  });

const workerUrl = new URL(
  import.meta.url.endsWith(".ts") ? "./playwright-worker.ts" : "./playwright-worker.js",
  import.meta.url,
);
/**
 * A worker thread for an executor; its options come with it, or later for a warm one. Its young
 * generation is limited to `youngGenerationMb` when set.
 */
const startWorker = (workerData: unknown, youngGenerationMb: number | undefined) =>
  new Worker(workerUrl, {
    // Generated browser code must not inherit host model or provider credentials.
    env: {},
    // Parent entrypoint flags such as --input-type do not apply to this file entrypoint.
    execArgv: [],
    workerData,
    ...(youngGenerationMb === undefined
      ? {}
      : { resourceLimits: { maxYoungGenerationSizeMb: youngGenerationMb } }),
  });

/** A warm worker waiting for its executor, and whether it ended before one took it. */
interface SpareWorker {
  readonly worker: Worker;
  /** The young generation limit it was started with, fixed for its life. */
  readonly youngGenerationMb: number | undefined;
  /** Done once its library has loaded, or failed once it ended before that. */
  readonly loaded: Deferred.Deferred<void, Error>;
  /** How many `prewarmPlaywrightSpare` calls await its load; it holds the process while any do. */
  waiters: number;
  /** Whether an executor took it, which then holds the process through it. */
  taken: boolean;
  ended: boolean;
}
/** One spare per library, for executors opened with `warmSpare`. */
const spareWorkers = new Map<PlaywrightLibrary, SpareWorker>();

/**
 * Starts the library's spare. It leaves the map when it ends, unless an executor took it or a
 * newer spare replaced it first. Its `loaded` keeps tracking the load after an executor takes it,
 * so a host awaiting the load learns of it either way.
 */
const startSpare = (library: PlaywrightLibrary, youngGenerationMb: number | undefined) => {
  const worker = startWorker(
    { warm: { library } } satisfies typeof NativeWorkerWarm.Encoded,
    youngGenerationMb,
  );
  const spare: SpareWorker = {
    worker,
    youngGenerationMb,
    loaded: Deferred.unsafeMake<void, Error>(FiberId.none),
    waiters: 0,
    taken: false,
    ended: false,
  };
  const onMessage = (message: unknown) => {
    if (!Schema.is(NativeWorkerLoaded)(message)) return;
    worker.off("message", onMessage);
    Deferred.unsafeDone(spare.loaded, Effect.void);
  };
  const end = (error: Error) => {
    spare.ended = true;
    if (spareWorkers.get(library) === spare) spareWorkers.delete(library);
    // A no-op once the library has loaded.
    Deferred.unsafeDone(spare.loaded, Effect.fail(error));
  };
  worker.on("message", onMessage);
  worker.once("error", (cause) =>
    end(new Error("Warm worker failed before its library loaded", { cause })),
  );
  worker.once("exit", (code) =>
    end(new Error(`Warm worker exited (${code}) before its library loaded`)),
  );
  worker.unref();
  spareWorkers.set(library, spare);
  return spare;
};

/**
 * The library's spare for `youngGenerationMb`: the one waiting or still loading with that limit,
 * else a new one. A spare with another limit is ended unused, since it serves no executor opened
 * with this one.
 */
const ensureSpare = (library: PlaywrightLibrary, youngGenerationMb: number | undefined) => {
  const current = spareWorkers.get(library);
  if (current !== undefined && !current.ended) {
    if (current.youngGenerationMb === youngGenerationMb) return current;
    void current.worker.terminate().catch(() => 0);
  }
  return startSpare(library, youngGenerationMb);
};

/**
 * The worker for an executor with `options`: the library's spare when one is waiting with the same
 * young generation limit, sent them as its attach message, else a new one started with them; a
 * spare with another limit is ended unused. It starts no spare: an executor opened with
 * `warmSpare` starts the next one once its worker is ready. A spare whose library fails to load
 * exits, which drops it before an executor takes it.
 */
const takeWorker = (
  options: typeof NativeWorkerOptions.Encoded,
  youngGenerationMb: number | undefined,
) => {
  const spare = spareWorkers.get(options.library);
  spareWorkers.delete(options.library);
  const fits = spare !== undefined && !spare.ended && spare.youngGenerationMb === youngGenerationMb;
  // A spare is started for one limit and keeps it, so one for another limit only holds memory.
  if (spare !== undefined && !spare.ended && !fits) void spare.worker.terminate().catch(() => 0);
  return fits ? attachSpare(spare, options) : startWorker(options, youngGenerationMb);
};

/** A spare an executor takes, out of the map already, and sent the executor's options. */
const attachSpare = (spare: SpareWorker, options: typeof NativeWorkerOptions.Encoded) => {
  spare.taken = true;
  spare.worker.ref();
  spare.worker.postMessage({ kind: "attach", options } satisfies typeof NativeWorkerAttach.Encoded);
  return spare.worker;
};

/**
 * Starts a warm spare for the next executor opened with `library` (`playwright` when absent) and
 * `workerYoungGenerationMb`, as `warmSpare` leaves one, and waits until its Playwright library has
 * loaded. With a spare for them already waiting or loading, it starts nothing and waits for that
 * one. A host that limits how many executors open at once can call it before the first open, so
 * that open skips the load, and await it after each open made with `warmSpare`, so the next
 * spare's load counts against the same limit. It fails when the spare ends before its library
 * loads; the ended spare is dropped, so the next call or open starts another. While a call waits,
 * the spare keeps the process running, so a process with nothing else to do still sees the load
 * finish. Once the last waiting call stops, resolved, failed or interrupted, the spare stays
 * loading or loaded for the next open, unreferenced, so it never keeps the process running.
 */
export const prewarmPlaywrightSpare = (
  options: Pick<PlaywrightOptions, "library" | "workerYoungGenerationMb"> = {},
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const youngGenerationMb = yield* Effect.try({
      try: () =>
        options.workerYoungGenerationMb === undefined
          ? undefined
          : youngGenerationLimit(options.workerYoungGenerationMb),
      catch: asError,
    });
    const library = yield* Schema.decodeUnknown(PlaywrightLibrary)(
      options.library ?? "playwright",
    ).pipe(Effect.mapError(() => new Error("library must be playwright or patchright")));
    const spare = yield* Effect.try({
      try: () => ensureSpare(library, youngGenerationMb),
      catch: asError,
    });
    // The first waiter references the spare and the last one to stop waiting, however it stops,
    // unreferences it, unless an executor took it meanwhile.
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        spare.waiters += 1;
        if (spare.waiters === 1 && !spare.taken) spare.worker.ref();
      }),
      () => Deferred.await(spare.loaded),
      () =>
        Effect.sync(() => {
          spare.waiters -= 1;
          if (spare.waiters === 0 && !spare.taken) spare.worker.unref();
        }),
    );
  });

/**
 * Owns one native connection and context. A failed transport invalidates it without replay. Over
 * CDP it owns only its connection and the contexts its scripts make: it drives the browser's own
 * context, and closing it leaves that context and its pages running.
 */
export const makePlaywrightExecutor = (
  options: PlaywrightOptions = {},
): Effect.Effect<PlaywrightExecutor, Error, Scope.Scope> =>
  Effect.gen(function* () {
    const startupTimeoutMs = yield* Effect.try({
      try: () => duration(options.startupTimeoutMs ?? 25_000, "startupTimeoutMs"),
      catch: asError,
    });
    const cleanupTimeoutMs = yield* Effect.try({
      try: () => duration(options.cleanupTimeoutMs ?? 5_000, "cleanupTimeoutMs"),
      catch: asError,
    });
    // Absent, the worker keeps its 1 MiB default.
    const resultLimitBytes = yield* Effect.try({
      try: () =>
        options.resultLimitBytes === undefined ? undefined : resultLimit(options.resultLimitBytes),
      catch: asError,
    });
    const callsAtOnce = yield* Effect.try({
      try: () => callsLimit(options.callsAtOnce ?? 1),
      catch: asError,
    });
    const youngGenerationMb = yield* Effect.try({
      try: () =>
        options.workerYoungGenerationMb === undefined
          ? undefined
          : youngGenerationLimit(options.workerYoungGenerationMb),
      catch: asError,
    });
    if (options.endpoint !== undefined && options.cdp !== undefined)
      return yield* Effect.fail(new Error("endpoint and cdp cannot both be set"));
    const library = yield* Schema.decodeUnknown(PlaywrightLibrary)(
      options.library ?? "playwright",
    ).pipe(Effect.mapError(() => new Error("library must be playwright or patchright")));
    const owner: NativeOwnership = {
      remote: options.endpoint !== undefined || options.cdp !== undefined,
      cleanupTimeoutMs,
      pending: new Map(),
    };
    const close = stopNative(owner, stoppedBy("closed", "Native browser executor closed"));
    yield* Effect.addFinalizer(() => close.pipe(Effect.orDie));
    // Over CDP the worker's connection is the only one: it reports its own disconnection.
    const endpoint =
      options.cdp === undefined
        ? yield* Effect.gen(function* () {
            const chromium = yield* loadChromium(library);
            if (options.endpoint === undefined)
              owner.server = yield* promise(() =>
                chromium.launchServer({
                  headless: options.headless ?? true,
                  timeout: startupTimeoutMs,
                }),
              );
            const playwrightEndpoint = options.endpoint ?? owner.server?.wsEndpoint();
            if (playwrightEndpoint === undefined)
              return yield* Effect.fail(new Error("Native Playwright endpoint missing"));
            owner.supervisor = yield* promise(() =>
              chromium.connect(playwrightEndpoint, { timeout: startupTimeoutMs }),
            );
            return playwrightEndpoint;
          })
        : options.cdp.url;
    const worker = yield* Effect.try({
      try: () =>
        takeWorker(
          {
            endpoint,
            startupTimeoutMs,
            library,
            ...(resultLimitBytes === undefined ? {} : { resultLimitBytes }),
            ...(callsAtOnce === 1 ? {} : { callsAtOnce }),
            ...(options.cdp === undefined
              ? {}
              : {
                  cdp: options.cdp.targetId === undefined ? {} : { targetId: options.cdp.targetId },
                }),
          },
          youngGenerationMb,
        ),
      catch: asError,
    });
    owner.worker = worker;
    const ready = yield* bindNativeWorker(owner, worker, startupTimeoutMs);
    // The next spare loads only once this worker is ready, so an open never runs two loads at once.
    // A failed open starts none: its cause may fail the next load too, and the next open starts its
    // own worker. A spare that fails to start never fails this executor.
    if (options.warmSpare === true)
      try {
        ensureSpare(library, youngGenerationMb);
      } catch {
        // The next executor starts its own worker instead.
      }
    // A plain call takes one place; a typing watch or credential call takes them all and runs alone.
    const gate = yield* makeCallGate(callsAtOnce);
    const call = (
      payload: NativePayload,
      timeoutSec: number,
      graceSec?: number,
      onPhase?: (phase: NativeCallPhase) => void,
    ) => dispatchNative(owner, worker, payload, timeoutSec, graceSec, onPhase).pipe(gate(payload));
    const executeResponse: NativeExecute = (code, timeoutSec = 60, graceSec, onPhase) =>
      call({ kind: "execute", code }, timeoutSec, graceSec, onPhase).pipe(
        Effect.flatMap((response) => Schema.decodeUnknown(NativeResponse)(response)),
        Effect.mapError(asError),
      );
    const watchTyping = (
      values: readonly string[],
      where: (frameUrl: string) => boolean,
    ): TypingWatch => {
      const typed = new Set<number>();
      return {
        executeResponse: (code, timeoutSec = 60) =>
          call({ kind: "execute", code, watch: values }, timeoutSec).pipe(
            Effect.flatMap((response) => Schema.decodeUnknown(WatchedResponse)(response)),
            Effect.map(({ typed: delivered, ...response }) => {
              for (const [index, urls] of delivered ?? [])
                if (urls.length > 0 && urls.every(where)) typed.add(index);
              return response;
            }),
            Effect.mapError(asError),
          ),
        typed: () => typed,
      };
    };
    const execute: HostExecute = (code, timeoutSec = 30) =>
      executeResponse(code, timeoutSec).pipe(
        Effect.flatMap((response) => {
          if (response.success) return Effect.succeed(response.result);
          const error = new Error(response.error ?? "Native Playwright script failed");
          if (response.stderr) error.stack = response.stderr;
          return Effect.fail(error);
        }),
      );
    const keyboard: CredentialKeyboard = {
      insertText: (target, text, options) =>
        call(
          {
            kind: "credential",
            target,
            text,
            ...(options?.phone === true ? { phone: true } : {}),
            ...(options?.keys === true ? { keys: true } : {}),
            ...(options?.trustedKeys === true ? { trustedKeys: true } : {}),
            ...(options?.held === true ? { held: true } : {}),
            ...(options?.across === undefined ? {} : { across: options.across }),
          },
          // Typed by trusted keys, each character takes a person's pause: a second each bounds it.
          options?.trustedKeys === true ? 15 + Array.from(text).length : 15,
        ).pipe(
          Effect.flatMap((value) => Schema.decodeUnknown(CredentialReadBack)(value)),
          Effect.mapError(asError),
        ),
    };
    return {
      sessionId: randomUUID(),
      targetId: ready.targetId,
      ...(ready.timeZone === undefined ? {} : { timeZone: ready.timeZone }),
      executeResponse,
      watchTyping,
      execute,
      keyboard,
      close,
    };
  }).pipe(Effect.uninterruptible);
