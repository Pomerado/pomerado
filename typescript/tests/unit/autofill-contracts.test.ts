import { Data, Effect, Either, Schema } from "effect";
import { expect, it } from "vitest";
import {
  choicePicks,
  RejectedMarker,
  SecretSlots,
} from "../../src/destinations/autofill-contracts.js";
import { autofillSignedInCode } from "../../src/destinations/autofill-page-code.js";
import { SignInStep } from "../../src/mint/contracts.js";
import { makeAutofillValues } from "../../src/runtime/autofill-values.js";

it("accepts a one-use private answer as a field but never as a recorded rejection", () => {
  expect(Either.isRight(Schema.decodeUnknownEither(SecretSlots)("private_answer"))).toBe(true);
  expect(
    Either.isLeft(
      Schema.decodeUnknownEither(RejectedMarker)({
        slot: "private_answer",
        selector: "#security-error",
      }),
    ),
  ).toBe(true);
});

it("retains a private answer's question selector and rejects it on another secret slot", () => {
  const field = { selector: "#answer", slot: "private_answer", questionSelector: "#question" };
  expect(Schema.decodeUnknownSync(SignInStep)({ fields: [field] })).toEqual({ fields: [field] });
  expect(Either.isLeft(Schema.decodeUnknownEither(SignInStep)({
    fields: [{ ...field, slot: "password" }],
  }))).toBe(true);
});

// A step cites answers only for its dismiss or its method choice: a plain click recorded citing the
// owner's pick of a method would replay that one pick on every run.
it("refuses confirmedBy on a sign-in step with no dismiss or method choice", () => {
  const click = { fields: [], submit: "#text-me", confirmedBy: ["method"] };
  const methods = [
    { method: "sms", selector: "#text-me" },
    { method: "totp", selector: "#use-app" },
  ];
  expect(Either.isLeft(Schema.decodeUnknownEither(SignInStep)(click))).toBe(true);
  for (const step of [{ ...click, dismiss: "#accept" }, { ...click, methods }])
    expect(Either.isRight(Schema.decodeUnknownEither(SignInStep)(step))).toBe(true);
});

// A sign-in identity field that is no username, email, phone or account number, such as a national
// identity number, takes the private identifier kind with the site's own label: the host fills it
// from the saved login like a password and masks it, never the minter. A login holds one, so a
// step naming two would type one value into both and is refused.
it("decodes a labelled private identifier field and fills it from the saved login", async () => {
  const field = { selector: "#national-id", accepts: ["private_identifier"], label: "National ID number" };
  const step = Schema.decodeUnknownSync(SignInStep)({ fields: [field], submit: "#next" });
  expect(step).toEqual({ fields: [field], submit: "#next" });
  const second = { ...field, selector: "#pin", label: "PIN" };
  expect(Either.isLeft(Schema.decodeUnknownEither(SignInStep)({ fields: [field, second] }))).toBe(true);
  const masked: string[] = [];
  const autofill = makeAutofillValues({
    broker: { register: (value) => Effect.sync(() => void masked.push(value.entity)) },
    unavailable: (operation) => new (Data.TaggedError("Unavailable")<{ operation: string }>)({ operation }),
    site: "bank.example.test",
    given: { current: {} },
  });
  const credentials = { username: "", privateIdentifier: "synthetic-id-0001" };
  const resolved = autofill.resolve(step as Parameters<typeof autofill.resolve>[0], credentials);
  const filled = await Effect.runPromise(
    autofill.valuesFor(resolved, { credentials, ask: () => Effect.dieMessage("The owner was asked") }),
  );
  expect(filled).toMatchObject({
    values: ["synthetic-id-0001"],
    step: { fields: [{ slot: "private_identifier", label: "National ID number" }] },
  });
  expect(masked).toEqual(["PRIVATE_IDENTIFIER"]);
});

