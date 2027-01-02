import { createHash } from "node:crypto";
import { Effect, Either } from "effect";
import { describe, expect, it } from "vitest";
import {
  guardianExecutionPolicy,
  nativeExecutionEnvironment,
} from "../../src/guardian/execution-policy.js";
import {
  type LiveTestOutcome,
  type LiveTestRecord,
  batchReviewInput,
  caseDigest,
  countedTestInput,
  cursorPairOf,
  decodeCasesFile,
  failingCasesRefusal,
  failingLiveTestCases,
  judgeCase,
  liveTestsEvidence,
  liveTestsEvidenceProblem,
  pendingFailureCases,
  primaryListOf,
  runLiveTestCase,
  signedInTestInputRefusal,
  testInputKey,
  uncountedTestInputs,
  writtenInput,
} from "../../src/mint/live-tests.js";

// What the runner reads from a tool's schemas, and the verdicts, are pure and full of edge cases:
// schema shapes the host must read right, so a correct tool is judged by its real results list.

const object = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> => ({ type: "object", properties, required });

describe("cursorPairOf", () => {
  it("reads a string cursor beside a boolean has_next_page, never the boolean", () => {
    const output = object({
      results: { type: "array" },
      has_next_page: { type: "boolean" },
      next_cursor: { anyOf: [{ type: "string" }, { type: "null" }] },
    });
    const input = object({ query: { type: "string" }, cursor: { type: ["string", "null"] } }, [
      "query",
    ]);
    expect(cursorPairOf(input, output)).toEqual({ inputField: "cursor", outputField: "next_cursor" });
  });

  it("reads only the runtime's string cursor and next_cursor, never a continuation of the tool's own", () => {
    const results = { results: { type: "array" } };
    for (const [input, output] of [
      [{ page_token: { type: "string" } }, { next_page_token: { type: "string" } }],
      [{ continuation: { type: "string" } }, { continuation_token: { type: "string" } }],
      [{ cursor: { type: "string" } }, { cursor: { type: "string" } }],
      [{ next_cursor: { type: "string" } }, { next_cursor: { type: "string" } }],
      [{ cursor: { type: "integer" } }, { next_cursor: { type: "integer" } }],
      [{ cursor: { type: "string" } }, { next_cursor: { type: "number" } }],
    ] as const)
      expect(cursorPairOf(object(input), object({ ...results, ...output }))).toBeUndefined();
  });

  it("finds no cursor when only a boolean says there is a next page", () => {
    const output = object({ results: { type: "array" }, has_next_page: { type: "boolean" } });
    const input = object({ query: { type: "string" }, page_token: { type: "boolean" } });
    expect(cursorPairOf(input, output)).toBeUndefined();
  });
});

describe("primaryListOf", () => {
  it("reads a details record with image and variant lists as a details read", () => {
    const input = object({ url: { type: "string" }, size: { type: "string" } }, ["url"]);
    const output = object({
      title: { type: "string" },
      price: { type: "number" },
      images: { type: "array", items: { type: "string" } },
      variants: { type: "array", items: object({ name: { type: "string" } }) },
    });
    expect(primaryListOf(input, output)).toBeUndefined();
  });

  it("finds the results list of a search beside other arrays", () => {
    const input = object(
      { query: { type: "string" }, limit: { type: "integer" }, store_id: { type: "string" } },
      ["query"],
    );
    const output = object({
      facets: { type: "array", items: object({ name: { type: "string" } }) },
      results: { type: "array", items: object({ title: { type: "string" } }) },
    });
    expect(primaryListOf(input, output)).toEqual({ field: "results" });
  });

  // `missing` lists what a read could not return, so it is never the results list.
  it("finds the results list beside a list of what the read could not return", () => {
    const input = object({ query: { type: "string" } }, ["query"]);
    const output = object({
      papers: { type: "array", items: object({ title: { type: "string" } }) },
      missing: { type: "array", items: object({ key: { type: "string" } }) },
    });
    expect(primaryListOf(input, output)).toEqual({ field: "papers" });
  });
});

