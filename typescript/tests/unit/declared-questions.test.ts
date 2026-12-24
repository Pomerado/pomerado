import { Effect, Either } from "effect";
import { describe, expect, it } from "vitest";
import { asksAsDeclared } from "../../src/execution/declared-questions.js";
import { createLocalWorkspace } from "../../src/execution/local-workspace.js";
import { LocalOperationFailure, runLocalOperation } from "../../src/execution/local-operation.js";
import { makeInputAsker } from "../../src/inputs/callback.js";
import {
  draftQuestionDeclarationFailure,
  draftQuestionDeclarations,
  draftQuestionsUnread,
} from "../../src/mint/draft-questions.js";
import type { InputRequest } from "../../src/runtime/input-request.js";
import {
  makeScriptInput,
  ScriptInputFailure,
  type ScriptQuestionDeclarations,
} from "../../src/runtime/script-input.js";

const operation = (contract: string, body = "async () => ({})") => `import { Schema } from "effect";
import { defineOperation } from "../runtime/index.js";
${contract.includes("defineOperation") ? contract : `export default defineOperation(${contract}, ${body});`}`;
const note = { type: "text", prompt: "Which note should I keep?" } as const;

describe("draftQuestionDeclarations", () => {
  it("reads the questions a draft's one defineOperation declares as a plain literal", () => {
    const source = operation(
      `{name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions:{note:{type:"text",prompt:"Which note should I keep?"},"seat":{type:"choice",prompt:\`Which seat?\`,allowOther:true}}}`,
    );
    expect(draftQuestionDeclarations("src/tool.mjs", source)).toEqual({
      note,
      seat: { type: "choice", prompt: "Which seat?", allowOther: true },
    });
    expect(draftQuestionDeclarationFailure("src/tool.mjs", source)).toBeUndefined();
  });

  it("reads TypeScript, with its as and satisfies expressions", () => {
    const source = operation(
      `{name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions:{note:{type:"text",prompt:"Which note should I keep?"} as const} satisfies object}`,
    );
    expect(draftQuestionDeclarations("src/tool.ts", source)).toEqual({ note });
  });

  it("reads the questions of a contract passed by the name of a top-level const", () => {
    const source = operation(`export const definition = {name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions:{note:{type:"text",prompt:"Which note should I keep?"}}};
export default defineOperation(definition, async () => ({}));`);
    expect(draftQuestionDeclarations("src/tool.mjs", source)).toEqual({ note });
  });

  it("reads a spread const's questions, a later key winning", () => {
    const base = `const base = {name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions:{seat:{type:"text",prompt:"Which seat?"}}};`;
    const read = (contract: string) =>
      draftQuestionDeclarations("src/tool.mjs", operation(`${base}
export default defineOperation(${contract}, async () => ({}));`));
    const seat = { seat: { type: "text", prompt: "Which seat?" } };
    const noteKey = `questions:{note:{type:"text",prompt:"Which note should I keep?"}}`;
    expect(read("{...base}")).toEqual(seat);
    expect(read(`{${noteKey},...base}`)).toEqual(seat);
    expect(read(`{...base,${noteKey}}`)).toEqual({ note });
    // A spread it can't resolve keeps only a questions key written before it, as before.
    expect(read(`{${noteKey},...imported}`)).toEqual({ note });
    expect(read("{...base,...imported}")).toEqual({});
  });

  it("tells questions it can't read without running the code from none declared", () => {
    expect(draftQuestionsUnread("src/tool.mjs", operation("makeContract()"))).toBe(true);
    expect(draftQuestionsUnread("src/tool.mjs", operation(`{name:"a",input:Schema.Unknown,output:Schema.Unknown}`))).toBe(false);
    expect(draftQuestionsUnread("src/tool.mjs", "export default {};")).toBe(false);
  });

  it.each([
    [
      "a declaration through a variable",
      `const questions = { note: { type: "text", prompt: "Which note should I keep?" } };
export default defineOperation({name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions}, async () => ({}));`,
    ],
    [
      "a spread",
      `const extra = {};
export default defineOperation({name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions:{...extra,note:{type:"text",prompt:"Which note should I keep?"}}}, async () => ({}));`,
    ],
    [
      "a template with a value in it",
      `const word = "note";
export default defineOperation({name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions:{note:{type:"text",prompt:\`Which \${word} should I keep?\`}}}, async () => ({}));`,
    ],
    [
      "two operations",
      `export const one = defineOperation({name:"a",input:Schema.Unknown,output:Schema.Unknown,questions:{note:{type:"text",prompt:"Which note should I keep?"}}}, async () => ({}));
export default defineOperation({name:"b",input:Schema.Unknown,output:Schema.Unknown}, async () => ({}));`,
    ],
    ["source that does not parse", `export default defineOperation({name:"a",questions:{`],
    [
      "an extra field",
      `export default defineOperation({name:"a",input:Schema.Unknown,output:Schema.Unknown,questions:{note:{type:"text",prompt:"Which note should I keep?",hint:"x"}}}, async () => ({}));`,
    ],
  ])("declares nothing for %s", (_, source) => {
    expect(draftQuestionDeclarations("src/tool.mjs", operation(source))).toEqual({});
  });

  it("names each invalid id of a literal declaration before a step runs", () => {
    const source = operation(
      `{name:"a",input:Schema.Unknown,output:Schema.Unknown,questions:{pageTitle:{type:"text",prompt:"Which page?"},"2nd":{type:"text",prompt:"Which?"},ok:{type:"text",prompt:"Fine"}}}`,
    );
    expect(draftQuestionDeclarationFailure("src/tool.mjs", source)).toBe(
      'Invalid script question ids: "pageTitle", "2nd". Question ids must start with a lowercase letter and contain only lowercase letters, digits, or underscores, up to 64 characters. Rename them before executing.',
    );
    expect(
      draftQuestionDeclarationFailure(
        "src/tool.mjs",
        operation(`{name:"a",input:Schema.Unknown,output:Schema.Unknown,questions:{Note:{type:"text",prompt:"Which?"}}}`),
      ),
    ).toContain('Invalid script question id: "Note".');
  });
});

