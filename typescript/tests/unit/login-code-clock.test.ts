import { Data, Effect } from "effect";
import { expect, it } from "vitest";
import type { InputAsker, InputRequest } from "../../src/runtime/input-request.js";
import type { AnsweredLoginFields } from "../../src/runtime/login-values.js";
import { makeLoginFieldAsk, type CodeChannel } from "../../src/runtime/login-field-asks.js";

class UnavailableField extends Data.TaggedError("UnavailableField")<{
  readonly operation: string;
}> {}

/** The prompt of the one code question the owner is asked, answered with `123456`. */
const codePrompt = async (notice?: string, instruction?: string, channel?: CodeChannel) => {
  const given: { current: AnsweredLoginFields } = { current: {} };
  const { ask } = makeLoginFieldAsk({
    broker: { register: () => Effect.void },
    unavailable: (operation) => new UnavailableField({ operation }),
    site: "example.test",
    given,
  });
  const requests: InputRequest[] = [];
  const asker: InputAsker = (request) =>
    Effect.sync(() => {
      requests.push(request);
      return { code: { type: "secret", value: "123456" } };
    });
  await Effect.runPromise(ask(asker, "code", notice, false, 0, undefined, instruction, false, channel));
  const [question] = requests[0]?.questions ?? [];
  return question?.prompt ?? "";
};

const clock = "Codes expire in a few minutes, so enter it as soon as it arrives.";

it("tells the owner a sent code expires in minutes, first and when asked again", async () => {
  expect(await codePrompt()).toBe(`Enter the sign-in code example.test sent you. ${clock}`);
  expect(await codePrompt("The site refused the last code.")).toBe(
    `The site refused the last code. Enter the newest sign-in code example.test sent you. ${clock}`,
  );
  expect(await codePrompt(undefined, "Call 1-800-555-0100 within 5 minutes.")).toBe(
    `example.test shows this on its sign-in screen: “Call 1-800-555-0100 within 5 minutes.” Follow it, then enter the code here. ${clock}`,
  );
});

it.each([
  [
    { kind: "text", destination: "(•••) •••-1234" },
    `Enter the sign-in code example.test texted to “(•••) •••-1234”. ${clock}`,
  ],
  [
    { kind: "text", destination: "ending in 9876" },
    `Enter the sign-in code example.test texted to the number ending in “9876”. ${clock}`,
  ],
  [{ kind: "text" }, `Enter the sign-in code example.test texted you. ${clock}`],
  [
    { kind: "email", destination: "a•••@example.com" },
    `Enter the sign-in code example.test emailed to “a•••@example.com”. ${clock}`,
  ],
  [
    { kind: "call", destination: "(•••) •••-4321" },
    `Enter the sign-in code example.test read out in a call to “(•••) •••-4321”. ${clock}`,
  ],
  [
    { kind: "authenticator" },
    "Enter the sign-in code your authenticator app shows for example.test. It changes about every 30 seconds, so enter the one it shows now.",
  ],
] as const)("names how the code came: %j", async (channel, prompt) => {
  expect(await codePrompt(undefined, undefined, channel)).toBe(prompt);
});

it("names how the newest code came when asked again", async () => {
  expect(
    await codePrompt("The site refused the last code.", undefined, {
      kind: "email",
      destination: "a•••@example.com",
    }),
  ).toBe(
    `The site refused the last code. Enter the newest sign-in code example.test emailed to “a•••@example.com”. ${clock}`,
  );
});

// The destination is page text: the question names it only as a masked destination, so a
// misread page can never put a whole phone number or email address in front of the owner.
it.each([
  ["an unmasked phone number", "text", "+1 555 010 0123"],
  ["an unmasked email address", "email", "jane.doe@example.com"],
  ["a run of five digits", "text", "•••-555-01234"],
  ["a run of five digits in an email", "email", "j•••12345@example.com"],
  ["a mask with no digit", "call", "(•••) •••-••••"],
  ["an email with too much of its name shown", "email", "jan•••e@example.com"],
  ["an email with one mask glyph", "email", "ja•@example.com"],
  ["an email with two at signs", "email", "j•••@x@example.com"],
  ["words beside a mask", "text", "mobile •••-1234"],
  ["one digit after ending in", "text", "ending in 4"],
] as const)("leaves out %s", async (_, kind, destination) => {
  const alone =
    kind === "email" ? "emailed you" : kind === "text" ? "texted you" : "read out in a call";
  expect(await codePrompt(undefined, undefined, { kind, destination })).toBe(
    `Enter the sign-in code example.test ${alone}. ${clock}`,
  );
});

it.each([
  [
    "the last two digits",
    { kind: "text", destination: "Ending in 34" },
    "texted to the number ending in “34”",
  ],
  [
    "curly quotes around it",
    { kind: "text", destination: "‘•••-•••-1234’" },
    "texted to “•••-•••-1234”",
  ],
  [
    "hidden digits as x",
    { kind: "call", destination: "XXX-XXX-1234" },
    "read out in a call to “XXX-XXX-1234”",
  ],
  [
    "a masked email",
    { kind: "email", destination: "j•••@example.com" },
    "emailed to “j•••@example.com”",
  ],
  [
    "a masked phone number",
    { kind: "text", destination: "+1 (•••) •••-1234" },
    "texted to “+1 (•••) •••-1234”",
  ],
] as const)("names %s", async (_, channel, sent) => {
  expect(await codePrompt(undefined, undefined, channel)).toBe(
    `Enter the sign-in code example.test ${sent}. ${clock}`,
  );
});

it("names a mask of up to 80 characters and leaves out a longer one", async () => {
  const mask = (length: number) => `${"•".repeat(length - 5)}-1234`;
  expect(await codePrompt(undefined, undefined, { kind: "text", destination: mask(80) })).toBe(
    `Enter the sign-in code example.test texted to “${mask(80)}”. ${clock}`,
  );
  expect(await codePrompt(undefined, undefined, { kind: "text", destination: mask(81) })).toBe(
    `Enter the sign-in code example.test texted you. ${clock}`,
  );
});