describe("judgeCase", () => {
  const completed = (output: unknown) => ({
    id: "case",
    outcome: { status: "completed" as const, output },
    durationMs: 1,
  });

  it("judges a list read by its results list", () => {
    const results = { field: "results" };
    const judge = (expectation: "result" | "empty", output: unknown) =>
      judgeCase({ expect: expectation }, completed(output), results);
    expect(judge("result", { results: [{}], facets: [] }).verdict).toBe("pass");
    expect(judge("result", { results: [], facets: [{}] }).verdict).toBe("fail");
    expect(judge("empty", { results: [], facets: [{}] }).verdict).toBe("pass");
    expect(judge("empty", { results: [{}] })).toMatchObject({ verdict: "fail", got: "results (1)" });
  });

  // A cursor the tool ignores reloads page one: page two then repeats its rows.
  it("fails a page two that only repeats page one's rows, and passes one that moves on", () => {
    const results = { field: "results" };
    const paged = (first: unknown, second: unknown) => ({
      ...completed(first),
      followUp: { status: "completed" as const, output: second },
    });
    const page = (...names: string[]) => ({ results: names.map((name) => ({ name, price: 1 })) });
    const reordered = { results: [{ price: 1, name: "b" }, { price: 1, name: "a" }] };
    expect(judgeCase({ expect: "result" }, paged(page("a", "b"), reordered), results)).toMatchObject({
      verdict: "fail",
      got: "results (2)",
    });
    // A subset of page one's rows is a repeat too.
    expect(judgeCase({ expect: "result" }, paged(page("a", "b"), page("b")), results).verdict).toBe("fail");
    // A page two that holds one new row moves on, though the list shifted by a row.
    expect(judgeCase({ expect: "result" }, paged(page("a", "b"), page("b", "c")), results).verdict).toBe(
      "pass",
    );
    // An empty page two is judged as before, and a details read has no list to compare.
    expect(judgeCase({ expect: "result" }, paged(page("a"), page()), results).verdict).toBe("fail");
    expect(
      judgeCase({ expect: "result" }, paged({ title: "a" }, { title: "a" }), undefined).verdict,
    ).toBe("pass");
  });

  // A paged read whose output holds a one-row totals list before its bookings: the host guesses
  // the first list, which repeats on every page, so the failure names it and asks for resultsList.
  it("names the list it guessed when page two repeats it", () => {
    const rows = (name: string) => ({ type: "array", items: object({ [name]: { type: "string" } }) });
    const input = object({ date: { type: "string" }, cursor: { type: "string" } }, ["date"]);
    const output = object({ totals: rows("count"), bookings: rows("time"), next_cursor: { type: "string" } });
    const page = (time: string) => ({ totals: [{ count: "11" }], bookings: [{ time }], next_cursor: "2" });
    const run = { ...completed(page("9:00")), followUp: { status: "completed" as const, output: page("9:30") } };
    const { detail } = judgeCase({ expect: "result" }, run, primaryListOf(input, output));
    expect(detail).toContain("totals");
    expect(detail).toContain("resultsList");
  });

  it("judges a details record by its values, never by its empty lists", () => {
    const record = { title: "Lamp", price: 10, images: [], variants: [] };
    expect(judgeCase({ expect: "result" }, completed(record), undefined).verdict).toBe("pass");
    expect(judgeCase({ expect: "result" }, completed({ title: null, images: [] }), undefined).verdict).toBe(
      "fail",
    );
    expect(judgeCase({ expect: "invalid_input" }, completed(record), undefined).verdict).toBe("fail");
  });

  // A reservation lookup whose place takes no online bookings answers with a filled record and no
  // times list, which its output schema allows.
  it("judges a filled record whose nullable list is null as a result", () => {
    const input = object({ place: { type: "string" }, date: { type: "string" } }, ["place", "date"]);
    const times = { type: "array", items: object({ time: { type: "string" } }) };
    const output = (list: unknown) =>
      object({ status: { type: "string" }, address: { type: ["string", "null"] }, available_times: list });
    const nullable = primaryListOf(input, output({ ...times, type: ["array", "null"] }));
    const record = { status: "not on the reservation network", address: "1 Main St", available_times: null };
    expect(judgeCase({ expect: "result" }, completed(record), nullable)).toMatchObject({
      verdict: "pass",
      got: "a result (no available_times)",
    });
    expect(judgeCase({ expect: "result" }, completed(record), primaryListOf(input, output(times))).verdict).toBe("fail");
    expect(judgeCase({ expect: "result" }, completed({ status: "", available_times: null }), nullable).detail).toBe(
      "The tool returned a record whose available_times is null. If the site lists no available_times for this input, expect empty for this case, or choose an input the site lists available_times for.",
    );
  });

  // A one-record read whose only list is a side list, empty for this record, is judged by that list
  // unless the cases file says it returns one record.
  it("judges a one-record read by its values when the cases file sets resultsList null", () => {
    const input = object({ address: { type: "string" } }, ["address"]);
    const output = object({
      found: { type: "boolean" },
      price: { type: "string" },
      details: object({ beds: { type: "integer" } }),
      related: { type: "array", items: object({ address: { type: "string" } }) },
    });
    const record = { found: true, price: "1", details: { beds: 3 }, related: [] };
    const judge = (text: string) => {
      const file = Either.getOrThrow(decodeCasesFile(text));
      return judgeCase({ expect: "result" }, completed(record), primaryListOf(input, output, file.resultsList));
    };
    expect(judge('{"cases":[]}')).toMatchObject({ verdict: "fail", got: "empty" });
    expect(judge('{"cases":[],"resultsList":null}')).toMatchObject({ verdict: "pass", got: "a result" });
    expect(
      liveTestsEvidence({ file: { cases: [], resultsList: null }, versions: [] }).record,
    ).toMatchObject({ resultsList: null });
    // A result judged by another resultsList is stale.
    const testCase = { id: "a", purpose: "One record.", input: { address: "a" }, expect: "result" as const };
    const ran = { id: "a", caseDigest: caseDigest(testCase), sourceDigest: "s", verdict: "pass" as const, got: "a result", durationMs: 1, resultsList: null };
    const versions = [{ version: "playwright" as const, sourceDigest: "s", records: new Map([["a", ran]]) }];
    expect(liveTestsEvidence({ file: { cases: [testCase], resultsList: "related" }, versions }).record.versions[0]?.counts).toMatchObject({ stale: 1 });
  });

  it("passes a refusal only where one was expected, and a loud failure but not a timeout", () => {
    const refused = {
      id: "case",
      outcome: { status: "invalid_input" as const, field: "size", available: ["s", "m"] },
      durationMs: 1,
    };
    expect(judgeCase({ expect: "invalid_input" }, refused, undefined)).toMatchObject({
      verdict: "pass",
      refusal: { field: "size", available: ["s", "m"] },
    });
    expect(judgeCase({ expect: "result" }, refused, undefined).verdict).toBe("fail");
    const failed = (errorClass: string) => ({
      id: "case",
      outcome: { status: "failed" as const, errorClass, frame: "src/tool.mjs:40" },
      durationMs: 1,
    });
    expect(judgeCase({ expect: "error" }, failed("InputNotApplied"), undefined).verdict).toBe("pass");
    // An older runtime's name for the same refusal.
    expect(judgeCase({ expect: "error" }, failed("LocationNotApplied"), undefined).verdict).toBe("pass");
    expect(judgeCase({ expect: "error" }, failed("TimeoutError"), undefined).verdict).toBe("fail");
    // Only a declared refusal is the loud failure a case expects; a code bug never passes.
    expect(judgeCase({ expect: "error" }, failed("OperationFailure"), undefined).verdict).toBe("fail");
    expect(judgeCase({ expect: "error" }, failed("TypeError"), undefined).verdict).toBe("fail");
    expect(judgeCase({ expect: "result" }, failed("TimeoutError"), undefined)).toMatchObject({
      verdict: "fail",
      frame: "src/tool.mjs:40",
    });
  });

  it("fails a refusal whose choices the input schema takes none of, or that lists one twice", () => {
    const inputSchema = {
      type: "object",
      required: ["bedrooms", "city"],
      properties: {
        bedrooms: { type: "integer" },
        city: { type: "string" },
        size: { type: "string", enum: ["1", "2"] },
        ids: { type: "array", items: { type: "integer" } },
      },
      additionalProperties: false,
    };
    const verdict = (field: string, available: readonly (string | number)[]) =>
      judgeCase(
        { expect: "invalid_input" },
        { id: "case", outcome: { status: "invalid_input", field, available }, durationMs: 1 },
        undefined,
        false,
        inputSchema,
      ).verdict;
    expect(verdict("bedrooms", ["1 Bed", "2 Beds"])).toBe("fail");
    expect(verdict("bedrooms", [1, 2, 2])).toBe("fail");
    // A number is judged as itself or as one item of a list, never read as text.
    expect(verdict("size", [1, 2])).toBe("fail");
    expect(verdict("ids", [1, 2])).toBe("pass");
    // Text stands for the value it reads as, and only case and spacing fold for a repeat.
    expect(verdict("bedrooms", ["1", "2"])).toBe("pass");
    expect(verdict("city", ["Men's", "Mens"])).toBe("pass");
    // A list of 20 or more, and a field the schema doesn't declare, are left to the host.
    expect(verdict("bedrooms", Array.from({ length: 20 }, (_, index) => `${index + 1} Beds`))).toBe("pass");
    expect(verdict("rooms", ["1 Bed"])).toBe("pass");
  });

  // Callers build sample requests from the fields' examples, so a tool that refuses one fails them.
  it("fails a refusal of the input schema's own sample of examples", () => {
    const inputSchema = {
      $ref: "#/$defs/Input",
      $defs: {
        Input: {
          type: "object",
          properties: {
            city: { type: "string", examples: ["Springfield"] },
            cabin: { $ref: "#/$defs/Cabin" },
            dates: { anyOf: [{ type: "array", items: { type: "string" }, examples: [["2030-01-02"]] }, { type: "null" }] },
            tags: { type: "array", items: { type: "string", examples: ["quiet"] } },
            note: { type: "string" },
          },
        },
        Cabin: { type: "string", enum: ["economy", "first"], examples: ["economy"] },
      },
    };
    const judged = (
      input: Record<string, unknown>,
      field: string | undefined,
      expectation: "invalid_input" | "error" = "invalid_input",
      kind?: string,
    ) =>
      judgeCase(
        { expect: expectation, input },
        {
          id: "case",
          outcome: {
            status: "invalid_input",
            ...(field === undefined ? {} : { field }),
            available: [],
            ...(kind === undefined ? {} : { kind }),
          },
          durationMs: 1,
        },
        undefined,
        false,
        inputSchema,
      );
    expect(judged({ city: "Springfield" }, "city").verdict).toBe("fail");
    expect(judged({ city: "Springfield" }, "city", "error").verdict).toBe("fail");
    expect(judged({ city: "Springfield" }, "city", "invalid_input", "closed").verdict).toBe("fail");
    // Read through local references, a nullable branch and an array's items, compared as values.
    expect(judged({ city: "Springfield", cabin: "economy" }, "cabin").verdict).toBe("fail");
    expect(judged({ dates: ["2030-01-02"] }, "dates").verdict).toBe("fail");
    expect(judged({ tags: ["quiet"] }, "tags").verdict).toBe("fail");
    // Another value anywhere, which may be what the tool refused, or a refusal that names no field.
    expect(judged({ city: "Ogdenville" }, "city").verdict).toBe("pass");
    expect(judged({ city: "Springfield", cabin: "first" }, "city").verdict).toBe("pass");
    expect(judged({ city: "Springfield", note: "late" }, "city").verdict).toBe("pass");
    expect(judged({ city: "Springfield" }, undefined).verdict).toBe("pass");
    // The value the case ran is judged, not a masked view of it.
    const masked = { expect: "invalid_input" as const, input: { city: "••••" }, [writtenInput]: { city: "Springfield" } };
    expect(
      judgeCase(
        masked,
        { id: "case", outcome: { status: "invalid_input", field: "city", available: [] }, durationMs: 1 },
        undefined,
        false,
        inputSchema,
      ).verdict,
    ).toBe("fail");
  });

  // An empty list can be honest, so it still passes, with a detail the publication review checks.
  it("marks a passing refusal that lists no choices for the field it names", () => {
    const detail = (outcome: Omit<Extract<LiveTestOutcome, { status: "invalid_input" }>, "status">) => {
      const judged = judgeCase(
        { expect: "invalid_input" },
        { id: "case", outcome: { status: "invalid_input", ...outcome }, durationMs: 1 },
        undefined,
      );
      expect(judged.verdict).toBe("pass");
      return judged.detail;
    };
    expect(detail({ field: "city", available: [] })).toBeDefined();
    expect(detail({ field: "city", message: "Caller input error: no such city." })).toBeDefined();
    // Choices listed, no field to list them for, or a refusal of another kind, as a cursor's.
    expect(detail({ field: "city", available: ["Springfield"] })).toBeUndefined();
    expect(detail({ available: [] })).toBeUndefined();
    expect(detail({ field: "cursor", available: [], kind: "expired" })).toBeUndefined();
  });

  // A caller who picks a refusal's choice sends it back: a tool that refuses it then, or throws,
  // breaks that caller's run.
  it("runs a refusal's closest choice again, and fails a case whose tool refuses it or throws", () => {
    const refused = {
      status: "invalid_input" as const,
      message: "No city Pari.",
      field: "city",
      available: ["Paris", "Lyon"],
    };
    const ran = (again: LiveTestOutcome, picks = true, first: LiveTestOutcome = refused) =>
      Effect.runSync(
        runLiveTestCase(
          { id: "case", input: { city: "Pari" }, ...(picks ? { picks: true as const } : {}) },
          (input) => Effect.succeed(input["city"] === "Pari" ? first : again),
          // The host gives no choice once the run could no longer end in time.
          (input, refusal) =>
            Effect.succeed(
              again.status === "inconclusive" && again.reason === "deadline"
                ? undefined
                : { choice: "Paris", input: { ...input, [refusal.field]: "Paris" } },
            ),
        ),
      );
    const completed = { status: "completed" as const, output: { results: [] } };
    expect(ran(completed).picked).toEqual({ choice: "Paris", outcome: completed });
    expect(ran({ status: "inconclusive", reason: "deadline" }).picked).toBeUndefined();
    expect(ran(completed, true, { ...refused, available: [] }).picked).toBeUndefined();
    const judged = (again: LiveTestOutcome, picks = true, browserPassed = false) =>
      judgeCase({ expect: "invalid_input" }, ran(again, picks), undefined, browserPassed);
    const verdict = (again: LiveTestOutcome, picks = true, browserPassed = false) =>
      judged(again, picks, browserPassed).verdict;
    expect(verdict(completed)).toBe("pass");
    expect(verdict(refused)).toBe("fail");
    const threw = judged({ status: "failed", errorClass: "TypeError", frame: "src/tool.mjs:9" });
    expect(threw).toMatchObject({ verdict: "fail", got: "TypeError", frame: "src/tool.mjs:9" });
    // The first refusal's message is not the throw's.
    expect(threw.message).toBeUndefined();
    // A refusal the tool declares, as not applying the choice, is the choice refused too.
    const notApplied = {
      status: "failed" as const,
      errorClass: "InputNotApplied",
      message: "Not set.",
    };
    expect(judged(notApplied)).toMatchObject({
      verdict: "fail",
      got: "InputNotApplied",
      message: "Not set.",
      detail: expect.stringContaining("refused it too"),
    });
    // Another field refused, a run that tested nothing, and a case that doesn't pick, as before.
    expect(verdict({ ...refused, field: "date" })).toBe("pass");
    expect(verdict({ status: "inconclusive", reason: "challenge" })).toBe("pass");
    expect(verdict(refused, false)).toBe("pass");
    // The HTTP version hands a case to the browser only when the Playwright version passed it.
    expect(verdict({ status: "failed", errorClass: "BrowserNeeded" }, true, true)).toBe("pass");
    expect(verdict({ status: "failed", errorClass: "BrowserNeeded" })).toBe("fail");
  });

  // One choice the site can't take, such as a town with no branches, ended a build whose other
  // choices worked: its feedback named no fix but taking that choice.
  it("says to leave a refused choice the site marks unavailable out of the list", () => {
    const refusal = (available: readonly string[], message: string) => ({
      status: "invalid_input" as const,
      message,
      field: "town",
      available,
    });
    const judged = (available: readonly string[]) =>
      judgeCase(
        { expect: "invalid_input" },
        Effect.runSync(
          runLiveTestCase(
            { id: "case", input: { town: "Springfield" }, picks: true },
            ({ town }) =>
              Effect.succeed(
                town === "Springfield"
                  ? refusal(available, "Several towns match.")
                  : town === "Springfield, East"
                    ? refusal([], "No branches in Springfield, East.")
                    : { status: "completed" as const, output: { results: [{}] } },
              ),
            (input, { available: [choice = ""] }) =>
              Effect.succeed({ choice: String(choice), input: { ...input, town: choice } }),
          ),
        ),
        undefined,
      );
    const dead = judged(["Springfield, East", "Springfield, West"]);
    expect(dead).toMatchObject({
      verdict: "fail",
      message: "No branches in Springfield, East.",
      detail: expect.stringMatching(/"Springfield, East".*unavailable.*out of available/u),
    });
    expect(judged(["Springfield, West"]).verdict).toBe("pass");
  });

  // Guardian heard that each case runs once, so a rerun with the picked choice went unreviewed.
  it("tells Guardian which case may run a refusal's closest choice once more", () => {
    expect(
      batchReviewInput([
        { id: "refused", input: { city: "Pari" }, picks: true },
        { id: "plain", input: { city: "Paris" } },
      ]).cases,
    ).toEqual([
      { id: "refused", input: { city: "Pari" }, picks: true },
      { id: "plain", input: { city: "Paris" } },
    ]);
    expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
      "A case with picks that the tool refuses, listing choices, may run once more with the refused input set to the listed choice closest to the value it refused.",
    );
  });

  it("judges a next-page case on page 2, and never fails it for a challenge", () => {
    const paged = {
      id: "case",
      outcome: { status: "completed" as const, output: { results: [{}], next_cursor: "c2" } },
      followUp: { status: "completed" as const, output: { results: [] } },
      durationMs: 1,
    };
    expect(judgeCase({ expect: "result" }, paged, { field: "results" })).toMatchObject({ verdict: "fail" });
    expect(
      judgeCase(
        { expect: "result" },
        { id: "case", outcome: { status: "inconclusive", reason: "challenge" }, durationMs: 1 },
        { field: "results" },
      ).verdict,
    ).toBe("inconclusive");
  });
});