/** The request core's script input builds for `asked` under `declared`, as a running script sends it. */
const requestFor = (declared: ScriptQuestionDeclarations, asked: Parameters<ReturnType<typeof makeScriptInput>["ask"]>[0]) => {
  let sent: InputRequest | undefined;
  Effect.runSync(
    Effect.either(
      makeScriptInput(declared, (request) =>
        Effect.sync(() => {
          sent = request;
        }).pipe(Effect.zipRight(Effect.fail(new ScriptInputFailure({ code: "Unavailable" })))),
      ).ask(asked),
    ),
  );
  if (sent === undefined) throw new Error("No request sent");
  return sent;
};

describe("asksAsDeclared", () => {
  const declared: ScriptQuestionDeclarations = {
    note,
    seat: { type: "choice", prompt: "Which seat?" },
    sides: { type: "multi_choice", prompt: "Which sides?", maxSelections: 2 },
    sure: { type: "confirm", prompt: "Go ahead?" },
    code: { type: "secret", prompt: "Which code?", secretKind: "one_time_code" },
  };
  const options = [
    { value: "a", label: "Aisle" },
    { value: "w", label: "Window" },
    { value: "m", label: "Middle" },
  ];

  it("allows a request that asks exactly what was declared", () => {
    expect(asksAsDeclared(requestFor(declared, "note"), declared)).toBe(true);
    expect(
      asksAsDeclared(
        requestFor(declared, { seat: { options }, sides: { options }, sure: {}, code: {} }),
        declared,
      ),
    ).toBe(true);
  });

  it("refuses a request whose prompt or bounds differ from the declaration it is checked against", () => {
    const asked = requestFor(declared, "note");
    expect(asksAsDeclared(asked, { note: { ...note, prompt: "Which note?" } })).toBe(false);
    expect(asksAsDeclared(asked, { note: { ...note, maxLength: 10 } })).toBe(false);
    expect(asksAsDeclared(asked, { note: { type: "confirm", prompt: note.prompt } })).toBe(false);
    const sides = requestFor(declared, { sides: { options } });
    expect(asksAsDeclared(sides, { sides: { type: "multi_choice", prompt: "Which sides?" } })).toBe(
      false,
    );
    const seat = requestFor(declared, { seat: { options } });
    expect(asksAsDeclared(seat, { seat: { type: "choice", prompt: "Which seat?", allowOther: true } })).toBe(false);
    // The pre-unification `{ prompt }` declaration is a plain choice.
    expect(asksAsDeclared(seat, { seat: { prompt: "Which seat?" } })).toBe(true);
  });

  it("refuses an undeclared id, an inherited one, a notice and a request that is not the script's", () => {
    const asked = requestFor(declared, "note");
    expect(asksAsDeclared(asked, {})).toBe(false);
    expect(asksAsDeclared(asked, Object.create({ note }) as ScriptQuestionDeclarations)).toBe(false);
    expect(asksAsDeclared({ ...asked, notice: "Read this first." }, declared)).toBe(false);
    expect(asksAsDeclared({ ...asked, source: "agent" }, declared)).toBe(false);
  });

  it("refuses a question the script marked as a sign-in's, which only the host marks", () => {
    const asked = requestFor(declared, { code: {} });
    const marked = {
      ...asked,
      questions: asked.questions.map((question) =>
        question.type === "secret"
          ? { ...question, signIn: { purpose: "verification_code" as const, channel: "text" as const } }
          : question,
      ),
    };
    expect(asksAsDeclared(asked, declared)).toBe(true);
    expect(asksAsDeclared(marked, declared)).toBe(false);
    // No declaration makes a question optional, so the script can't either.
    const optional = {
      ...asked,
      questions: asked.questions.map((question) => ({ ...question, optional: true })),
    };
    expect(asksAsDeclared(optional, declared)).toBe(false);
  });
});

