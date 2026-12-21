import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { PickOutcome, pickChoices, pickRefusal } from "../../src/browser/picker.js";
import { closestFirst, rankChoices, type PickerChoice } from "../../src/browser/picker-rank.js";
import { foldChoiceText, rankByWords, spellingsOf } from "../../src/runtime/text.js";

const choice = (names: string | readonly string[], value = "", disabled = false): PickerChoice => {
  const list = typeof names === "string" ? [names] : names;
  return { names: list, value, disabled, key: `${list.join("|")}#${value}` };
};
const rank = (choices: readonly PickerChoice[], ...wanted: string[]) =>
  rankChoices(choices, wanted, foldChoiceText);
const stemRank = (choices: readonly PickerChoice[], ...wanted: string[]) =>
  rankChoices(choices, wanted, foldChoiceText, { stem: true });
const rankForms = (choices: readonly PickerChoice[], ...wanted: string[]) =>
  rankChoices(choices, wanted, foldChoiceText, { spellings: spellingsOf });
const rankLeading = (choices: readonly PickerChoice[], ...wanted: string[]) =>
  rankChoices(choices, wanted, foldChoiceText, { leading: true });
/** As a typeahead's results are ranked: listed by how well they match, with the value's other forms. */
const rankListed = (choices: readonly PickerChoice[], ...wanted: string[]) =>
  rankChoices(choices, wanted, foldChoiceText, { leading: true, listedFirst: true, spellings: spellingsOf });
/** An option as a picker reads a row of several lines: its first line and its whole text. */
const place = (...lines: string[]): PickerChoice => ({ names: [lines[0] ?? "", lines.join(" ")], lines, value: "", disabled: false, key: lines.join("|") });