describe("caseDigest", () => {
  it("keeps a result when only the case's purpose is reworded or its noMatch mark changes", () => {
    const testCase = { id: "a", purpose: "One.", input: { query: "lamp" }, expect: "result" as const };
    expect(caseDigest({ ...testCase, purpose: "Another." })).toBe(caseDigest(testCase));
    expect(caseDigest({ ...testCase, noMatch: true })).toBe(caseDigest(testCase));
    expect(caseDigest({ ...testCase, expect: "empty" })).not.toBe(caseDigest(testCase));
  });

  // Answers change what runs, but a case without them keeps the digest it had before cases took
  // answers, so its earlier result stands.
  it("counts a case's answers only when it gives them", () => {
    const testCase = { id: "a", purpose: "One.", input: { query: "lamp" }, expect: "result" as const };
    const earlier = createHash("sha256")
      .update(JSON.stringify([{ query: "lamp" }, "result", false]))
      .digest("hex")
      .slice(0, 16);
    expect(caseDigest(testCase)).toBe(earlier);
    const first = caseDigest({ ...testCase, answers: { season: "o1" } });
    expect(first).not.toBe(earlier);
    expect(caseDigest({ ...testCase, answers: { season: "o2" } })).not.toBe(first);
  });

  // A country changes where the case runs, so a result from elsewhere is stale; a case without one
  // keeps its digest.
  it("counts a case's country only when it gives one", () => {
    const testCase = { id: "a", purpose: "One.", input: { query: "lamp" }, expect: "result" as const };
    const mexico = caseDigest({ ...testCase, country: "MX" });
    expect(mexico).not.toBe(caseDigest(testCase));
    expect(caseDigest({ ...testCase, country: "FR" })).not.toBe(mexico);
  });
});

