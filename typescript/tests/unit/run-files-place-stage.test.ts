import { Effect } from "effect";
import { expect, it } from "vitest";
import { makeRunFiles, type FileHostHook } from "../../src/runtime/file-transfer.js";

/*
 * A placement the host fails as its own fault (`unavailable`) names the stage that failed, so a
 * host can tell where placing stopped and whether the page call that sets the input may have run.
 */

const unused = () => Effect.fail(new Error("Unused in this test"));
const failed = () => Effect.fail(new Error("Host fault"));
/** A JPEG's first bytes, as the host checks a photo's type. */
const photo = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

const hook = (fails: "open" | "read" | "copy" | undefined): FileHostHook => ({
  open: () =>
    fails === "open"
      ? failed()
      : Effect.succeed({
          name: "photo.jpg",
          media_type: "image/jpeg",
          size: photo.byteLength,
          read: fails === "read" ? failed() : Effect.succeed(photo),
        }),
  writeToBrowser: () => (fails === "copy" ? failed() : Effect.succeed("/tmp/photo.jpg")),
  armDownloads: unused,
  takeDownload: unused,
  keep: unused,
});

const place = (fails: "open" | "read" | "copy" | "set" | "check") =>
  Effect.runPromise(
    makeRunFiles({
      hook: hook(fails === "set" || fails === "check" ? undefined : fails),
      execute: () =>
        fails === "set"
          ? Effect.fail(new Error("Page call failed"))
          : Effect.succeed({ success: true, result: { chosen: [], seen: [] } }),
      siteOrigin: "https://files.example.test",
      resolve: (reference) => reference,
    }).pipe(
      Effect.flatMap((files) =>
        files.place({ reference: "file_1", field: { label: "Photo" }, timeoutSec: 5 }),
      ),
      Effect.flip,
    ),
  );

it.each([
  { fails: "open", dispatched: undefined },
  { fails: "read", dispatched: undefined },
  { fails: "copy", dispatched: undefined },
  { fails: "set", dispatched: true },
  { fails: "check", dispatched: true },
] as const)("names $fails as the stage a placement failed at", async ({ fails, dispatched }) => {
  const refused = await place(fails);
  expect({ reason: refused.reason, stage: refused.stage, dispatched: refused.dispatched }).toEqual({
    reason: "unavailable",
    stage: fails,
    dispatched,
  });
});
