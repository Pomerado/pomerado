import { expect, it } from "vitest";
import { matchState, pickRefusal } from "../../src/browser/index.js";

const states = ["California", "Colorado", "Connecticut", "Maine", "Massachusetts", "Michigan", "Mississippi"];

it("takes the state a full name names, never a look-alike listed before it", () => {
  expect(matchState("Massachusetts", states)).toEqual({ picked: true, label: "Massachusetts" });
  expect(matchState("Michigan", states)).toEqual({ picked: true, label: "Michigan" });
  expect(matchState("Colorado", states)).toEqual({ picked: true, label: "Colorado" });
});

it("reads a state's code and name as one place, either way round", () => {
  expect(matchState("MA", states)).toEqual({ picked: true, label: "Massachusetts" });
  expect(matchState("co", states)).toEqual({ picked: true, label: "Colorado" });
  expect(matchState("HI", ["Hawaiʻi", "Idaho"])).toEqual({ picked: true, label: "Hawaiʻi" });
  expect(matchState("Hawaiʻi", ["HI", "ID"])).toEqual({ picked: true, label: "HI" });
  expect(matchState("Michigan", ["MA", "ME", "MI", "MS"])).toEqual({ picked: true, label: "MI" });
});

it("reads a Canadian province by name or code, ignoring case, accents and punctuation", () => {
  const provinces = ["Ontario", "Québec", "Nova Scotia"];
  expect(matchState("quebec", provinces)).toEqual({ picked: true, label: "Québec" });
  expect(matchState("QC", provinces)).toEqual({ picked: true, label: "Québec" });
  expect(matchState("nova-scotia", provinces)).toEqual({ picked: true, label: "Nova Scotia" });
  expect(matchState("NL", ["Newfoundland & Labrador"])).toEqual({ picked: true, label: "Newfoundland & Labrador" });
  expect(matchState("N.Y.", ["New Jersey", "New York"])).toEqual({ picked: true, label: "New York" });
  expect(matchState("Washington, D.C.", ["Washington", "District of Columbia"])).toEqual({
    picked: true,
    label: "District of Columbia",
  });
});

it("refuses a value the site's list doesn't hold, with the list as choices, never the closest", () => {
  const unknown = matchState("Atlantis", states);
  expect(unknown).toEqual({ picked: false, reason: "option_missing", wanted: "Atlantis", available: states, matches: [] });
  expect(matchState("Michigan", ["Maine", "Massachusetts"])).toMatchObject({ picked: false, reason: "option_missing" });
  if (unknown.picked) throw new Error("expected a refusal");
  expect(pickRefusal(unknown, "state")).toMatchObject({ name: "InvalidInput", field: "state", available: states });
});