describe("decodeCasesFile", () => {
  it("refuses a duplicate case id, a case with no expectation and one with no purpose", () => {
    const one = { id: "a", purpose: "The example again.", input: {}, expect: "result" };
    expect(Either.isLeft(decodeCasesFile(JSON.stringify({ cases: [one, one] })))).toBe(true);
    const { expect: _expect, ...unexpecting } = one;
    expect(Either.isLeft(decodeCasesFile(JSON.stringify({ cases: [unexpecting] })))).toBe(true);
    const { purpose: _purpose, ...unexplained } = one;
    expect(Either.isLeft(decodeCasesFile(JSON.stringify({ cases: [unexplained] })))).toBe(true);
    expect(decodeCasesFile(undefined)).toEqual(Either.right({ cases: [] }));
  });

  it("keeps a case's country, and refuses one that is not a two-letter country code", () => {
    const abroad = { id: "abroad", purpose: "A place abroad.", input: {}, expect: "result", country: "MX" };
    expect(decodeCasesFile(JSON.stringify({ cases: [abroad] }))).toEqual(
      Either.right({ cases: [abroad] }),
    );
    for (const country of ["mx", "Mexico", "MEX", "UK", "ZZ"])
      expect(
        Either.isLeft(decodeCasesFile(JSON.stringify({ cases: [{ ...abroad, country }] }))),
      ).toBe(true);
  });

  it("keeps a case's noMatch mark, and refuses one that is not a boolean", () => {
    const zero = {
      id: "zero",
      purpose: "A month with no reviews.",
      input: { month: 2 },
      expect: "result",
      noMatch: true,
    };
    expect(decodeCasesFile(JSON.stringify({ cases: [zero] }))).toEqual(
      Either.right({ cases: [zero] }),
    );
    expect(
      Either.isLeft(decodeCasesFile(JSON.stringify({ cases: [{ ...zero, noMatch: "yes" }] }))),
    ).toBe(true);
  });

  it("keeps what the agent chose not to test, with why", () => {
    const notTested = [{ what: "A location the site cannot apply", reason: "No location control." }];
    expect(decodeCasesFile(JSON.stringify({ cases: [], notTested }))).toEqual(
      Either.right({ cases: [], notTested }),
    );
    expect(
      Either.isLeft(decodeCasesFile(JSON.stringify({ cases: [], notTested: [{ what: "Sort" }] }))),
    ).toBe(true);
  });
});

