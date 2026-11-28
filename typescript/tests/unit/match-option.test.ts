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

it("reads two-word units, inch marks, signs, fractions and pack of N, and lists several matches", () => {
  expect(matchOption("12 fl oz", ["12 Fl Oz (Pack of 12)", "16 Fl Oz (Pack of 12)"])).toEqual({
    status: "matched",
    label: "12 Fl Oz (Pack of 12)",
  });
  expect(matchOption("6″", ["6 in", "6 ft"])).toEqual({ status: "matched", label: "6 in" });
  expect(matchOption("6''", ["6'", "8'"])).toEqual({ status: "missing", candidates: ["6'", "8'"] });
  expect(matchOption("2 in", ["½ in", "1 in"])).toEqual({ status: "missing", candidates: ["½ in", "1 in"] });
  expect(matchOption("-1.00", ["+1.00", "+1.25"])).toEqual({ status: "missing", candidates: ["+1.00", "+1.25"] });
  expect(matchOption("Size 8, 2 pack", ["Size 8 (Pack of 2)", "Size 2 (Pack of 8)"])).toEqual({
    status: "matched",
    label: "Size 8 (Pack of 2)",
  });
  expect(matchOption("6 ft", ["6 ft (2-Pack)", "6 ft (5-Pack)"])).toEqual({
    status: "ambiguous",
    candidates: ["6 ft (2-Pack)", "6 ft (5-Pack)"],
  });
});