// One invalid declaration would leave the run with none, so the draft check names it before a step runs.
it("refuses a declaration that does not decode instead of dropping every question", () => {
  const source = operation(
    `{name:"book",input:Schema.Unknown,output:Schema.Unknown,questions:{slot:{type:"choice",prompt:"Which slot?",allowOther:"yes"},note:{type:"text",prompt:"Which note should I keep?"}}}`,
  );
  expect(draftQuestionDeclarations("src/tool.mjs", source)).toEqual({});
  expect(draftQuestionDeclarationFailure("src/tool.mjs", source)).toMatch(
    /^Invalid script questions: the run would declare none of them\./,
  );
});

describe("a local operation's questions", () => {
  const asking = operation(
    `{name:"ask_note",input:Schema.Unknown,output:Schema.Unknown,questions:{note:{type:"text",prompt:"Which note should I keep?"}}}`,
    `async ({ ask }) => ({ note: await ask("note") })`,
  );
  const run = (declaredQuestions?: ScriptQuestionDeclarations) => {
    const asked: InputRequest[] = [];
    const ask = makeInputAsker((request) =>
      Effect.sync(() => {
        asked.push(request);
        return { note: "kept" };
      }),
    );
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const workspace = yield* createLocalWorkspace();
          return yield* Effect.either(
            runLocalOperation({
              workspace,
              entrypoint: "src/tool.mjs",
              sources: [["src/tool.mjs", asking]],
              input: {},
              target: "pureFiles",
              ask,
              ...(declaredQuestions === undefined ? {} : { declaredQuestions }),
            }),
          );
        }),
      ),
    ).then((result) => ({ result, asked }));
  };

  it("puts a question to the caller when it matches what the host read", async () => {
    const { result, asked } = await run({ note });
    expect(Either.isRight(result) && result.right.output).toEqual({ note: "kept" });
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["a different prompt", { note: { ...note, prompt: "Which note?" } }],
    ["no declarations", {}],
    ["declarations the host never read", undefined],
  ])("fails the ask as Undeclared and asks nobody for %s", async (_, declared) => {
    const { result, asked } = await run(declared);
    expect(asked).toEqual([]);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left).toBeInstanceOf(LocalOperationFailure);
      expect(result.left).toMatchObject({ tag: "ScriptInputFailure", code: "Undeclared" });
    }
  });

  it("reports which option of a question could not be asked, and never its value or label", async () => {
    const seat = { seat: { type: "choice", prompt: "Which seat?" } } as const;
    const source = operation(
      `{name:"ask_seat",input:Schema.Unknown,output:Schema.Unknown,questions:${JSON.stringify(seat)}}`,
      `async ({ ask }) => ask({ seat: { options: [{ value: "seat-4a", label: "Window 4A" }, { value: "seat-4a", label: "Aisle 4C" }] } })`,
    );
    const asked: InputRequest[] = [];
    const ask = makeInputAsker((request) =>
      Effect.sync(() => {
        asked.push(request);
        return {};
      }),
    );
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const workspace = yield* createLocalWorkspace();
          return yield* Effect.either(
            runLocalOperation({
              workspace,
              entrypoint: "src/tool.mjs",
              sources: [["src/tool.mjs", source]],
              input: {},
              target: "pureFiles",
              ask,
              declaredQuestions: seat,
            }),
          );
        }),
      ),
    );
    expect(asked).toEqual([]);
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isLeft(result)) {
      expect(result.left).toBeInstanceOf(LocalOperationFailure);
      expect(result.left).toMatchObject({ tag: "ScriptInputFailure", code: "InvalidOptions" });
      expect(result.left.message).toBe(
        "Script question seat could not be asked because option 2 repeats another option's value.",
      );
      for (const said of ["seat-4a", "Window 4A", "Aisle 4C"])
        expect(result.left.message).not.toContain(said);
    }
  });
});