// A signed-in read runs live tests on a few distinct inputs. What counts as one input is pure and
// easy to get wrong: key order, nesting, repeats in one batch, and reruns of a counted input.
describe("the signed-in test input bound", () => {
  const combined = { query: "lamp", filters: { status: "open", tags: ["a", "b"] }, in_stock: true };
  const reordered = { in_stock: true, filters: { tags: ["a", "b"], status: "open" }, query: "lamp" };

  it("treats the same input written in another key order as one input, at every depth", () => {
    expect(testInputKey(reordered)).toBe(testInputKey(combined));
    expect(uncountedTestInputs([testInputKey(combined)], [reordered])).toEqual([]);
  });

  it("tells inputs apart by a value, a list's order or a missing key", () => {
    const keys = [
      combined,
      { ...combined, in_stock: false },
      { ...combined, filters: { status: "open", tags: ["b", "a"] } },
      { query: "lamp", filters: combined.filters },
    ].map(testInputKey);
    expect(new Set(keys).size).toBe(4);
  });

  it("counts a case's input with its answers when it gives them", () => {
    const testCase = { id: "a", purpose: "One.", input: combined, expect: "result" as const };
    expect(testInputKey(countedTestInput(testCase))).toBe(testInputKey(combined));
    const answered = [{ season: "o1" }, { season: "o2" }].map((answers) =>
      countedTestInput({ ...testCase, answers }),
    );
    expect(uncountedTestInputs([testInputKey(combined)], answered)).toHaveLength(2);
  });

  it("counts an input named by several cases of one batch once", () => {
    expect(uncountedTestInputs([], [combined, reordered, { query: "desk" }])).toHaveLength(2);
    expect(signedInTestInputRefusal([], [combined, reordered, { query: "desk" }])).toBeUndefined();
  });

  it("allows up to the limit, then refuses only a new input", () => {
    const counted = [combined, { query: "desk" }, { query: "chair" }].map(testInputKey);
    expect(signedInTestInputRefusal(counted, [{ query: "lamp" }])).toBeUndefined();
    // Four counted: a rerun of any is free, a fifth input is refused.
    const full = [...counted, testInputKey({ query: "lamp" })];
    expect(signedInTestInputRefusal(full, [reordered, { query: "desk" }])).toBeUndefined();
    expect(signedInTestInputRefusal(full, [{ query: "sofa" }])).toBeDefined();
    // A batch that would add two inputs when one is left runs nothing.
    expect(signedInTestInputRefusal(counted, [{ query: "lamp" }, { query: "sofa" }])).toBeDefined();
    expect(
      signedInTestInputRefusal(
        [],
        [combined, { query: "desk" }, { query: "chair" }, { query: "lamp" }, { query: "sofa" }],
      ),
    ).toBeDefined();
  });
});