describe("rankChoices", () => {
  test("a name as written beats one that matches only once case and spacing are ignored", () => {
    const choices = [choice("Basic"), choice("basic"), choice("Basic  plus")];
    expect(rank(choices, "basic")).toEqual({ status: "picked", index: 1, rank: "exact" });
    expect(rank(choices, "  Basic ")).toEqual({ status: "picked", index: 0, rank: "exact" });
    expect(rank(choices, "BASIC")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "normalized" });
    expect(rank(choices, "basic PLUS")).toEqual({ status: "picked", index: 2, rank: "normalized" });
  });

  test("accents and punctuation are folded only after exact and case matches", () => {
    const choices = [choice("Abacá"), choice("St. Louis"), choice("Joe’s Café")];
    expect(rank(choices, "abaca")).toEqual({ status: "picked", index: 0, rank: "folded" });
    expect(rank(choices, "St Louis")).toEqual({ status: "picked", index: 1, rank: "folded" });
    expect(rank(choices, "joes cafe")).toEqual({ status: "picked", index: 2, rank: "folded" });
  });

  test("a name beats a value at the same rank, and a value matches when no name does", () => {
    const choices = [choice("CA", "ca-code"), choice("California", "CA")];
    expect(rank(choices, "CA")).toEqual({ status: "picked", index: 0, rank: "exact" });
    expect(rank([choice("California", "CA")], "ca")).toEqual({ status: "picked", index: 0, rank: "normalized" });
  });

  test("whole words of a name match last, and a prefix never does", () => {
    const choices = [choice("Chicago O'Hare (ORD)"), choice("Chicago Midway (MDW)")];
    expect(rank(choices, "ORD")).toEqual({ status: "picked", index: 0, rank: "words" });
    expect(rank(choices, "Chicago")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rank(choices, "Chic")).toEqual({ status: "missing" });
  });

  test("with leading, a name whose text before its first comma is the value beats one holding it as a word", () => {
    const choices = [choice("New York, NY"), choice("York, UK"), choice("Yorkshire")];
    expect(rankLeading(choices, "York")).toEqual({ status: "picked", index: 1, rank: "leading" });
    expect(rankLeading(choices, "york")).toEqual({ status: "picked", index: 1, rank: "leading" });
    expect(rankLeading([choice("New York"), choice("York, UK")], "York")).toEqual({ status: "picked", index: 1, rank: "leading" });
    // Two leading parts that are the value still tie, and with none only whole words match.
    expect(rankLeading([choice("York, UK"), choice("York, PA")], "York")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "leading" });
    expect(rankLeading([choice("New York"), choice("York Minster")], "York")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    // A whole name still beats a leading part, and a leading part is never a prefix of a word.
    expect(rankLeading([choice("York, UK"), choice("York")], "York")).toEqual({ status: "picked", index: 1, rank: "exact" });
    expect(rankLeading([choice("Yorktown, VA")], "York")).toEqual({ status: "missing" });
    // The value may run to a later comma of the name.
    expect(rankLeading([choice("South Austin, TX"), choice("Austin, TX, USA")], "Austin, TX")).toEqual({ status: "picked", index: 1, rank: "leading" });
  });

  test("a value naming an option's first line, then some of its later lines' comma parts in order, matches as place", () => {
    const square = place("Example Square", "Main St, Exampleton, CA, US");
    const hotel = place("The Sample Hotel - Example Square, Sample Collection", "524 Sample St, Exampleton, CA, US");
    const monument = place("Sample Monument", "Example Square, Exampleton, CA");
    const value = "Example Square, Exampleton, CA";
    expect(rankLeading([square, hotel, monument], value)).toEqual({ status: "picked", index: 0, rank: "place" });
    // Rows that only hold the place's name elsewhere stay loose, and two such places tie.
    expect(rankLeading([hotel, monument], value)).toEqual({ status: "picked", index: 1, rank: "words" });
    expect(rankLeading([square, place("Example Square", "Second St, Exampleton, CA, US")], value)).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "place" });
    // Its later parts must be the option's, in the option's order.
    expect(rankLeading([square], "Example Square, CA, Exampleton")).not.toMatchObject({ rank: "place" });
    expect(rankLeading([square], "Example Square, Otherton, CA")).not.toMatchObject({ rank: "place" });
    // A leading "The" makes no other name in the later parts either.
    expect(rankLeading([place("Example Hall", "The Strand, Exampleton, UK")], "Example Hall, The Strand, UK")).toEqual({ status: "picked", index: 0, rank: "place" });
  });

  test("in a list ranked by match, a clean match on an option's first line alone is withdrawn when an enabled row listed before it names the place", () => {
    // A landmark the site lists first, and a business of the same name further down.
    const rows = [
      place("The Example Tower", "20 Sample Ave, Example City Metro, NY"),
      place("Sample Cafe Example Tower Store", "35 Sample Ave, Example City, NY"),
      place("The Sample Hotel", "4 Main St, Example City, NY"),
      place("Example Tower Co.", "60 Sample St, Example City, NY"),
      place("Example Tower", "350 Sample Rd #14a, Example City, NY"),
    ];
    expect(rankListed(rows, "Example Tower, Example City, NY")).toEqual({ status: "ambiguous", indexes: [0, 1, 3, 4], rank: "words" });
    expect(rankListed(rows, "Example Tower")).toEqual({ status: "ambiguous", indexes: [0, 1, 3, 4], rank: "words" });
    // A row's text as a refusal lists it, its lines joined with commas, picks it as written, and a
    // leading "The" makes no other name.
    expect(rankListed(rows, "Example Tower, 350 Sample Rd #14a, Example City, NY")).toEqual({ status: "picked", index: 4, rank: "exact" });
    expect(rankListed(rows.slice(0, 1), "Example Tower")).toEqual({ status: "picked", index: 0, rank: "folded" });
    const terminals = [place("Terminal 2 Parking", "Example Airport, Example City, CA, US"), place("Terminal 2", "Example Airport, Example City, CA, US")];
    expect(rankListed(terminals, "Terminal 2")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed(terminals, "Terminal 2, Example Airport, Example City, CA, US")).toEqual({ status: "picked", index: 1, rank: "exact" });
    const square = place("Example Square", "Main St, Exampleton, CA, US");
    const hotel = place("The Sample Hotel - Example Square, Sample Collection", "524 Sample St, Exampleton, CA, US");
    expect(rankListed([hotel, square], "Example Square, Exampleton, CA")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    // The same name written another way is withdrawn alike, and a first row that is the place keeps it.
    expect(rankListed([hotel, square], "Example Sq")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed([square, hotel], "Example Sq")).toEqual({ status: "picked", index: 0, rank: "alike" });
    // A place whose second line begins with its town is named by its first line alone too, unless
    // the value is its whole text.
    const town = place("Example Square", "Exampleton, CA, US");
    expect(rankListed([hotel, town], "Example Square, Exampleton, CA")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed([hotel, town], "Example Sq, Exampleton, CA")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    // Its parts are read from the value as written, as its other written forms lose their commas.
    expect(rankListed([hotel, town], "Example Square, Exampleton, California")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed([hotel, town], "Example Square, Exampleton, CA, US")).toEqual({ status: "picked", index: 1, rank: "exact" });
    expect(rankListed([rows[0] ?? town, place("Example Tower", "Example City, NY, US")], "Example Tower, Example City, NY")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed([rows[0] ?? town, place("Example Tower", "Example City, NY, US")], "Example Tower, Example City, New York")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    // A value is an option's whole text, and so picks it, with or without a leading "The", also
    // among other spellings.
    const tower = [place("Example Tower Hotel", "1 Sample St, Example City, NY, US"), place("The Example Tower", "20 Sample Ave, Example City Metro, NY")];
    expect(rankListed(tower, "Example Tower, 20 Sample Ave, Example City Metro, NY")).toEqual({ status: "picked", index: 1, rank: "folded" });
    expect(rankListed(tower, "Example Tower, NY")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    // An earlier row withdraws it only when it also holds the value's later parts, in any written form.
    expect(rankListed(tower, "Example Tower, Example City Metro, NY")).toEqual({ status: "picked", index: 1, rank: "place" });
    expect(rankListed([place("New York", "NY, USA"), place("York", "PA, USA")], "York, PA")).toEqual({ status: "picked", index: 1, rank: "leading" });
    const art = [place("Example Museum of Art", "15 3rd St, Example City, CA, US"), place("Example Museum", "15 Third St, Example City, CA, USA")];
    expect(rankListed(art, "Example Museum, 15 Third St, Example City, CA")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed(art, "Example Museum, 15 Third Street, Example City, CA")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed([hotel, town], "Example Square, Exampleton, CA, US", "Example Square")).toEqual({ status: "picked", index: 1, rank: "exact" });
    // A first row that is the place keeps its clean pick.
    const museum = [place("Example Museum", "15 Third St, Example City, CA, USA"), place("Example Museum of Art", "15 3rd St, Example City, CA, US")];
    expect(rankListed(museum, "Example Museum, 15 Third St, Example City, CA")).toEqual({ status: "picked", index: 0, rank: "leading" });
    // Rows of one line, a greyed-out earlier row, or a list in a fixed order, as a dropdown's, withdraw nothing.
    expect(rankListed([place("Example Tower Co."), place("Example Tower")], "Example Tower")).toEqual({ status: "picked", index: 1, rank: "exact" });
    const greyed = { ...place("Example Tower Co.", "60 Sample St, Example City, NY"), disabled: true };
    expect(rankListed([greyed, place("Example Tower", "350 Sample Rd #14a, Example City, NY")], "Example Tower")).toEqual({ status: "picked", index: 1, rank: "exact" });
    expect(rankLeading([place("X-Small", "Out of stock"), place("Small", "In stock")], "Small")).toEqual({ status: "picked", index: 1, rank: "exact" });
  });

  test("without leading, options that hold the value as a word or before a comma tie as before", () => {
    expect(rank([choice("New York"), choice("York, UK")], "York")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rank([choice("Springfield, IL"), choice("West Springfield, MA")], "Springfield")).toEqual({
      status: "ambiguous",
      indexes: [0, 1],
      rank: "words",
    });
    expect(rank([choice("Smith, John"), choice("Jane Smith")], "Smith")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rank([choice("New York, NY"), choice("York, UK")], "York").status).toBe("ambiguous");
  });

  test("a comma between two digits never ends a leading part", () => {
    // 1,000 miles has no leading part, so 1 matches both options only as a whole word.
    expect(rankLeading([choice("1 adult"), choice("1,000 miles")], "1")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankLeading([choice("1,000 miles")], "1")).toEqual({ status: "picked", index: 0, rank: "words" });
    // The first comma that is not between digits still ends it.
    expect(rankLeading([choice("1,000 miles, economy"), choice("1,000 points")], "1,000 miles")).toEqual({
      status: "picked",
      index: 0,
      rank: "leading",
    });
  });

  test("any spelling of the value may match, but two spellings naming two options tie", () => {
    const choices = [choice("California", "CA"), choice("Canada", "CAN")];
    expect(rank(choices, "Calif.", "California")).toEqual({ status: "picked", index: 0, rank: "exact" });
    expect(rank(choices, "California", "Canada")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "exact" });
  });

  test("any of an option's names matches, such as a title or a table cell", () => {
    const row = choice(["C-101 Acme Insurance Group Boston", "C-101", "Acme Insurance Group", "Boston"], "C-101");
    expect(rank([row], "Acme Insurance Group")).toEqual({ status: "picked", index: 0, rank: "exact" });
    expect(rank([choice(["Acme Insur…", "Acme Insurance Group"])], "acme insurance group")).toMatchObject({ status: "picked" });
  });

  test("copies of one option count once and a disabled copy is skipped; a disabled best match is reported", () => {
    const copy = choice("Oslo", "osl");
    expect(rank([{ ...copy, disabled: true }, copy], "Oslo")).toEqual({ status: "picked", index: 1, rank: "exact" });
    // A looser enabled match never replaces a disabled exact one.
    expect(rank([choice("Oslo", "", true), choice("Oslo Airport")], "Oslo")).toEqual({ status: "disabled", index: 0, rank: "exact" });
  });

  test("two options with one label and different values are ambiguous", () => {
    expect(rank([choice("John Smith", "17"), choice("John Smith", "42")], "John Smith")).toEqual({
      status: "ambiguous",
      indexes: [0, 1],
      rank: "exact",
    });
  });

  test("a name made of the same words with its parts in another order matches after whole words", () => {
    const stations = [choice("Harbor Street Station, Example City"), choice("Pier Road Station, Example City")];
    expect(rank(stations, "Example City Harbor Street Station")).toEqual({ status: "picked", index: 0, rank: "allWords" });
    // The parts may be split by the value's own comma or dash instead of the name's.
    expect(rank([choice("Example City Harbor Street Station")], "Harbor Street Station - Example City")).toEqual({
      status: "picked",
      index: 0,
      rank: "allWords",
    });
    // Numbers in the same order as the value's still match.
    expect(rank([choice("Exampleville, 12 Main St 62701")], "12 Main St 62701 Exampleville")).toEqual({
      status: "picked",
      index: 0,
      rank: "allWords",
    });
    // A name holding the value as written, or as whole words in order, still wins.
    expect(rank([choice("Harbor Street, Example City"), choice("Example City Harbor Street Station")], "Example City Harbor Street")).toEqual({
      status: "picked",
      index: 1,
      rank: "words",
    });
    // Two options at that rank tie.
    expect(rank([choice("Harbor Street, Example City", "1"), choice("Harbor Street, Example City", "2")], "Example City Harbor Street")).toEqual({
      status: "ambiguous",
      indexes: [0, 1],
      rank: "allWords",
    });
  });

  test("a name with words the value lacks, or the same words in another order within one part, is refused", () => {
    // Extra words: the value's entity may be missing from the list, so a name that merely holds
    // every word is a different place, store or address.
    expect(rankForms([choice("Example Harbor 5th Avenue Mall")], "Example 5th Avenue")).toEqual({ status: "missing" });
    expect(rankForms([choice("Exampleton Airport Oregon")], "Exampleton OR")).toEqual({ status: "missing" });
    expect(rankForms([choice("Exampleville Station Massachusetts")], "Exampleville, MA")).toEqual({ status: "missing" });
    expect(rankForms([choice("Example Street Station")], "St Example")).toEqual({ status: "missing" });
    expect(rankForms([choice("Gate 12 Level 3")], "Gate 3 12")).toEqual({ status: "missing" });
    expect(rank([choice("Example City, WA - Harbor Street Station (EXC)")], "Example City Harbor Street")).toEqual({ status: "missing" });
    // The same words reordered inside one part name something else.
    expect(rankForms([choice("Floor 12 Room 3")], "Room 12 Floor 3")).toEqual({ status: "missing" });
    expect(rankForms([choice("Example Fort TX")], "Fort Example TX")).toEqual({ status: "missing" });
    expect(rankForms([choice("Example Fort")], "Fort Example")).toEqual({ status: "missing" });
    // Parts in another order never put the value's numbers in another order.
    expect(rankForms([choice("Level 12, Gate 3")], "Gate 3 Level 12")).toEqual({ status: "missing" });
  });

  test("a name written with other spacing, hyphens or dashes between its letters and numbers is the same name", () => {
    const models = [choice("Zorb-150"), choice("Zorb-250"), choice("AB-C"), choice("AB")];
    expect(rank(models, "Zorb150")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rank(models, "ABC")).toEqual({ status: "picked", index: 2, rank: "alike" });
    expect(rank([choice("Zorb150"), choice("Zorb250")], "ZORB–150")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rank([choice("Zorb 2.5L"), choice("Zorb 3.5L")], "zorb 2.5 l")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rank([choice("Zorb 90's Edition")], "Zorb 90s Edition")).toEqual({ status: "picked", index: 0, rank: "alike" });
    // A match through the value's other written forms, found as before, still wins.
    expect(rankForms([choice("Fifth Zorb Malls"), choice("5thZorb Mall")], "5th Zorb Mall")).toEqual({ status: "picked", index: 0, rank: "alike" });
  });

  test("a name holding the value written with other spacing, hyphens or dashes, word edge to word edge, matches as whole words", () => {
    const styles = [choice("AB-C Sport 4D"), choice("AB Sport 4D"), choice("BC Sport 4D")];
    expect(rank(styles, "ABC")).toEqual({ status: "picked", index: 0, rank: "words" });
    const cabs = [choice("Zorb-150 Lux Crew Cab"), choice("Zorb-150 Base Crew Cab")];
    expect(rank(cabs, "Zorb150 Lux")).toEqual({ status: "picked", index: 0, rank: "words" });
    expect(rank([choice("Zorb 2.5 S Sedan"), choice("Zorb 2.5 SV Sedan")], "2.5S")).toEqual({ status: "picked", index: 0, rank: "words" });
  });

  test("names read without their spacing still tie, keep numbers and symbols apart, and join only whole words", () => {
    // Several names that hold the value tie, so none is picked.
    expect(rank([choice("AB-C Sedan"), choice("AB C Coupe")], "ABC")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rank([choice("Zorb-150"), choice("Zorb 150 ")], "Zorb150")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "alike" });
    // Two digits stay apart, a decimal point and a minus sign stay, and other symbols stay.
    expect(rank([choice("11/2")], "1/12")).toEqual({ status: "missing" });
    expect(rank([choice("29-59")], "2959")).toEqual({ status: "missing" });
    expect(rank([choice("15 L")], "1.5 L")).toEqual({ status: "missing" });
    expect(rank([choice(".5mm Lead")], "5 mm")).toEqual({ status: "missing" });
    expect(rank([choice("Level -2")], "Level2")).toEqual({ status: "missing" });
    expect(rank([choice("A&B Sedan"), choice("A/B Coupe"), choice("A+B")], "AB")).toEqual({ status: "missing" });
    // Only whole words join, in any script.
    expect(rank([choice("Pencil Case")], "Pen")).toEqual({ status: "missing" });
    expect(rank([choice("Pen\u{20000}cil")], "Pen")).toEqual({ status: "missing" });
    expect(rank([choice("Sportback 4D")], "Sport")).toEqual({ status: "missing" });
    expect(rank([choice("XAB-C Sedan")], "ABC")).toEqual({ status: "missing" });
    // A match found as before stays the only one at its rank.
    expect(rank([choice("Zorb-150"), choice("Zorb150")], "Zorb 150")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rank([choice("AB C Sedan"), choice("ABC Coupe")], "AB C")).toEqual({ status: "picked", index: 0, rank: "words" });
    // A typeahead's earlier option naming the value read so ties with a later match, as written.
    const listed = [place("Zorb 150 Hotel", "Exampleton, CA"), place("Zorb 150", "Sampleton, TX")];
    expect(rankListed(listed, "Zorb 150")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
    expect(rankListed(listed, "Zorb150")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "words" });
  });

  test("a Korean, Chinese, Japanese or Thai word inside a compound name matches after whole words, numbers whole", () => {
    expect(rank([choice("남성컷 (30분)"), choice("여성컷"), choice("펌")], "컷")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "compound" });
    const gels = [choice("손젤제거"), choice("자석젤"), choice("손젤(컬러만)")];
    expect(rank(gels, "젤 제거")).toEqual({ status: "picked", index: 0, rank: "compound" });
    expect(rank(gels, "젤제거")).toEqual({ status: "picked", index: 0, rank: "compound" });
    expect(rank([choice("中杯"), choice("超大杯"), choice("大杯")], "大杯")).toEqual({ status: "picked", index: 2, rank: "exact" });
    expect(rank([choice("12인세트")], "2인")).toEqual({ status: "missing" });
    expect(rank([choice("1-2세"), choice("3-4세")], "12세")).toEqual({ status: "missing" });
    expect(rank([choice("2+1 행사"), choice("단품")], "1+1 행사")).toEqual({ status: "missing" });
    expect(rank([choice("쌀 2.5kg"), choice("쌀 10kg")], "쌀 5kg")).toEqual({ status: "missing" });
    expect(rank([choice("テント 2〜3人用"), choice("テント 4∼5人用")], "テント 3人用")).toEqual({ status: "missing" });
    expect(rank([choice("M码"), choice("XL码")], "L码")).toEqual({ status: "missing" });
    const districts = [choice("서울특별시 강남구 역삼동"), choice("서울특별시 강남구 삼성동")];
    expect(rank(districts, "서울 강남구")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "compound" });
    expect(rankChoices(districts, ["서울 강남구"], foldChoiceText, { searched: true })).toEqual({ status: "picked", index: 0, rank: "searched" });
    expect(rankChoices([choice("서울 마포구"), ...districts], ["서울 강남구"], foldChoiceText, { searched: true })).toEqual({
      status: "ambiguous",
      indexes: [1, 2],
      rank: "compound",
    });
    expect(rank([choice("สีชมพู"), choice("น้ำส้มคั้น")], "ส้ม")).toEqual({ status: "picked", index: 1, rank: "compound" });
    expect(rank([choice("Bayside")], "Bay")).toEqual({ status: "missing" });
  });

  test("an empty or blank value matches nothing", () => {
    expect(rank([choice("Anything"), choice("")], "")).toEqual({ status: "missing" });
    expect(rank([choice("Anything")], "   ")).toEqual({ status: "missing" });
  });
});

