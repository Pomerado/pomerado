import { Effect } from "effect";
import { expect, it } from "vitest";
import { stageSources } from "../../src/execution/local-operation-stage.js";
import { createLocalWorkspace } from "../../src/execution/local-workspace.js";

it.each(["node_modules/pomerado", "NODE_MODULES/POMERADO"])("reserves %s in authored subdirectories", async (segment) => {
  const entrypoint = "src/tool.mjs";
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        return yield* Effect.either(stageSources({
          workspace,
          entrypoint,
          sources: [[entrypoint, "export default {};"], [`src/${segment}/note.txt`, "note"]],
          input: {},
          browser: { sessionId: "local", executeResponse: () => Effect.die("not needed") },
        }));
      }),
    ),
  );
  expect(result).toMatchObject({ _tag: "Left", left: { message: expect.stringContaining("trusted SDK") } });
});
