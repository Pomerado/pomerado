// Failure modes covered: a deployment.json an earlier version wrote, whose sign-in origin has a
// trailing slash or a path, fails every served call with only a generic error; one whose origin is
// http, carries a user name or names a host no request may declare is served; the refusal names
// the value rather than the field; the strict schema still takes a non-canonical origin.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Either, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  Deployment,
  migrateDeployment,
  readIntegration,
  writeArtifact,
} from "../../src/standalone/artifact-files.js";
import { makeIntegrationMcp } from "../../src/standalone/mcp-server.js";

const deployment = (authenticationOrigins?: readonly unknown[]) => ({
  name: "read_account",
  description: "Read the account",
  request: {
    url: "https://www.example.com/",
    intent: "Read the account",
    effect: "read",
    ...(authenticationOrigins === undefined ? {} : { authenticationOrigins }),
  },
});
const migrated = (origins?: readonly unknown[]) =>
  Effect.runSync(Effect.either(migrateDeployment(deployment(origins))));
const originsOf = (result: Either.Either<unknown, Error>) =>
  Either.isRight(result)
    ? (result.right as { request: { authenticationOrigins?: unknown } }).request.authenticationOrigins
    : result.left.message;
const field = "deployment.json request.authenticationOrigins";

describe("migrateDeployment", () => {
  it("reads an earlier version's https URL as its origin, each origin once", () => {
    expect(
      originsOf(
        migrated([
          "https://login.identity.example/",
          "https://login.identity.example/sso/login?x=1",
          "https://LOGIN.identity.example",
          "https://login.identity.example:443",
          "https://other.identity.example:8443/",
        ]),
      ),
    ).toEqual(["https://login.identity.example", "https://other.identity.example:8443"]);
  });

  it("leaves a deployment without origins, or with canonical ones, as it is", () => {
    expect(originsOf(migrated())).toBeUndefined();
    expect(originsOf(migrated(["https://login.identity.example"]))).toEqual(["https://login.identity.example"]);
    expect(Effect.runSync(migrateDeployment("not an object"))).toBe("not an object");
  });

  for (const [index, value] of [
    [0, "http://login.identity.example"],
    [0, "https://user:secret-value@login.identity.example/"],
    [0, "https://*.identity.example/"],
    [0, "login.identity.example"],
    [0, 42],
    [1, "http://login.identity.example"],
  ] as const)
    it(`refuses ${JSON.stringify(value)} at index ${index}, naming the field, never the value`, () => {
      const origins = index === 0 ? [value] : ["https://login.identity.example", value];
      const result = migrated(origins);
      expect(Either.isLeft(result)).toBe(true);
      const message = String(originsOf(result));
      expect(message).toContain(`${field}[${index}]`);
      expect(message).not.toContain("secret-value");
      expect(message).not.toContain(String(value));
    });

  it("the strict schema itself takes only canonical https origins", () => {
    const decode = (origins: readonly string[]) =>
      Either.isRight(Schema.decodeUnknownEither(Deployment)(deployment(origins)));
    expect(decode(["https://login.identity.example"])).toBe(true);
    for (const origin of ["https://login.identity.example/", "http://login.identity.example", "https://*.identity.example"])
      expect(decode([origin]), origin).toBe(false);
  });
});

describe("reading an integration", () => {
  let directory: string | undefined;
  afterEach(() => {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });
  const artifact = {
    files: [{ path: "src/tool.mjs", content: "export default {}\n" }],
    entrypoint: "src/tool.mjs",
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
  };
  const folderWith = async (origins: readonly unknown[]) => {
    directory = mkdtempSync(join(tmpdir(), "deployment-origins-"));
    await Effect.runPromise(Effect.scoped(writeArtifact(directory, artifact as never)));
    writeFileSync(join(directory, "deployment.json"), JSON.stringify(deployment(origins)));
    return directory;
  };

  it("serves an earlier version's deployment.json with its origins read as origins", async () => {
    const folder = await folderWith(["https://login.identity.example/"]);
    const read = await Effect.runPromise(Effect.scoped(readIntegration(folder)));
    expect(read.deployment.request.authenticationOrigins).toEqual(["https://login.identity.example"]);
  });

  it("refuses one whose origin is http, with a message naming the field", async () => {
    const folder = await folderWith(["http://login.identity.example"]);
    const read = await Effect.runPromise(Effect.scoped(Effect.either(readIntegration(folder))));
    expect(Either.isLeft(read)).toBe(true);
    if (Either.isLeft(read)) expect(read.left.message).toContain(`${field}[0]`);
  });

  it("a library caller's makeIntegrationMcp migrates the same way, and refuses naming the field", async () => {
    const refused = await Effect.runPromise(
      Effect.either(
        Effect.scoped(
          makeIntegrationMcp({
            artifact: artifact as never,
            deployment: deployment(["https://user@login.identity.example"]) as never,
          }),
        ),
      ),
    );
    expect(Either.isLeft(refused)).toBe(true);
    if (Either.isLeft(refused)) expect(refused.left.message).toContain(`${field}[0]`);
  });
});