describe("card questions in a script", () => {
  it("accepts a script that declares a card question, for its fillCard", () => {
    const source = operation(
      `{name:"book",input:Schema.Unknown,output:Schema.Unknown,questions:{card:{type:"secret",secretKind:"card_number",prompt:"Card number?"},zip:{type:"secret",secretKind:"billing_postal_code",prompt:"Billing ZIP?"},note:{type:"text",prompt:"Any note?"}}}`,
    );
    expect(draftQuestionDeclarationFailure("src/tool.mjs", source)).toBeUndefined();
    expect(draftQuestionDeclarations("src/tool.mjs", source)).toMatchObject({
      card: { type: "secret", secretKind: "card_number" },
      zip: { type: "secret", secretKind: "billing_postal_code" },
    });
  });
});

describe("a site-field question", () => {
  // A checkout that adds a required field once earlier answers are in, such as the engraving
  // text after the caller chose an item that is engraved. Its label comes from the page.
  const declared: ScriptQuestionDeclarations = { note, extra: { type: "site_field" } };
  const label = "Engraving text";
  const options = [
    { value: "Initials", label: "Initials" },
    { value: "Full name", label: "Full name" },
  ];

  it("asks a text field by the page's label, and a select by its label and options", () => {
    const text = requestFor(declared, { extra: { label } });
    expect(text.questions).toEqual([{ id: "extra", type: "text", prompt: label }]);
    expect(asksAsDeclared(text, declared)).toBe(true);
    const choice = requestFor(declared, { extra: { label: "Engraving", options } });
    expect(choice.questions).toEqual([
      {
        id: "extra",
        type: "choice",
        prompt: "Engraving",
        options: [
          { id: "o1", label: "Initials" },
          { id: "o2", label: "Full name" },
        ],
      },
    ]);
    expect(asksAsDeclared(choice, declared)).toBe(true);
  });

  it("refuses a site-field ask of another kind, own words, a bound or an over-long label", () => {
    const text = requestFor(declared, { extra: { label } });
    const [asked] = text.questions;
    if (asked === undefined) throw new Error("No question asked");
    const as = (question: Record<string, unknown>) =>
      asksAsDeclared({ ...text, questions: [{ ...asked, ...question } as never] }, declared);
    expect(as({ type: "secret", secretKind: "private_text" })).toBe(false);
    expect(as({ type: "confirm" })).toBe(false);
    expect(as({ type: "multi_choice", options: [{ id: "o1", label: "A" }], minSelections: 1, maxSelections: 1 })).toBe(false);
    expect(as({ type: "credential", fields: "password", reason: "missing_credentials", allowSave: false, siteOrigin: "https://example.com" })).toBe(false);
    expect(as({ maxLength: 10 })).toBe(false);
    expect(as({ type: "choice", options: [{ id: "o1", label: "A" }], allowOther: true })).toBe(false);
    expect(as({ type: "choice", options: [{ id: "o1", label: "A" }], allowNote: true })).toBe(false);
    expect(as({ prompt: "l".repeat(2000) })).toBe(true);
    expect(as({ prompt: "l".repeat(2001) })).toBe(false);
  });

  it("still refuses an ordinary undeclared ask, and an ordinary question asked by another prompt", () => {
    const text = requestFor(declared, { extra: { label } });
    expect(asksAsDeclared({ ...text, questions: [{ id: "other", type: "text", prompt: label }] }, declared)).toBe(false);
    expect(asksAsDeclared({ ...text, questions: [{ id: "note", type: "text", prompt: label }] }, declared)).toBe(false);
    expect(asksAsDeclared(text, { note })).toBe(false);
  });

  it("is read from a draft's literal declaration", () => {
    const source = operation(
      `{name:"order",input:Schema.Unknown,output:Schema.Unknown,questions:{extra:{type:"site_field"}}}`,
    );
    expect(draftQuestionDeclarations("src/tool.mjs", source)).toEqual({ extra: { type: "site_field" } });
    expect(draftQuestionDeclarationFailure("src/tool.mjs", source)).toBeUndefined();
  });
});

