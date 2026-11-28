import { expect, it } from "vitest";
import { matchOption } from "../../src/browser/index.js";

it("takes a label equal to the value, even when longer labels hold it", () => {
  expect(matchOption("6 Feet", ["6 Feet", "6 Feet (Pack of 2)"])).toEqual({ status: "matched", label: "6 Feet" });
  expect(matchOption("6 Feet", ["6 ft", "6 ft (2-Pack)"])).toEqual({ status: "matched", label: "6 ft" });
});

it("binds each number to its unit, before or after it, and needs each one in the option", () => {
  const labels = ["6 Feet", "6 Feet (Pack of 2)"];
  expect(matchOption("6 feet 2 pack", labels)).toEqual({ status: "matched", label: "6 Feet (Pack of 2)" });
  expect(matchOption("2 feet 6 pack", labels)).toEqual({ status: "missing", candidates: labels });
  expect(matchOption("78 Count", ["78 Count (Pack of 1)"])).toEqual({
    status: "matched",
    label: "78 Count (Pack of 1)",
  });
});

it("never takes a number bound to another unit", () => {
  const labels = ["1 ft (2-Pack)", "3.3 ft (2-Pack)", "6 ft (2-Pack)", "6 ft (5-Pack)"];
  expect(matchOption("5 ft", labels)).toEqual({ status: "missing", candidates: labels });
});