describe("rankChoices other written forms", () => {
  test("an option naming an ordinal in words beats one merely holding every word as given", () => {
    const stores = [choice("Example Fifth Avenue"), choice("Example Harbor 5th Avenue Mall")];
    expect(rankForms(stores, "Example 5th Avenue")).toEqual({ status: "picked", index: 0, rank: "normalized" });
    expect(rankForms([choice("Example 3rd Street"), choice("Example Third Street Annex")], "Example Third St")).toEqual({
      status: "picked",
      index: 0,
      rank: "normalized",
    });
  });

  test("a street, avenue or saint written short or in full matches the other", () => {
    const stations = [choice("Harbor Street Station, Example City"), choice("Pier Road Station, Example City")];
    expect(rank(stations, "Example City Harbor St Station")).toEqual({ status: "missing" });
    expect(rankForms(stations, "Example City Harbor St Station")).toEqual({ status: "picked", index: 0, rank: "allWords" });
    expect(rankForms([choice("North Example Avenue"), choice("Lakeside Drive")], "Example Ave")).toEqual({
      status: "picked",
      index: 0,
      rank: "words",
    });
    expect(rankForms([choice("St. Example"), choice("Exampletown")], "Saint Example")).toEqual({ status: "picked", index: 0, rank: "folded" });
    expect(rankForms([choice("St-Mary"), choice("Maryville")], "Saint Mary")).toEqual({ status: "picked", index: 0, rank: "folded" });
  });

  test("a name whose whole parts hold the value's words, written short or with parts interleaved, matches last", () => {
    expect(rankForms([choice("Example Hall, 1 Harbor Plz, Example City, CA")], "Example Hall, 1 Harbor Plaza")).toEqual({
      status: "picked",
      index: 0,
      rank: "anyOrder",
    });
    const stations = [choice("Transit - Lakeside Station, 12 Main St, Example City, CA"), choice("Transit - Lakeside Station, 40 Pier Rd")];
    expect(rankForms(stations, "Lakeside Transit Station, Example City, CA")).toEqual({ status: "picked", index: 0, rank: "anyOrder" });
    expect(rankForms(stations, "Lakeside Transit Station")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "anyOrder" });
    // Only the name's word is ever the short one, only in Latin letters, and a part matched only
    // through short forms, or by a short word that is no short form, never counts.
    expect(rankForms([choice("123 Oakwood St, Example City")], "123 Oak St")).toEqual({ status: "missing" });
    expect(rankForms([choice("Exampleville Ukraine")], "Exampleville UK")).toEqual({ status: "missing" });
    expect(rankForms([choice("上海 站")], "上海虹桥 站")).toEqual({ status: "missing" });
    expect(rankForms([choice("Exampleville, UK")], "Exampleville, Ukraine")).toEqual({ status: "missing" });
    expect(rankForms([choice("Example County Rd")], "Example Country Road")).toEqual({ status: "missing" });
  });

  test("international, center, mount, fort and and written short or as a sign match", () => {
    expect(rankForms([choice("Harbor City Intl (HCX)"), choice("Harbor City Regional (HCR)")], "Harbor City International")).toEqual({
      status: "picked",
      index: 0,
      rank: "words",
    });
    expect(rankForms([choice("HCX, Harbor City Intl")], "Harbor City International HCX")).toEqual({
      status: "picked",
      index: 0,
      rank: "allWords",
    });
    expect(rankForms([choice("Example Ctr")], "Example Center")).toMatchObject({ status: "picked" });
    expect(rankForms([choice("Mt Example")], "Mount Example")).toMatchObject({ status: "picked" });
    expect(rankForms([choice("Fort Example")], "Ft Example")).toMatchObject({ status: "picked" });
    expect(rankForms([choice("Pages & Prints"), choice("Pages Plus")], "Pages and Prints")).toEqual({
      status: "picked",
      index: 0,
      rank: "normalized",
    });
  });

  test("a state's or district's code and name match where a place ends the value", () => {
    const cities = [choice("Exampleton, California"), choice("Exampleton, Example Country")];
    expect(rank(cities, "Exampleton CA")).toEqual({ status: "missing" });
    expect(rankForms(cities, "Exampleton CA")).toEqual({ status: "picked", index: 0, rank: "folded" });
    const towns = [choice("Exampleville, Illinois, USA"), choice("Exampleville, Missouri, USA")];
    expect(rankForms(towns, "Exampleville IL")).toEqual({ status: "picked", index: 0, rank: "words" });
    expect(rankForms([choice("Example City, Oregon"), choice("Example City, Ohio")], "Example City, OR")).toEqual({
      status: "picked",
      index: 0,
      rank: "folded",
    });
    expect(rankForms([choice("Example Hub - Ontario - Canada"), choice("Example Hub - Quebec - Canada")], "Example Hub ON")).toEqual({
      status: "picked",
      index: 0,
      rank: "words",
    });
  });

  test("a place's other form matches as words only after the value's other words, ending the name or one of its parts", () => {
    // A lone place's code is a common word, so it never matches a name merely holding that word.
    expect(rankForms([choice("Turn on")], "Ontario")).toEqual({ status: "missing" });
    expect(rankForms([choice("Yes or no")], "Oregon")).toEqual({ status: "missing" });
    expect(rankForms([choice("Sign in")], "Indiana")).toEqual({ status: "missing" });
    expect(rankForms([choice("Contact me")], "Maine")).toEqual({ status: "missing" });
    expect(rankForms([choice("Example DC Hub")], "Washington DC")).toEqual({ status: "missing" });
    // After other words, the place's form must end the name or one of its parts.
    expect(rankForms([choice("Example City or Town")], "Example City, Oregon")).toEqual({ status: "missing" });
    // A lone place still matches a whole name.
    expect(rankForms([choice("ON"), choice("QC")], "Ontario")).toEqual({ status: "picked", index: 0, rank: "normalized" });
    expect(rankForms([choice("Central Station, Washington, D.C."), choice("Central Station, Example City")], "Central Station DC")).toEqual({
      status: "picked",
      index: 0,
      rank: "folded",
    });
    expect(rankForms([choice("Example Plaza, New York, NY")], "Example Plaza New York")).toMatchObject({ status: "picked" });
  });

  test("a spelling as given still decides at its rank, and an option's value never matches another form", () => {
    // The value as given matches one option as whole words; the code's other forms never add a tie.
    expect(rankForms([choice("Example Airport, Washington DC"), choice("Example DC Annex")], "Washington DC")).toEqual({
      status: "picked",
      index: 0,
      rank: "words",
    });
    expect(rankForms([choice("Example", "illinois")], "IL")).toEqual({ status: "missing" });
  });
});

