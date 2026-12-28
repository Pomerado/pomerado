import { Effect } from "effect";
import { expect, it } from "vitest";
import { stageSources } from "../../src/execution/local-operation-stage.js";
import { createLocalWorkspace } from "../../src/execution/local-workspace.js";

it.each([
  ["src/node_modules/pomerado/note.txt", "note"],
  ["src/NODE_MODULES/POMERADO/note.txt", "note"],
  ["src/package.json", '{"name":"pomerado","private":true}'],
])("reserves the installed runtime identity in %s", async (path, contents) => {
  const entrypoint = "src/tool.mjs";
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        return yield* Effect.either(stageSources({
          workspace,
          entrypoint,
          sources: [[entrypoint, "export default {};"], [path, contents]],
          input: {},
          browser: { sessionId: "local", executeResponse: () => Effect.die("not needed") },
        }));
      }),
    ),
  );
  expect(result).toMatchObject({ _tag: "Left", left: { message: expect.stringContaining("trusted SDK") } });
});
