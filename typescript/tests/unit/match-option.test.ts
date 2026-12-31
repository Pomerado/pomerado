import { expect, it } from "vitest";
import { matchEquivalentOptions, matchOption } from "../../src/browser/index.js";

it("keeps all complete filter labels without guessing an alias or dropping a requested descriptor", () => {
  const labels = ["River Stone", "River-Stone", "RiverStone", "River", "RiverStone Matte", "River-Stone Dark Matte"];
  const options = { aliases: [["River Stone", "River"]], descriptorWords: ["matte"] };
  expect(matchOption("River Stone", labels, options)).toEqual({ status: "ambiguous", candidates: labels.slice(0, 5) });
  expect(matchEquivalentOptions("River Stone", labels)).toEqual(labels.slice(0, 3));
  expect(matchEquivalentOptions("River Stone", labels, options)).toEqual(labels.slice(0, 5));
  expect(matchOption("River Stone Matte", labels, options)).toEqual({ status: "matched", label: "RiverStone Matte" });
  expect(matchOption("River Stone Matte", ["River Stone", "River Stone Matte Dark"], options)).toEqual({
    status: "missing",
    candidates: ["River Stone", "River Stone Matte Dark"],
  });
  const codes = ["R1020X", "R-1020-X", "R 1020 X", "R -1020X", "R10-20X", "R10.20X"];
  expect(matchEquivalentOptions("R1020X", codes)).toEqual(["R1020X", "R 1020 X"]);
  expect(matchEquivalentOptions("R1020X", codes, { aliases: [["R1020X", "R-1020-X"]] })).toEqual(codes.slice(0, 3));
});

it.each([
  ["Zone 10°C", "Zone10°C", ["Zone-10°C", "Zone -10°C", "Zone−10°C", "Zone+10°C"]],
  ["Depth 2.5 m", "Depth2.5m", ["Depth-2.5m", "Depth -2.5 m", "Depth-25m"]],
  ["Depth .5 m", "Depth.5m", ["Depth-.5m", "Depth -.5 m", "Depth–.5m", "Depth−.5m", "Depth+.5m"]],
  ["Depth-.5 m", "Depth -.5m", ["Depth.5m", "Depth+.5m"]],
  ["Depth ,5 m", "Depth,5m", ["Depth-,5m", "Depth -,5 m", "Depth+,5m"]],
])("keeps the sign in alternatives to %s", (value, matching, distinct) => {
  const labels = [matching, ...distinct];
  expect(matchEquivalentOptions(value, labels)).toEqual([matching]);
  expect(matchOption(value, labels, {})).toEqual({ status: "matched", label: matching });
});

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

it("reads a size's bare numbers in the one unit the labels give them, and a unit written once for each number", () => {
  const labels = ['3"x3"', '3"x3" (Pack of 2)'];
  for (const value of ["3x3", "3 x 3", "3x3 in", '3"x3"', "3 in x 3 in"]) {
    expect(matchOption(value, labels)).toEqual({ status: "matched", label: '3"x3"' });
  }
  expect(matchOption("3x3", ['3"x3"', "3'x3'"])).toEqual({ status: "ambiguous", candidates: ['3"x3"', "3'x3'"] });
});

it("takes a label that differs only in spacing when nothing else matches, and lists several", () => {
  expect(matchOption("16 oz cold brew", ["16oz COLDBREW", "24oz COLDBREW"])).toEqual({
    status: "matched",
    label: "16oz COLDBREW",
  });
  expect(matchOption("Oat Milk", ["OatMilk", "OATMILK", "Whole Milk"])).toEqual({
    status: "ambiguous",
    candidates: ["OatMilk", "OATMILK"],
  });
  expect(matchOption("29 59", ["2959"])).toEqual({ status: "missing", candidates: ["2959"] });
});

it("matches the value's words in any order, with & read as and, w/ as with and symbols dropped, when nothing else matches", () => {
  const labels = ["Original Macaroni & Cheese™", "Spicy Macaroni & Cheese", "Macaroni Salad"];
  expect(matchOption("cheese and macaroni, original", labels)).toEqual({ status: "matched", label: labels[0] });
  expect(matchOption("macaroni and cheese", labels)).toEqual({ status: "ambiguous", candidates: labels.slice(0, 2) });
  expect(matchOption("macaroni and peas", labels)).toEqual({ status: "missing", candidates: labels });
  expect(matchOption("burger with cheese", ["Burger w/ Cheese", "Burger w/o Cheese"])).toEqual({
    status: "matched",
    label: "Burger w/ Cheese",
  });
  expect(matchOption("burger w/o cheese", ["Burger with Cheese", "Burger without Cheese"])).toEqual({
    status: "matched",
    label: "Burger without Cheese",
  });
  expect(matchOption("with ice", ["w/out ice"])).toEqual({ status: "missing", candidates: ["w/out ice"] });
});

it("reads a label without the price it shows when no one label matches and the value names no price", () => {
  const labels = ["Cheese +$0.50", "Extra Cheese (+$0.75)", "Cheese Sauce + $1", "Vegan Cheese $1.00"];
  expect(matchOption("cheese", labels)).toEqual({ status: "matched", label: "Cheese +$0.50" });
  expect(matchOption("cheese", ["Cheese", "Cheese +$0.50"])).toEqual({ status: "matched", label: "Cheese" });
  expect(matchOption("cheese + $1", labels)).toEqual({ status: "matched", label: "Cheese Sauce + $1" });
});

it("lists a label whose words the value all holds beside a label that holds the value's words, never alone", () => {
  const labels = ["Example™", "Example Market Express"];
  expect(matchOption("example market", labels)).toEqual({ status: "ambiguous", candidates: labels });
  expect(matchOption("cola zero 12 oz", ["Cola Zero", "Cola Zero 12 oz Can", "Cola Zero 20 oz Bottle"])).toEqual({
    status: "matched",
    label: "Cola Zero 12 oz Can",
  });
  expect(matchOption("no onions", ["Onions", "Pickles"])).toEqual({ status: "missing", candidates: ["Onions", "Pickles"] });
});