describe("spellingsOf", () => {
  test("lists the value first, then each other written form", () => {
    expect(spellingsOf("Example 5th Ave")).toEqual(["Example 5th Ave", "example 5th avenue", "example fifth ave", "example fifth avenue"]);
    expect(spellingsOf("Main St")).toEqual(["Main St", "main street", "main saint"]);
    expect(spellingsOf("")).toEqual([]);
  });

  test("reads a Roman numeral as its number, either way", () => {
    expect(rankForms([choice("StarCraft"), choice("StarCraft 2")], "StarCraft II")).toMatchObject({ status: "picked", index: 1 });
    expect(rankForms([choice("Rocky"), choice("Rocky IV")], "Rocky 4")).toMatchObject({ status: "picked", index: 1 });
    // A lone I, V or X, and XX, also stand for letters or sizes, so they stay as written.
    expect(spellingsOf("X-Large")).toEqual(["X-Large"]);
  });

  test("reads a state code only where a place ends the value, before a postal code or country at most", () => {
    expect(spellingsOf("Exampleville IL 62701")).toContain("exampleville illinois 62701");
    expect(spellingsOf("Example City ON M5V 2T6")).toContain("example city ontario m5v 2t6");
    expect(spellingsOf("Pizza in Exampleville")).toEqual(["Pizza in Exampleville"]);
    // With places after words only, a lone place keeps its own form; with never, any place does.
    expect(spellingsOf("Ontario", { places: "after-words" })).toEqual(["Ontario"]);
    expect(spellingsOf("Washington DC", { places: "after-words" })).toEqual(["Washington DC"]);
    expect(spellingsOf("Example Hub ON", { places: "after-words" })).toContain("example hub ontario");
    expect(spellingsOf("Example Hub ON", { places: "never" })).toEqual(["Example Hub ON"]);
    expect(spellingsOf("Washington DC")).toContain("washington d c");
  });

  test("lists at most 32 forms, keeping the later words' forms, where a place's code falls", () => {
    const forms = spellingsOf("1st 2nd 3rd 4th 5th 6th St");
    expect(forms).toHaveLength(32);
    // The first words keep the value's own form; every form of the last words is tried.
    expect(forms.slice(1).every((form) => form.startsWith("1st 2nd "))).toBe(true);
    expect(forms.slice(0, 6)).toEqual([
      "1st 2nd 3rd 4th 5th 6th St",
      "1st 2nd 3rd 4th 5th 6th street",
      "1st 2nd 3rd 4th 5th 6th saint",
      "1st 2nd 3rd 4th 5th sixth st",
      "1st 2nd 3rd 4th 5th sixth street",
      "1st 2nd 3rd 4th 5th sixth saint",
    ]);
    expect(spellingsOf("Example Plaza 1st 2nd 3rd 4th 5th 6th Exampleville IL")).toContain(
      "example plaza 1st 2nd 3rd 4th 5th 6th exampleville illinois",
    );
  });
});

