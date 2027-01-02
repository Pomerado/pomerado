import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { localRelativePath } from "../../src/execution/local-path.js";
import { prepareIntegration } from "../../src/standalone/mcp-package.js";

const folders: string[] = [];
const newFolder = async () => {
  const folder = await mkdtemp(join(tmpdir(), "pomerado-win-compat-"));
  folders.push(folder);
  return folder;
};
afterAll(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));

describe("Windows compatibility", () => {
  it("rejects parent-directory traversal in localRelativePath", () => {
    expect(() => localRelativePath("../secret.txt")).toThrow();
    expect(() => localRelativePath("src/../../secret.txt")).toThrow();
    expect(() => localRelativePath("..\\secret.txt")).toThrow();
    expect(() => localRelativePath("C:\\Windows\\System32\\cmd.exe")).toThrow();
    expect(() => localRelativePath("\\\\server\\share\\file.txt")).toThrow();
  });

  (process.platform === "win32" ? it : it.skip)(
    "normalizes Windows backslash relative paths in localRelativePath",
    () => {
      expect(localRelativePath("src\\tool.mjs")).toBe("src/tool.mjs");
      expect(localRelativePath("\\workspace\\src\\tool.mjs")).toBe("src/tool.mjs");
    },
  );

  (process.platform === "win32" ? it : it.skip)(
    "quotes Windows executable paths with spaces in generated MCP README",
    async () => {
      const root = await newFolder();
      const { directory } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const finish = yield* prepareIntegration({
              root,
              name: "win_quote_test",
              request: {
                url: "https://example.com",
                intent: "Check quoting",
                effect: "read",
              },
            });
            return yield* finish({
              entrypoint: "src/tool.mjs",
              inputSchema: { type: "object", properties: {} },
              outputSchema: { type: "object", properties: {} },
              files: [{ path: "src/tool.mjs", content: "export default {};\n" }],
            });
          }),
        ),
      );
      const readme = await readFile(join(directory, "README.md"), "utf8");
      if (/\s/.test(process.execPath)) {
        expect(readme).toContain(`"${process.execPath}"`);
      }
      expect(readme).not.toContain(`'${process.execPath}'`);
    },
  );
});