describe("liveTestsEvidence", () => {
  // A case rebuilt under a new id still runs the deleted case's test, so its failure counts.
  const rebuilt = {
    id: "sort-by-price",
    purpose: "Sort by price.",
    input: { query: "lamp", sort: "price_low" },
    expect: "result" as const,
  };
  const failedThenDeleted = {
    id: "sort-price",
    caseDigest: caseDigest(rebuilt),
    sourceDigest: "earlier",
    verdict: "fail" as const,
    got: "TimeoutError",
    frame: "src/tool.ts:12",
    durationMs: 1,
    input: { query: "lamp", sort: "price_low" },
    expect: "result" as const,
  };

  // Running out of time for live tests leaves gaps to the rationale, never a failure: a source fix
  // and a passing case of its input still clear it, so it keeps counting.
  it("keeps a deleted failure counting, with a source fix as its way out, when time ran out", () => {
    const { record, coverage } = liveTestsEvidence({
      file: { cases: [rebuilt] },
      outOfTime: true,
      versions: [
        {
          version: "playwright",
          sourceDigest: "published",
          records: new Map([[failedThenDeleted.id, failedThenDeleted]]),
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
        },
      ],
    });
    expect(record).toMatchObject({ outOfTime: true });
    expect(record.retired).toEqual([
      expect.objectContaining({
        id: "sort-price",
        lastVerdict: "fail",
        clearedBy: expect.objectContaining({ ways: expect.arrayContaining(["excusedBy"]) }),
      }),
    ]);
    expect(record.retired[0]).not.toHaveProperty("outsideSchema");
    expect(coverage).toContain("1 of those failures still counts.");
  });

  // A count's zero case first expected empty and failed as a result; marked noMatch, it passes. Its
  // lead needs the site's zero, never a page listing results, which a count that matched nothing
  // cannot show.
  it("asks a noMatch lead for the site's no-results state, never its results", () => {
    const quiet = {
      id: "quiet-month",
      purpose: "A month the site lists no reviews for; its filtered list shows a total of 0.",
      input: { month: 2, year: 2024 },
      expect: "result" as const,
    };
    const failedEmpty = {
      id: quiet.id,
      caseDigest: caseDigest({ ...quiet, expect: "empty" }),
      sourceDigest: "published",
      verdict: "fail" as const,
      got: "a result",
      durationMs: 1,
      input: quiet.input,
      expect: "empty" as const,
    };
    const leadOf = (noMatch: boolean, expectation: "result" | "invalid_input" = "result") => {
      const asked = { ...quiet, expect: expectation };
      const testCase = noMatch ? { ...asked, noMatch: true } : asked;
      const passing = {
        id: quiet.id,
        caseDigest: caseDigest(testCase),
        sourceDigest: "published",
        verdict: "pass" as const,
        got: "a result",
        durationMs: 1,
      };
      // A case still runs the failed empty test, so its failure counts.
      return liveTestsEvidence({
        file: { cases: [testCase, { ...quiet, id: "quiet-month-empty", expect: "empty" }] },
        versions: [
          {
            version: "playwright",
            sourceDigest: "published",
            records: new Map([[quiet.id, passing]]),
            replaced: [failedEmpty],
          },
        ],
      }).record.retired[0];
    };
    expect(leadOf(true)).toMatchObject({
      changedExpectationBy: quiet.id,
      clearedBy: { siteAnswer: "no_results" },
    });
    expect(leadOf(false)).toMatchObject({
      changedExpectationBy: quiet.id,
      clearedBy: { siteAnswer: "results" },
    });
    // A lead that now expects a refusal needs the site's own, by an input-shaped status only.
    expect(leadOf(false, "invalid_input")).toMatchObject({
      clearedBy: { siteAnswer: "refusal", refusalStatuses: [400, 413, 414, 422] },
    });
  });

  // A deleted case's failure on one answer is excused only by a passing case that ran the same
  // answers: one that ran another answer, or none, tested another branch.
  it("matches a retired failure's answers to a passing case's", () => {
    const branch = {
      id: "second-season",
      purpose: "The second season, as a caller who picks it.",
      input: { query: "lamp" },
      expect: "result" as const,
    };
    const failed = (answers: Readonly<Record<string, unknown>>) => ({
      id: "old-second-season",
      caseDigest: caseDigest({ ...branch, answers }),
      sourceDigest: "earlier",
      verdict: "fail" as const,
      got: "TimeoutError",
      durationMs: 1,
      input: branch.input,
      answers,
      expect: "result" as const,
    });
    const retiredWith = (answers: Readonly<Record<string, unknown>> | undefined) => {
      const testCase = answers === undefined ? branch : { ...branch, answers };
      const passing = {
        id: branch.id,
        caseDigest: caseDigest(testCase),
        sourceDigest: "published",
        verdict: "pass" as const,
        got: "results (2)",
        durationMs: 1,
      };
      return liveTestsEvidence({
        file: { cases: [testCase] },
        versions: [
          {
            version: "playwright",
            sourceDigest: "published",
            records: new Map<string, LiveTestRecord>([
              [branch.id, passing],
              ["old-second-season", failed({ season: "o2" })],
            ]),
          },
        ],
      }).record.retired[0];
    };
    expect(retiredWith({ season: "o2" })).toMatchObject({
      excusedBy: branch.id,
      answers: { season: "o2" },
    });
    for (const other of [{ season: "o1" }, undefined]) {
      expect(retiredWith(other)).not.toHaveProperty("excusedBy");
      expect(retiredWith(other)).toMatchObject({ testRetired: true });
    }
  });

  // A cases file the host could not read shows no case, so it retires no test.
  it("keeps a failure counting while the cases file can't be read", () => {
    const { record } = liveTestsEvidence({
      file: { cases: [] },
      fileProblem: "test/cases.json is not valid JSON.",
      versions: [
        {
          version: "playwright",
          sourceDigest: "published",
          records: new Map([[failedThenDeleted.id, failedThenDeleted]]),
        },
      ],
    });
    expect(record.retired[0]).toHaveProperty("clearedBy");
    expect(record.retired[0]).not.toHaveProperty("testRetired");
  });

  // A host that read no input schema cannot mark a failure outsideSchema, so the record never
  // offers that way out.
  it("offers no schema bound as a way out when the host read no input schema", () => {
    const failed = { ...failedThenDeleted, id: "deleted-case" };
    const { record } = liveTestsEvidence({
      file: { cases: [rebuilt] },
      versions: [
        { version: "playwright", sourceDigest: "published", records: new Map([[failed.id, failed]]) },
      ],
    });
    expect(record.retired).toEqual([
      expect.objectContaining({
        id: "deleted-case",
        clearedBy: expect.objectContaining({ ways: ["changedExpectationBy", "excusedBy"] }),
      }),
    ]);
  });
});