describe("closestFirst", () => {
  test("puts the labels closest to the query first and keeps the given order among equals", () => {
    const labels = ["Alpha Mall", "Beta Plaza", "Gamma Center", "Example Fifth Plaza", "Delta Park"];
    expect(closestFirst(labels, "Example Fifth", rankByWords)[0]).toBe("Example Fifth Plaza");
    expect(closestFirst(labels, "", rankByWords)).toEqual(labels);
    expect(closestFirst(["B", "A"], "zzz", () => [0, 0])).toEqual(["B", "A"]);
  });

  test("puts a label alike but for a numeral or word ending next after one as written", () => {
    const games = ["Dota 2", "StarCraft 2"];
    expect(closestFirst(games, "StarCraft II", rankByWords)).toEqual(["StarCraft 2", "Dota 2"]);
    const trades = ["Plumbing", "Roofing", "Roofers"];
    expect(closestFirst(trades, "roofers", rankByWords)).toEqual(["Roofers", "Roofing", "Plumbing"]);
  });
});

describe("rankChoices word stems", () => {
  const dentistry = [
    choice("Dentistry"),
    choice("Example Dentistry"),
    choice("Sample Dentistry"),
    choice("Demo Dentistry"),
    choice("Placeholder Dentistry (Test Annex)"),
  ];

  test("without the stem option, as on a write, nothing matches by stem", () => {
    expect(rank([choice("Count")], "County")).toEqual({ status: "missing" });
    expect(rank(dentistry, "Dentist")).toEqual({ status: "missing" });
    expect(rankChoices(dentistry, ["Dentist"], foldChoiceText, { stem: false })).toEqual({ status: "missing" });
    // A read that asks for stems takes it, since Count is the whole start of County.
    expect(stemRank([choice("Count")], "County")).toEqual({ status: "picked", index: 0, rank: "stem" });
  });

  test("a word picks the one option whose word it begins, or that begins it", () => {
    expect(stemRank(dentistry, "Dentist")).toEqual({ status: "picked", index: 0, rank: "stem" });
    expect(stemRank([choice("Podiatry"), choice("Pediatrician")], "Pediatric")).toEqual({ status: "picked", index: 1, rank: "stem" });
    // A singular and its plural are the same name, before any stem.
    expect(stemRank([choice("Dentist"), choice("Dental")], "Dentists")).toEqual({ status: "picked", index: 0, rank: "alike" });
  });

  test("every word of the name must pair, in order", () => {
    expect(stemRank(dentistry, "Sample Dentist")).toEqual({ status: "picked", index: 2, rank: "stem" });
    expect(stemRank([choice("Sports Dentistry")], "Dentist")).toEqual({ status: "missing" });
    expect(stemRank([choice("Dentistry Sample")], "Sample Dentist")).toEqual({ status: "missing" });
  });

  test("two options that pair equally tie", () => {
    expect(stemRank([choice("Dentistry"), choice("Dentistries"), choice("Example Dentistry")], "Dentist")).toEqual({
      status: "ambiguous",
      indexes: [0, 1],
      rank: "stem",
    });
  });

  test("a match as written, by whole name or by whole word, outranks a stem", () => {
    expect(stemRank([choice("Dentistry"), choice("Dentist")], "Dentist")).toEqual({ status: "picked", index: 1, rank: "exact" });
    expect(stemRank([choice("Dentistry"), choice("dentist")], "Dentist")).toEqual({ status: "picked", index: 1, rank: "normalized" });
    expect(stemRank([choice("Obstetrics"), choice("Obstetrician & Gynecologist")], "Obstetrician")).toEqual({
      status: "picked",
      index: 1,
      rank: "words",
    });
  });

  test("words that only share a start, or a start under five letters, never pair", () => {
    expect(stemRank([choice("Employer")], "Employee")).toEqual({ status: "missing" });
    expect(stemRank([choice("Premier")], "Premium")).toEqual({ status: "missing" });
    expect(stemRank([choice("Country")], "County")).toEqual({ status: "missing" });
    expect(stemRank([choice("Physics")], "Physical")).toEqual({ status: "missing" });
    expect(stemRank([choice("Physics")], "Physician")).toEqual({ status: "missing" });
    expect(stemRank([choice("Generic")], "General")).toEqual({ status: "missing" });
    expect(stemRank([choice("Cardiology")], "Cardiologist")).toEqual({ status: "missing" });
    expect(stemRank([choice("Christy")], "Christian")).toEqual({ status: "missing" });
    expect(stemRank([choice("Adamson")], "Adam")).toEqual({ status: "missing" });
    expect(stemRank([choice("Ukraine"), choice("United Kingdom")], "UK")).toEqual({ status: "missing" });
    expect(stemRank([choice("Dental Hygienist")], "Dentist")).toEqual({ status: "missing" });
    expect(stemRank([choice("Dental")], "Dentist")).toEqual({ status: "missing" });
  });

  test("a word with a digit, or with letters outside Latin, only pairs with itself", () => {
    expect(stemRank([choice("Suite 12345")], "Suite 1234")).toEqual({ status: "missing" });
    expect(stemRank([choice("Москвичка")], "Москвич")).toEqual({ status: "missing" });
  });

  test("a stem never matches an option's value", () => {
    expect(stemRank([choice("General", "dentistry")], "Dentist")).toEqual({ status: "missing" });
  });

  test("a pick by stem decodes and reports its rank", () => {
    const pick = { picked: true, kind: "typeahead", label: "Dentistry", value: "", rank: "stem", refills: 0 };
    expect(Schema.decodeUnknownSync(PickOutcome)(pick)).toEqual(pick);
  });

  test("a disabled stem match is reported, not replaced", () => {
    expect(stemRank([choice("Dentistry", "", true)], "Dentist")).toEqual({ status: "disabled", index: 0, rank: "stem" });
  });

  test("with no word that begins another, a word's er or ing form pairs", () => {
    expect(stemRank([choice("Plumbing"), choice("Roofing")], "Roofers")).toEqual({ status: "picked", index: 1, rank: "stem" });
    // A word the value begins still decides first.
    expect(stemRank([choice("Roofers"), choice("Roofstyle")], "Roofs")).toEqual({ status: "picked", index: 1, rank: "stem" });
    // Only an er form and an ing form pair, never a word and another plus er.
    expect(stemRank([choice("Corner")], "corn")).toEqual({ status: "missing" });
    expect(stemRank([choice("Peter")], "pets")).toEqual({ status: "missing" });
  });
});