// A code split across one-character boxes is one code field per box, and some codes are longer
// than the six fields a screen may otherwise hold: the boxes have their own bound.
it.each([7, 8, 12])("accepts a code step of %i one-character boxes beside other fields", (count) => {
  const others = [
    { selector: "#user", accepts: ["username", "email"] },
    { selector: "#password", slot: "password" },
    ...["MM", "DD", "YYYY"].map((format) => ({ selector: `#dob-${format}`, slot: "date_of_birth", format })),
    { selector: "#zip", slot: "zip" },
  ];
  const boxes = Array.from({ length: count }, (_, at) => ({ selector: `#code-${at + 1}`, slot: "code" }));
  for (const fields of [boxes, [...others, ...boxes]])
    expect(Schema.decodeUnknownSync(SignInStep)({ fields, submit: "#verify" })).toEqual({
      fields,
      submit: "#verify",
    });
});

it("refuses more code boxes than the longest code, and more other fields than a screen holds", () => {
  const boxes = (count: number) =>
    Array.from({ length: count }, (_, at) => ({ selector: `#code-${at + 1}`, slot: "code" }));
  const others = (count: number) =>
    Array.from({ length: count }, (_, at) => ({ selector: `#answer-${at + 1}`, slot: "private_answer" }));
  for (const fields of [boxes(13), others(7), [...others(7), ...boxes(6)]])
    expect(Either.isLeft(Schema.decodeUnknownEither(SignInStep)({ fields, submit: "#go" }))).toBe(true);
  expect(Either.isRight(Schema.decodeUnknownEither(SignInStep)({
    fields: [...others(6), ...boxes(12)],
    submit: "#go",
  }))).toBe(true);
});

// A caller written for the signed-in page code before challenge fields keeps its arguments:
// `popups` stays fifth, and with no challenge fields given the code checks no challenge.
it("keeps the signed-in page code's popups fifth, with no challenge check by default", () => {
  const code = autofillSignedInCode("target", "#identity", "bank.example.test", ["#password"], [
    { opener: "primary", origin: "https://login.example.test" },
  ]);
  expect(code).toContain('const popupOrigins = ["https://login.example.test"];');
  expect(code).toContain("const challengeFields = [];");
  expect(code).toContain("const authenticationOrigins = [];");
});

// The harness decodes the minter's step strictly. A signed-in check names a selector or a URL path,
// with the account page the host opens first, and decodes to exactly what was sent.
it("takes a signed-in check of a selector or a URL path, with its account page", () => {
  const decode = (signedIn: unknown) =>
    Schema.decodeUnknownEither(SignInStep)({ signedIn }, { onExcessProperty: "error" });
  for (const signedIn of [
    { selector: "#account-menu" },
    { urlPath: "/account" },
    { selector: "#account-menu", urlPath: "/account", openPath: "/account/profile?tab=1" },
  ])
    expect(decode(signedIn)).toEqual(Either.right({ signedIn }));
  expect(Either.isLeft(decode({ openPath: "/account" }))).toBe(true);
});

it("picks a code's choices by digit or word, case aside, and nothing for a part no choice or several name, or a choice named twice", () => {
  const grid = ["seven", "Three", "kite", "nine"];
  expect(choicePicks("7 3 kite", grid)).toEqual(["seven", "Three", "kite"]);
  expect(choicePicks("SEVEN three Kite", grid)).toEqual(["seven", "Three", "kite"]);
  expect(choicePicks("73kite", grid)).toEqual(["seven", "Three", "kite"]);
  expect(choicePicks("7 3 comet", grid)).toBeUndefined();
  expect(choicePicks("3 3 kite", grid)).toBeUndefined();
  expect(choicePicks("", grid)).toBeUndefined();
  expect(choicePicks("kite", ["kite", "Kite"])).toBeUndefined();
  expect(choicePicks("hot air balloon", ["hot air balloon", "kite"])).toBeUndefined();
});
