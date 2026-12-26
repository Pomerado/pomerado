// Failure mode covered: a site answered files.fetch with 403, and the script's failure said so
// only in its message, so a host could not tell the site refused the file from the tool's own
// failure.
import { Effect, Exit, Schema } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { ExecutionContext, makeEffectJournal } from "../../src/runtime/context.js";
import { Deadline } from "../../src/runtime/deadline.js";
import { makeRunFiles } from "../../src/runtime/file-transfer.js";
import type { KernelExecuteClient } from "../../src/runtime/kernel-operation.js";
import { executeKernelOperation } from "../../src/runtime/kernel-operation-run.js";
import { defineOperation } from "../../src/runtime/operation.js";

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Runs a script whose files.fetch the site answers with `status`, returning what it threw. */
const fetchAnswered = async (status: number) => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response("Forbidden", {
        status,
        headers: { "content-type": "text/plain", "content-length": "9" },
      }),
  );
  // The page runs the runtime's own page code, with the site's answer above.
  const kernel: KernelExecuteClient = {
    browsers: {
      playwright: {
        execute: async (_session, request) => ({
          success: true,
          result: await new AsyncFunction("page", request.code)({
            evaluate: (code: (argument: unknown) => unknown, argument: unknown) => code(argument),
          }),
        }),
      },
    },
  };
  const files = await Effect.runPromise(
    makeRunFiles({
      hook: {
        open: () => Effect.fail(new Error("no caller files")),
        writeToBrowser: () => Effect.fail(new Error("no placement")),
        armDownloads: () => Effect.succeed("slot-1"),
        takeDownload: () => Effect.succeed(undefined),
        keep: () => Effect.fail(new Error("no file to keep")),
      },
      execute: () => Effect.succeed({ success: true, result: null }),
      siteOrigin: "https://example.test",
      resolve: () => undefined,
    }),
  );
  const operation = defineOperation(
    { input: Schema.Struct({}), output: Schema.Unknown },
    async ({ files: run }) =>
      run.fetch("https://example.test/files/report.pdf").then(
        () => ({}),
        (error: Error & { readonly http?: unknown }) => ({
          message: error.message,
          http: error.http,
        }),
      ),
  );
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      executeKernelOperation(operation, {}, { kernel, sessionId: "session-1", files }).pipe(
        Effect.provideService(ExecutionContext, {
          deadline: Deadline.after(60_000),
          journal: await Effect.runPromise(makeEffectJournal),
          events: { emit: () => Effect.void },
          capture: { start: Effect.void, finish: Effect.void },
        }),
      ),
    ),
  );
  if (!Exit.isSuccess(exit)) throw new Error(`The run failed: ${String(exit.cause)}`);
  return exit.value;
};

it("gives a files.fetch the site refused with 401 or 403 the site's answer, and any other status only its message", async () => {
  for (const status of [401, 403])
    expect(await fetchAnswered(status)).toEqual({
      message: `files.fetch got HTTP ${status} from the address, not a file`,
      http: {
        class: "destination_status",
        request: { method: "GET", url: "https://example.test/files/report.pdf" },
        status,
        contentType: "text/plain",
        transport: "page-fetch",
        bytes: 9,
      },
    });
  expect(await fetchAnswered(404)).toEqual({
    message: "files.fetch got HTTP 404 from the address, not a file",
    http: undefined,
  });
});