describe("rankChoices same name written another way", () => {
  const rankAll = (choices: readonly PickerChoice[], ...wanted: string[]) =>
    rankChoices(choices, wanted, foldChoiceText, { leading: true, spellings: spellingsOf });

  test("a word written short either way, a singular or plural, or a hyphen or slash for a space is the same name", () => {
    expect(rankAll([choice("Union Square")], "Union Sq")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("Union Sq")], "Union Square")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("Example Blvd")], "Example Boulevard")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("Union Square, Exampleton, IL, US")], "Union Sq")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("29 59 Example Ave")], "29-59 Example Ave")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("29/59 Example Ave")], "29 59 Example Ave")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("Banana Bread"), choice("Bananas")], "banana")).toEqual({ status: "picked", index: 1, rank: "alike" });
    expect(rankAll([choice("Example Berries")], "example berry")).toEqual({ status: "picked", index: 0, rank: "alike" });
    // A dropped apostrophe already folds away.
    expect(rankAll([choice("Joe's Pizza")], "joes pizza")).toEqual({ status: "picked", index: 0, rank: "folded" });
    // A stronger rank still wins.
    expect(rankAll([choice("Union Square, Exampleton"), choice("Union Sq")], "Union Sq")).toEqual({ status: "picked", index: 1, rank: "exact" });
  });

  test("a plural adds es only after s, x, z, ch, sh or o, and a mark that ends a word stays part of it", () => {
    expect(rankAll([choice("Example Buses")], "example bus")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("Example Boxes")], "example box")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankAll([choice("Blue Green")], "Blue/Green")).toEqual({ status: "picked", index: 0, rank: "alike" });
    // A name plus s reads as its plural, so Adam is Adams written another way.
    expect(rankAll([choice("Adams")], "Adam")).toEqual({ status: "picked", index: 0, rank: "alike" });
    for (const [name, value] of [
      ["Planes", "Plan"],
      ["Times Square", "Tim Square"],
      ["Jones", "Jon"],
      ["Rates", "Rat"],
    ] as const)
      expect(rankAll([choice(name)], value)).toEqual({ status: "missing" });
    // A mark that ends a word is part of it, so such a word holds the value only as a looser match.
    for (const [name, value] of [
      ["C#", "C"],
      ["1%", "1"],
      ["(C#)", "C"],
      ["Milk (1%)", "Milk 1"],
    ] as const)
      expect(rankAll([choice(name)], value)).toEqual({ status: "picked", index: 0, rank: "words" });
    // Brackets, quotes, a mark before a word, a standalone mark, and a comma or colon before a space split words.
    for (const [name, value] of [
      ["Joe's Pizza (Downtown)", "Joe's Pizza Downtown"],
      ["(317) 555-1234", "317 555 1234"],
      ["Apt #B", "Apt B"],
      ['"The Grill"', "The Grill"],
      ["Room 1, 2", "Room 1 2"],
      ["Pizza: Downtown", "Pizza Downtown"],
      ["Rock & Roll", "Rock Roll"],
    ] as const)
      expect(rankAll([choice(name)], value)).toEqual({ status: "picked", index: 0, rank: "alike" });
  });

  test("a short word with known other forms stands only for them", () => {
    for (const [names, value] of [
      [["Jackson, Missouri", "Jackson, Tennessee"], "Jackson, MS"],
      [["Columbia, MS", "Columbia, SC"], "Columbia, Missouri"],
      [["Fargo, Nevada"], "Fargo, ND"],
      [["Union Station"], "Union St"],
    ] as const)
      expect(rankAll(names.map((name) => choice(name)), value)).toEqual({ status: "missing" });
    expect(rankAll([choice("Example Boulevard")], "Example Blvd")).toEqual({ status: "picked", index: 0, rank: "alike" });
  });

  test("a word with a vowel is no short form away from a unit's number, and a name that pairs only through short forms never matches", () => {
    for (const [name, value] of [
      ["Ukraine", "UK"],
      ["UK", "Ukraine"],
      ["Exampleville Ukraine", "Exampleville UK"],
      ["123 Oakwood St, Example City", "123 Oak St"],
      ["Starbucks Market", "Star Market"],
      ["Square", "Sq"],
      ["Example Bananabread", "Example Banana"],
    ] as const)
      expect(rankAll([choice(name)], value)).toEqual({ status: "missing" });
    // A site's word with a vowel written short stays the looser match it was.
    expect(rankAll([choice("123 Oak St")], "123 Oakwood St")).toEqual({ status: "picked", index: 0, rank: "anyOrder" });
    // A number's own decimal mark is no separator, so 1.5 is not the same name as 1 5.
    expect(rankAll([choice("Example 1 5")], "Example 1.5")).toEqual({ status: "picked", index: 0, rank: "words" });
    // Two names written alike tie.
    expect(rankAll([choice("Union Square"), choice("Union Squares")], "Union Sq")).toEqual({ status: "ambiguous", indexes: [0, 1], rank: "alike" });
    expect(rankAll([choice("Example Square"), choice("Example Sq, Exampleton")], "Example Sq")).toEqual({
      status: "picked",
      index: 1,
      rank: "leading",
    });
  });

  test("an address keeps its name when the site writes a unit's word short or adds the ZIP+4", () => {
    // As a typeahead lists its results: the address written short with its ZIP+4 first.
    const listed = [
      "1 Harbor Bldg Exampleton, CA 94110-1234, US",
      "Exampleton Harbor Terminal (Harbor Building Gate E) 1 Example Quay, Exampleton, CA, US",
      "Harbor Building 301 Trade Ctr, Exampleton, CA, US",
    ];
    expect(rankListed(listed.map((name) => choice(name)), "1 Harbor Building, Exampleton, CA 94110")).toEqual({ status: "picked", index: 0, rank: "alike" });
    expect(rankListed([place("1 Harbor Bldg", "Exampleton, CA 94110-1234, US")], "1 Harbor Building, Exampleton, CA 94110")).toEqual({ status: "picked", index: 0, rank: "alike" });
    for (const [name, value] of [
      ["151 Example St Exampleton, CA 94103-1234, US", "151 Example St, Exampleton, CA 94103"],
      ["151 Example St, Exampleton, CA 94103, US", "151 Example St, Exampleton, CA 94103-1234"],
      ["100 Example St Suite 200, Exampleton, IL 62701", "100 Example St Ste 200, Exampleton, IL 62701"],
      ["100 Example St Ste 200, Exampleton, IL 62701-1234", "100 Example St Suite 200, Exampleton, IL 62701"],
      ["100 Example St Floor 3, Exampleton, IL 62701", "100 Example St Fl 3, Exampleton, IL 62701"],
      ["100 Example St Fl 3, Exampleton, IL 62701", "100 Example St Floor 3, Exampleton, IL 62701"],
      ["100 Example St Apartment 4B, Exampleton, IL 62701", "100 Example St Apt 4B, Exampleton, IL 62701"],
      ["100 Example St Apt 4B, Exampleton, IL 62701", "100 Example St Apartment 4B, Exampleton, IL 62701"],
    ] as const)
      expect(rankAll([choice(name)], value), `${name} | ${value}`).toEqual({ status: "picked", index: 0, rank: "alike" });
  });

  test("a short word with a vowel pairs only before a unit's number, with its vowels first or last, never as the other's start, and two ZIP+4s never pair", () => {
    for (const [name, value] of [
      ["151 Example St, Exampleton, CA 94103-9999", "151 Example St, Exampleton, CA 94103-1234"],
      ["100 Example State Park", "100 Example Ste Park"],
      ["100 Example St Aptos 4", "100 Example St Apt 4"],
      ["Exampleton, Floor 33101", "Exampleton, FL 33101"],
    ] as const)
      expect(rankAll([choice(name)], value), `${name} | ${value}`).toEqual({ status: "missing" });
    // A vowel inside the short word, or in a two-letter one, keeps it a looser match, even before a number.
    for (const [name, value] of [
      ["100 NE 3rd Ave", "100 Northwest 3rd Ave"],
      ["Room 5", "Restroom 5"],
      ["Main 3", "Mountain 3"],
      ["Sat 10", "Saint 10"],
      ["Via 3", "Vista 3"],
      ["Rue 3", "Route 3"],
    ] as const)
      expect(rankAll([choice(name)], value), `${name} | ${value}`).toEqual({ status: "picked", index: 0, rank: "anyOrder" });
    expect(rankAll([choice("100 NE 3rd Ave"), choice("100 NW 3rd Ave")], "100 Northwest 3rd Ave")).toEqual({ status: "picked", index: 1, rank: "alike" });
  });
});