describe("a declared browser hand-off", () => {
  const review = {
    type: "browser_handoff",
    prompt: "Check the claim form, then mark this step done.",
    show_inputs: ["policy_number", "amount"],
  } as const;
  const declared: ScriptQuestionDeclarations = { review_claim: review };

  it("is asked alone with its declared prompt and shown inputs, which the host checks", () => {
    const asked = requestFor(declared, "review_claim");
    expect(asked.questions).toEqual([{ id: "review_claim", ...review }]);
    expect(asksAsDeclared(asked, declared)).toBe(true);
    expect(asksAsDeclared(asked, { review_claim: { ...review, show_inputs: ["amount"] } })).toBe(
      false,
    );
    expect(asksAsDeclared(asked, { review_claim: { ...review, prompt: "Check it." } })).toBe(false);
    expect(asksAsDeclared(asked, { review_claim: { type: "confirm", prompt: review.prompt } })).toBe(
      false,
    );
  });

  it("shows no inputs when its declaration lists none", () => {
    const bare = { review_claim: { type: "browser_handoff", prompt: review.prompt } } as const;
    const asked = requestFor(bare, "review_claim");
    expect(asked.questions).toEqual([
      { id: "review_claim", type: "browser_handoff", prompt: review.prompt, show_inputs: [] },
    ]);
    expect(asksAsDeclared(asked, bare)).toBe(true);
  });

  it("refuses options, and another question in the same ask, before anyone is asked", () => {
    const both = { ...declared, note };
    const refused = (asked: Parameters<ReturnType<typeof makeScriptInput>["ask"]>[0]) => {
      let sent = false;
      const result = Effect.runSync(
        Effect.either(
          makeScriptInput(both, () =>
            Effect.sync(() => {
              sent = true;
              return {};
            }),
          ).ask(asked),
        ),
      );
      return { sent, code: Either.isLeft(result) ? result.left.code : undefined };
    };
    expect(refused(["review_claim", "note"])).toEqual({ sent: false, code: "InvalidOptions" });
    expect(refused({ review_claim: { options: [{ value: "a", label: "A" }] } })).toEqual({
      sent: false,
      code: "InvalidOptions",
    });
  });

  it("returns the person's done to the script", () => {
    const answer = Effect.runSync(
      makeScriptInput(declared, () => Effect.succeed({ review_claim: { done: true } })).ask(
        "review_claim",
      ),
    );
    expect(answer).toEqual({ done: true });
  });

  it("is a declaration a draft may make, and one with an invalid shown input is refused", () => {
    const source = operation(
      `{name:"submit_claim",input:Schema.Unknown,output:Schema.Unknown,questions:{review_claim:{type:"browser_handoff",prompt:"Check it.",show_inputs:["amount"]}}}`,
    );
    expect(draftQuestionDeclarations("src/tool.mjs", source)).toEqual({
      review_claim: { type: "browser_handoff", prompt: "Check it.", show_inputs: ["amount"] },
    });
    expect(
      draftQuestionDeclarationFailure(
        "src/tool.mjs",
        operation(
          `{name:"a",input:Schema.Unknown,output:Schema.Unknown,questions:{review_claim:{type:"browser_handoff",prompt:"Check it.",show_inputs:["amount","amount"]}}}`,
        ),
      ),
    ).toContain("Invalid script questions");
  });
});
