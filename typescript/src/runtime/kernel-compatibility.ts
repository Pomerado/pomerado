import { Effect, Either, Schema } from "effect";
import type { NativeExecute } from "../execution/playwright-execute.js";
import type { KernelExecuteClient } from "./kernel-execute-client.js";

const ExecuteRequest = Schema.Struct({
  code: Schema.String,
  timeout_sec: Schema.optional(Schema.Number.pipe(Schema.between(1, 300))),
});

const RequestOptions = Schema.Struct({
  maxRetries: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.nonNegative())),
  timeout: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.positive())),
});

/**
 * The native executor's generated-code view. Session checks and request deadlines happen
 * before dispatch; SDK retry options never replay a native website action. A request deadline
 * past the script's own limit gives the executor that spare time, whole seconds up to 300, as its
 * grace, so a script still running at its limit is answered as timed out, as Kernel answers it.
 */
export const makeKernelCompatibility = (
  sessionId: string,
  executeResponse: NativeExecute,
): KernelExecuteClient => ({
  browsers: {
    playwright: {
      execute: (requestedSessionId, body, options) =>
        Effect.runPromise(
          Effect.either(
            Effect.gen(function* () {
              if (options?.signal?.aborted) {
                const reason: unknown = options.signal.reason;
                return yield* Effect.fail(
                  reason instanceof Error
                    ? reason
                    : new Error("Browser execution aborted before dispatch", { cause: reason }),
                );
              }
              if (requestedSessionId !== sessionId)
                return yield* Effect.fail(new Error("Browser execution session does not match"));
              const request = yield* Schema.decodeUnknown(ExecuteRequest)(body).pipe(
                Effect.mapError(
                  (cause) => new Error("Invalid browser execution request", { cause }),
                ),
              );
              const requestOptions = yield* Schema.decodeUnknown(RequestOptions)(
                options ?? {},
              ).pipe(
                Effect.mapError(
                  (cause) => new Error("Invalid browser execution options", { cause }),
                ),
              );
              const timeoutSec = request.timeout_sec ?? 60;
              const graceSec =
                requestOptions.timeout === undefined
                  ? 0
                  : Math.min(300, Math.floor(requestOptions.timeout / 1_000 - timeoutSec));
              const execution = executeResponse(
                request.code,
                timeoutSec,
                graceSec >= 1 ? graceSec : undefined,
              );
              return yield* requestOptions.timeout === undefined
                ? execution
                : execution.pipe(
                    Effect.timeoutFail({
                      duration: requestOptions.timeout,
                      onTimeout: () => new Error("Browser execution transport timed out"),
                    }),
                  );
            }),
          ),
          options?.signal === undefined || options.signal === null
            ? {}
            : { signal: options.signal },
        ).then((answer) => {
          if (Either.isLeft(answer)) throw answer.left;
          return answer.right;
        }),
    },
  },
});