describe("failingLiveTestCases", () => {
  const record = (statuses: Readonly<Record<string, Readonly<Record<string, string>>>>) => ({
    versions: [
      { version: "playwright" as const, entrypoint: "src/tool.mjs" },
      { version: "http" as const, entrypoint: "src/tool-http.mjs" },
    ],
    cases: Object.entries(statuses).map(([id, results]) => ({
      id,
      results: Object.fromEntries(
        Object.entries(results).map(([version, status]) => [version, { status }]),
      ),
    })),
  });

  it("names the published version's failing cases in the cases file's order, and nothing else", () => {
    const both = record({
      a: { playwright: "pass", http: "fail" },
      b: { playwright: "fail", http: "pass" },
      c: { playwright: "inconclusive", http: "fail" },
      d: { playwright: "stale", http: "fail" },
      e: { playwright: "not_run", http: "fail" },
      f: { playwright: "fail", http: "fail" },
    });
    expect(failingLiveTestCases(both, "playwright")).toEqual({
      version: "playwright",
      entrypoint: "src/tool.mjs",
      ids: ["b", "f"],
    });
    expect(failingLiveTestCases(both, "http")?.ids).toEqual(["a", "c", "d", "e", "f"]);
  });

  it("finds none when no counted case fails, the version is missing or the record is bare", () => {
    expect(failingLiveTestCases(record({ a: { playwright: "pass" } }), "playwright")).toBeUndefined();
    expect(
      failingLiveTestCases(
        { versions: [{ version: "playwright" }], cases: [{ id: "a", results: { http: { status: "fail" } } }] },
        "http",
      ),
    ).toBeUndefined();
    expect(failingLiveTestCases(liveTestsEvidenceProblem("unreadable").record, "playwright")).toBeUndefined();
  });

  it("names up to ten cases and counts the rest", () => {
    const ids = Array.from({ length: 12 }, (_unused, index) => `case-${index + 1}`);
    const text = failingCasesRefusal({ version: "playwright", entrypoint: "src/tool.mjs", ids });
    expect(text).toContain(
      "live test cases case-1, case-2, case-3, case-4, case-5, case-6, case-7, case-8, case-9, case-10 and 2 more on src/tool.mjs fail on this source,",
    );
    expect(failingCasesRefusal({ version: "playwright", ids: ["a", "b", "c"] })).toContain(
      "live test cases a, b and c fail on this source,",
    );
  });
});

describe("pendingFailureCases", () => {
  // A failure retired as siteBlocked was the site refusing a browser, so no code change is pending
  // on it; a flaky one is.
  it("leaves out a case whose only failure is retired as siteBlocked", () => {
    const testCase = { id: "a", purpose: "One query.", input: { query: "lamp" }, expect: "result" as const };
    const file = { cases: [testCase] };
    const failure = {
      id: "a",
      caseDigest: caseDigest(testCase),
      sourceDigest: "earlier",
      verdict: "fail" as const,
      got: "an error",
      durationMs: 1,
      retired: true as const,
    };
    expect(pendingFailureCases(file, new Map(), [{ ...failure, siteBlocked: true }], "now")).toEqual([]);
    expect(pendingFailureCases(file, new Map(), [{ ...failure, flaky: true }], "now")).toEqual(["a"]);
  });
});
