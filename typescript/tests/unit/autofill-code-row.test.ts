import { expect, it } from "vitest";
import { codeRowCode } from "../../src/destinations/autofill-page-code.js";

it("does not count a disabled sibling as a script-managed code box", () => {
  const input = (disabled = false) => ({
    tagName: "INPUT",
    type: "text",
    disabled,
    readOnly: false,
    maxLength: -1,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 10, height: 10 }),
    checkVisibility: () => true,
  });
  const first = input();
  const second = input();
  const disabled = input(true);
  Object.assign(first, { parentNode: { children: [first, disabled, second] } });
  const codeRow = (0, eval)(codeRowCode);
  expect(codeRow(first, true, 6)?.boxes).toEqual([first, second]);
});
