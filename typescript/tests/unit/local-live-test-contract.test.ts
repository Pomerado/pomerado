import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import * as localOperation from "../../src/execution/local-operation.js";
import { createLocalWorkspace } from "../../src/execution/local-workspace.js";
import { MintFailure } from "../../src/mint/contracts.js";
import { localLiveTests } from "../../src/standalone/mint-live-tests.js";
import type { MintState } from "../../src/standalone/mint-state.js";

const entrypoint = "src/tool.mjs";
const browser = { sessionId: "local", executeResponse: () => Effect.die("not needed") };
const source = (name: string) => `
import { Schema } from "effect";
import { defineOperation } from "pomerado/runtime";
export default defineOperation(
  { input: Schema.Struct({ ${name}: Schema.String }), output: Schema.Struct({ ok: Schema.Boolean }) },
  async () => ({ ok: true }),
);
`;

it("does not return schemas for a draft Guardian refused", async () => {
  using run = vi.spyOn(localOperation, "runLocalOperation");
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        yield* workspace.write(entrypoint, source("name"));
        const state = {
          workspace,
          context: { review: () => Effect.fail(new MintFailure({ code: "ReviewDenied" })) },
          session: { browser },
        } as unknown as MintState;
        return yield* Effect.either(localLiveTests(state).schemas(entrypoint));
      }),
    ),
  );
  expect(result).toMatchObject({ _tag: "Left", left: { code: "ReviewDenied" } });
  expect(run).not.toHaveBeenCalled();
});

it("reads schemas from the source snapshot Guardian allowed", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        yield* workspace.write(entrypoint, source("reviewedName"));
        const state = {
          workspace,
          context: { review: () => workspace.write(entrypoint, source("editedName")) },
          session: { browser },
        } as unknown as MintState;
        const schemas = yield* localLiveTests(state).schemas(entrypoint);
        return { schemas, contents: yield* workspace.snapshot };
      }),
    ),
  );
  expect(result.contents).toContainEqual([entrypoint, source("editedName")]);
  expect(result.schemas.input).toMatchObject({ required: ["reviewedName"] });
});

it("uses the installed runtime with an authored package manifest", async () => {
  const schemas = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        yield* workspace.write("src/package.json", '{"name":"pomerado","private":true,"type":"module"}');
        yield* workspace.write(entrypoint, source("name"));
        const state = {
          workspace,
          context: { review: () => Effect.void },
          session: { browser },
        } as unknown as MintState;
        return yield* localLiveTests(state).schemas(entrypoint);
      }),
    ),
  );
  expect(schemas.input).toMatchObject({ required: ["name"] });
});

it("runs cases using the start controller for the rebound site", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        yield* workspace.write(entrypoint, source("name"));
        const state = {
          workspace,
          context: {
            siteOrigin: "https://old.example",
            review: () => Effect.succeed({ reviewId: "allowed" }),
            recorded: () => Effect.void,
          },
          session: { browser, options: {} },
          sessionSignIn: { hook: () => undefined },
          start: {
            before: (): Effect.Effect<void, MintFailure> =>
              Effect.fail(new MintFailure({ code: "Unavailable" })),
          },
        };
        const host = localLiveTests(state as unknown as MintState);
        state.context.siteOrigin = "https://new.example";
        state.start = { before: () => Effect.void };
        return yield* host.run({
          entrypoint,
          sourceDigest: "draft",
          cases: [{ id: "sample", input: { name: "sample" } }],
          workers: 1,
          deadlineAt: Infinity,
        });
      }),
    ),
  );
  expect(result).toMatchObject({
    status: "ran",
    cases: [{ outcome: { status: "completed", output: { ok: true } } }],
  });
});