describe("rankChoices searched results", () => {
  const searched = (choices: readonly PickerChoice[], ...wanted: string[]) =>
    rankChoices(choices, wanted, foldChoiceText, { leading: true, spellings: spellingsOf, searched: true });

  test("with searched, the site's first result that shares a word with the value ranks searched once no rank matches", () => {
    expect(searched([choice("Organic Bananas"), choice("Example Bread")], "banana")).toEqual({ status: "picked", index: 0, rank: "searched" });
    expect(searched([choice("Mower Blade 21 in"), choice("Garden Hose")], "lawn mower")).toEqual({ status: "picked", index: 0, rank: "searched" });
    // The first enabled result, and only it: one sharing no word is never taken.
    expect(searched([choice("Mower Blade", "", true), choice("Example Mower")], "lawn mower")).toEqual({ status: "picked", index: 1, rank: "searched" });
    expect(searched([choice("Garden Hose"), choice("Lawn Edger")], "lawn mower")).toEqual({ status: "missing" });
    expect(searched([choice("21 Piece Tool Set")], "21 in mower")).toEqual({ status: "missing" });
    // A word shared only as written short is no shared word.
    expect(searched([choice("Stanford Deli")], "123 Main St")).toEqual({ status: "missing" });
    expect(searched([choice("Durham Clinic")], "Dr Lee")).toEqual({ status: "missing" });
    // Without the option nothing ranks searched, and any other rank comes first.
    expect(rankChoices([choice("Organic Bananas")], ["banana"], foldChoiceText)).toEqual({ status: "missing" });
    expect(searched([choice("Organic Bananas"), choice("Banana Bread")], "bread")).toEqual({ status: "picked", index: 1, rank: "words" });
  });
});

