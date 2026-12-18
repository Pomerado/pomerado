import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { MintIncident } from "../../src/mint/incident-contracts.js";

describe("mint incident contracts", () => {
  // A host keeps queued incidents across a restore, so each reason it records must decode.
  it.each(["browser_startup_retried", "browser_scope_closed"])(
    "decodes a host browser incident: %s",
    (reason) => {
      const incident = {
        source: "host",
        kind: "browser",
        reason,
        hostBug: reason === "browser_scope_closed",
        severity: "info",
        subCause: "start_scope_closed",
      };
      expect(Schema.decodeUnknownSync(MintIncident)(incident)).toEqual(incident);
    },
  );
});