describe("pickChoices", () => {
  test("offers a loose refusal's matches first, then the rest, each by its text, at most 50", () => {
    const refusal = {
      picked: false,
      reason: "option_unclear",
      wanted: "Example Square",
      available: ["Example Square Market", "The Sample Hotel - Example Square", ...Array.from({ length: 60 }, (_, at) => `Place ${at}`)],
      matches: ["The Sample Hotel - Example Square"],
    } as const;
    const { options } = pickChoices(refusal);
    expect(options.slice(0, 2)).toEqual([
      { value: "The Sample Hotel - Example Square", label: "The Sample Hotel - Example Square" },
      { value: "Example Square Market", label: "Example Square Market" },
    ]);
    expect(options).toHaveLength(50);
  });
});

describe("rankChoices extra words", () => {
  const extraRank = (choices: readonly PickerChoice[], ...wanted: string[]) =>
    rankChoices(choices, wanted, foldChoiceText, { extraWords: true });

  test("with extraWords, a name holding every word of the value in any order, plurals included, matches last", () => {
    const results = [choice("Red Seedless Grapes"), choice("Green Seedless Grapes")];
    // Without the option, a name with a word the value lacks between its words matches nothing.
    expect(rank(results, "green grapes")).toEqual({ status: "missing" });
    expect(stemRank(results, "green grapes")).toEqual({ status: "missing" });
    expect(extraRank(results, "green grapes")).toEqual({ status: "picked", index: 1, rank: "extraWords" });
    expect(extraRank([choice("Grapes, Green Seedless")], "green grape")).toEqual({ status: "picked", index: 0, rank: "extraWords" });
    expect(extraRank([...results, choice("Organic Seedless Green Grape")], "green grapes")).toEqual({
      status: "ambiguous",
      indexes: [1, 2],
      rank: "extraWords",
    });
    // A stronger rank still wins, and the pick decodes with its rank.
    expect(extraRank([...results, choice("Green Grapes")], "green grapes")).toEqual({ status: "picked", index: 2, rank: "normalized" });
    const pick = { picked: true, kind: "typeahead", label: "Green Seedless Grapes", value: "", rank: "extraWords", refills: 0 };
    expect(Schema.decodeUnknownSync(PickOutcome)(pick)).toEqual(pick);
  });

  test("with extraWords, words pair only as written or singular and plural, and a value with a number gets no such match", () => {
    expect(extraRank([choice("Simply Lemonade")], "lemon")).toEqual({ status: "missing" });
    expect(extraRank([choice("Large Brown Eggs")], "brown egg")).toEqual({ status: "picked", index: 0, rank: "extraWords" });
    expect(extraRank([choice("Organic Strawberries")], "strawberry")).toEqual({ status: "picked", index: 0, rank: "extraWords" });
    expect(extraRank([choice("Green Seedless Grapes 1.5 lb")], "1 lb green grapes")).toEqual({ status: "missing" });
  });
});

describe("pickRefusal", () => {
  test("a missing value names the field and lists what the picker offered", () => {
    const refusal = pickRefusal(
      { reason: "option_missing", wanted: "Atlantis", available: ["Chile", "China"], matches: [] },
      "country",
    );
    expect(refusal).toMatchObject({
      name: "InvalidInput",
      field: "country",
      available: ["Chile", "China"],
      kind: "option_missing",
    });
    expect(refusal.message).toContain('"Atlantis"');
  });

  test("an ambiguous value lists the options that tie as the choices", () => {
    const refusal = pickRefusal(
      { reason: "option_ambiguous", wanted: "Acme", available: ["Acme A", "Acme B", "Other"], matches: ["Acme A", "Acme B"] },
      "customer",
    );
    expect(refusal).toMatchObject({ field: "customer", available: ["Acme A", "Acme B"], kind: "option_ambiguous" });
  });
});

describe("PickOutcome", () => {
  const picked = { picked: true, kind: "select", label: "Springfield", value: "spf-il", rank: "exact", refills: 0 } as const;

  test("keeps the options that tied when tie first took the first of them", () => {
    const tied = { ...picked, tied: ["Springfield [spf-il]", "Springfield [spf-mo]"] };
    expect(Schema.decodeUnknownSync(PickOutcome)(tied)).toEqual(tied);
  });

  test("still decodes a pick with no tie and a refusal as before", () => {
    expect(Schema.decodeUnknownSync(PickOutcome)(picked)).toEqual(picked);
    const refused = { picked: false, reason: "option_ambiguous", wanted: "Springfield", available: ["Springfield", "Shelbyville"], matches: ["Springfield [spf-il]", "Springfield [spf-mo]"] };
    expect(Schema.decodeUnknownSync(PickOutcome)(refused)).toEqual(refused);
  });
});
