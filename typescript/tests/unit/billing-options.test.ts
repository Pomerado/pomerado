import { describe, expect, it } from "vitest";
import {
  billingOptionPick,
  type ListedOption,
  pickOption,
} from "../../src/destinations/billing-options.js";
import type { BillingSlot } from "../../src/destinations/payment-frames.js";

const option = (value: string, label: string, disabled = false): ListedOption => ({
  value,
  label,
  disabled,
});

/** A country list as checkouts show it: a prompt, then each country by its code and English name. */
const countries = [
  option("", "Select a country"),
  ...[
    ["US", "United States"],
    ["CA", "Canada"],
    ["GB", "United Kingdom"],
    ["GE", "Georgia"],
    ["DE", "Germany"],
    ["FR", "France"],
    ["IN", "India"],
    ["MX", "Mexico"],
    ["KN", "Saint Kitts and Nevis"],
    ["CI", "Cote d'Ivoire"],
  ].map(([value = "", label = ""]) => option(value, label)),
];
/** The same countries by a number of the site's own, as a list that keys them its own way does. */
const numbered = countries.map((country, place) =>
  place === 0 ? country : option(String(100 + place), country.label),
);
/** A US state list: each state by its postal code and name. */
const states = [
  option("", "State"),
  ...[
    ["AL", "Alabama"],
    ["CA", "California"],
    ["GA", "Georgia"],
    ["IN", "Indiana"],
    ["NY", "New York"],
    ["NC", "North Carolina"],
    ["TX", "Texas"],
    ["WA", "Washington"],
  ].map(([value = "", label = ""]) => option(value, label)),
];

const details = (held: { readonly [Slot in BillingSlot]?: string }) => (slot: BillingSlot) =>
  held[slot];
/** A pick, by default for a step that set the payer's country first, as most forms ask it. */
const pick = (
  slot: BillingSlot,
  held: { readonly [Slot in BillingSlot]?: string },
  countrySet = true,
) => {
  const picked = billingOptionPick(slot, details(held), countrySet);
  if (picked === undefined) throw new Error(`${slot} takes no option`);
  return picked;
};
const at = (options: readonly ListedOption[], value: string) =>
  options.findIndex((candidate) => candidate.value === value);

describe("a billing select's option", () => {
  it("chooses a country by its code, by its name, or by its code's English name", () => {
    expect(pickOption(countries, pick("billing_country", { billing_country: "US" }))).toEqual({
      at: at(countries, "US"),
    });
    expect(
      pickOption(numbered, pick("billing_country_name", { billing_country_name: "united states " })),
    ).toEqual({ at: 1 });
    // A list that keys countries its own way still takes a code, by its English name.
    expect(pickOption(numbered, pick("billing_country", { billing_country: "ge" }))).toEqual({
      at: at(countries, "GE"),
    });
    // "St." and "&", a curly apostrophe and an accent read as the list spells them.
    expect(pickOption(countries, pick("billing_country_name", { billing_country_name: "St. Kitts & Nevis" }))).toEqual({
      at: at(countries, "KN"),
    });
    expect(pickOption(numbered, pick("billing_country", { billing_country: "CI" }))).toEqual({
      at: at(countries, "CI"),
    });
  });

  it("refuses a country that no option or options of two values name", () => {
    expect(pickOption(countries, pick("billing_country", { billing_country: "JP" }))).toEqual({
      refusal: "unmatched",
    });
    const twice = [...countries, option("268", "Georgia")];
    expect(pickOption(twice, pick("billing_country", { billing_country: "GE" }))).toEqual({
      refusal: "ambiguous",
    });
    // A country a list repeats at its top, by the same value, is one choice: the first.
    const repeated = [countries[0], option("US", "United States"), ...countries.slice(1)].flatMap(
      (listed) => (listed === undefined ? [] : [listed]),
    );
    expect(pickOption(repeated, pick("billing_country", { billing_country: "US" }))).toEqual({ at: 1 });
    // A disabled or hidden option is no choice, and neither is a prompt with no value.
    const closed = countries.map((listed) => (listed.value === "US" ? { ...listed, disabled: true } : listed));
    expect(pickOption(closed, pick("billing_country", { billing_country: "US" }))).toEqual({
      refusal: "unmatched",
    });
  });

  it("never takes a country from a state list, nor a state from a country list", () => {
    // Georgia the country is no US state, and Canada's code is California's.
    expect(
      pickOption(states, pick("billing_country", { billing_country: "GE", billing_country_name: "Georgia" })),
    ).toEqual({ refusal: "not_country_list" });
    expect(pickOption(states, pick("billing_country", { billing_country: "CA" }))).toEqual({
      refusal: "not_country_list",
    });
    for (const region of ["Georgia", "CA", "IN"])
      expect(
        pickOption(countries, pick("billing_region", { billing_country: "US", billing_region: region })),
      ).toEqual({ refusal: "not_region_list" });
    // Georgia tells neither kind of list, so a short state list that holds it is still one.
    const southern = [option("AL", "Alabama"), option("FL", "Florida"), option("GA", "Georgia")];
    expect(
      pickOption(southern, pick("billing_region", { billing_country: "US", billing_region: "GA" })),
    ).toEqual({ at: 2 });
    expect(
      pickOption(southern, pick("billing_country", { billing_country: "GE", billing_country_name: "Georgia" })),
    ).toEqual({ refusal: "not_country_list" });
    // The state itself, by its code or name, among the states.
    expect(
      pickOption(states, pick("billing_region", { billing_country: "US", billing_region: "Georgia" })),
    ).toEqual({ at: at(states, "GA") });
    expect(pickOption(states, pick("billing_region", { billing_country: "US", billing_region: "CA" }))).toEqual({
      at: at(states, "CA"),
    });
  });

  it("tells a region list whose own codes are often country codes from a country list", () => {
    // Provinces keyed by two-letter codes, two in three of them also countries' codes.
    const provinces = [
      ["AG", "Agrigento"],
      ["AL", "Alessandria"],
      ["AN", "Ancona"],
      ["BA", "Bari"],
      ["BG", "Bergamo"],
      ["BO", "Bologna"],
      ["CA", "Cagliari"],
      ["FI", "Firenze"],
      ["GE", "Genova"],
      ["MI", "Milano"],
      ["NA", "Napoli"],
      ["PA", "Palermo"],
      ["RM", "Roma"],
      ["TO", "Torino"],
      ["VE", "Venezia"],
    ].map(([value = "", label = ""]) => option(value, label));
    expect(
      pickOption(provinces, pick("billing_region", { billing_country: "IT", billing_region: "Milano" })),
    ).toEqual({ at: at(provinces, "MI") });
    expect(pickOption(provinces, pick("billing_country", { billing_country: "CA" }))).toEqual({
      refusal: "not_country_list",
    });
    // A country list in another language still is one by its values, once it is long enough.
    const foreign = [
      option("", "Pays"),
      ...["US", "CA", "GB", "DE", "FR", "ES", "IT", "JP", "CN", "BR", "MX", "IN", "AU", "NL", "BE", "CH", "AT", "SE", "NO", "DK"].map(
        (code) => option(code, `pays ${code.toLowerCase()}`),
      ),
    ];
    expect(pickOption(foreign, pick("billing_country", { billing_country: "FR" }))).toEqual({
      at: at(foreign, "FR"),
    });
    // A short one is neither: a region named by such a code never takes a country there.
    expect(pickOption(foreign.slice(0, 10), pick("billing_country", { billing_country: "FR" }))).toEqual({
      refusal: "not_country_list",
    });
    expect(
      pickOption(foreign.slice(0, 10), pick("billing_region", { billing_country: "DE", billing_region: "BE" })),
    ).toEqual({ refusal: "not_region_list" });
  });

  it("maps a US or Canadian region between its code and its name, and no other country's", () => {
    const named = states.map((state) => (state.value === "" ? state : option(state.label, state.label)));
    const codes = states.map((state) => (state.value === "" ? state : option(state.value, state.value)));
    expect(pickOption(named, pick("billing_region", { billing_country: "US", billing_region: "NY" }))).toEqual({
      at: at(states, "NY"),
    });
    expect(
      pickOption(codes, pick("billing_region", { billing_country: "us", billing_region: "new york" })),
    ).toEqual({ at: at(states, "NY") });
    const provinces = [option("Ontario", "Ontario"), option("Quebec", "Québec"), option("Alberta", "Alberta")];
    expect(pickOption(provinces, pick("billing_region", { billing_country: "CA", billing_region: "QC" }))).toEqual({
      at: 1,
    });
    // Another country's region, or one with no country, never goes into a US list.
    expect(pickOption(named, pick("billing_region", { billing_country: "GB", billing_region: "NY" }))).toEqual({
      refusal: "not_region_list",
    });
    expect(pickOption(named, pick("billing_region", { billing_region: "NY" }))).toEqual({
      refusal: "not_region_list",
    });
    // A US or Canadian region the country's table doesn't hold is never matched as held.
    expect(pickOption(codes, pick("billing_region", { billing_country: "US", billing_region: "ON" }))).toEqual({
      refusal: "unmatched",
    });
  });

  it("takes a region only from its own country's list, since countries share region codes", () => {
    const usStates = [
      option("", "State"),
      ...[
        ["MI", "Michigan"],
        ["MP", "Northern Mariana Islands"],
        ["NY", "New York"],
        ["PA", "Pennsylvania"],
        ["TX", "Texas"],
        ["WA", "Washington"],
      ].map(([value = "", label = ""]) => option(value, label)),
    ];
    const canadian = [
      option("", "Province"),
      ...[
        ["NT", "Northwest Territories"],
        ["ON", "Ontario"],
        ["QC", "Quebec"],
      ].map(([value = "", label = ""]) => option(value, label)),
    ];
    // Western Australia, Pará, Milan, Madhya Pradesh and Australia's Northern Territory share
    // their codes with US states and a Canadian territory.
    for (const [list, billing_country, billing_region] of [
      [usStates, "AU", "WA"],
      [usStates, "BR", "PA"],
      [usStates, "IT", "MI"],
      [usStates, "IN", "MP"],
      [canadian, "AU", "NT"],
      [usStates, "AU", "Western Australia"],
    ] as const)
      expect(pickOption(list, pick("billing_region", { billing_country, billing_region }))).toEqual({
        refusal: "not_region_list",
      });
    // A US payer never takes a state from another country's list.
    const australian = [
      option("", "State"),
      ...[
        ["NSW", "New South Wales"],
        ["NT", "Northern Territory"],
        ["QLD", "Queensland"],
        ["VIC", "Victoria"],
        ["WA", "Western Australia"],
      ].map(([value = "", label = ""]) => option(value, label)),
    ];
    expect(
      pickOption(australian, pick("billing_region", { billing_country: "US", billing_region: "WA" })),
    ).toEqual({ refusal: "not_region_list" });
    // Abroad, only a full name matches a full name: never a code, the payer's or the option's.
    expect(
      pickOption(australian, pick("billing_region", { billing_country: "AU", billing_region: "western australia" })),
    ).toEqual({ at: at(australian, "WA") });
    for (const region of ["WA", "N.T.", "QLD"])
      expect(
        pickOption(australian, pick("billing_region", { billing_country: "AU", billing_region: region })),
      ).toEqual({ refusal: "unmatched" });
    const coded = australian.map((state) => (state.value === "" ? state : option(state.value, state.value)));
    expect(pickOption(coded, pick("billing_region", { billing_country: "AU", billing_region: "wa" }))).toEqual({
      refusal: "unmatched",
    });
    // A list of US states and Canadian provinces together still takes either country's own.
    const both = [...usStates, ...canadian.slice(1)];
    expect(pickOption(both, pick("billing_region", { billing_country: "CA", billing_region: "NT" }))).toEqual({
      at: at(both, "NT"),
    });
    expect(pickOption(both, pick("billing_region", { billing_country: "US", billing_region: "wa" }))).toEqual({
      at: at(both, "WA"),
    });
  });

  it("refuses a region abroad when the step set no country, as countries share region names", () => {
    const belgian = [
      option("", "Province"),
      ...["Antwerpen", "Limburg", "Luik", "Namen"].map((name) => option(name.toUpperCase(), name)),
    ];
    const dutch = [
      option("", "Provincie"),
      ...["Gelderland", "Limburg", "Noord-Holland", "Utrecht"].map((name) =>
        option(name.toUpperCase(), name),
      ),
    ];
    // Limburg is a Dutch and a Belgian province: a step that set no country can't tell whose
    // list this is.
    for (const list of [belgian, dutch])
      expect(
        pickOption(list, pick("billing_region", { billing_country: "NL", billing_region: "Limburg" }, false)),
      ).toEqual({ refusal: "not_region_list" });
    expect(
      pickOption(dutch, pick("billing_region", { billing_country: "NL", billing_region: "Limburg" })),
    ).toEqual({ at: at(dutch, "LIMBURG") });
    // A US or Canadian region needs no country field: only their own list takes it.
    expect(
      pickOption(states, pick("billing_region", { billing_country: "US", billing_region: "NY" }, false)),
    ).toEqual({ at: at(states, "NY") });
  });

  it("matches a US or Canadian region by the other names checkouts and payers give it", () => {
    // A list keyed by numbers of its own, labelled as Magento labels them.
    const labelled = [
      option("", "Please select a region, state or province."),
      ...[
        "District of Columbia",
        "Virgin Islands",
        "Virginia",
        "Washington",
        "West Virginia",
      ].map((label, place) => option(String(60 + place), label)),
    ];
    const value = (label: string) => labelled.find((listed) => listed.label === label)?.value ?? "";
    for (const [region, label] of [
      ["VI", "Virgin Islands"],
      ["U.S. Virgin Islands", "Virgin Islands"],
      ["virgin islands", "Virgin Islands"],
      ["Washington, D.C.", "District of Columbia"],
      ["washington dc", "District of Columbia"],
      ["Washington", "Washington"],
      ["VA", "Virginia"],
    ] as const)
      expect(
        pickOption(labelled, pick("billing_region", { billing_country: "US", billing_region: region })),
      ).toEqual({ at: at(labelled, value(label)) });
    // And by the code, in a list that labels them its own way.
    const coded = [option("DC", "Washington DC"), option("VI", "US Virgin Islands"), option("WA", "Washington")];
    expect(
      pickOption(coded, pick("billing_region", { billing_country: "US", billing_region: "District of Columbia" })),
    ).toEqual({ at: 0 });
    const canadian = [option("NL", "Newfoundland and Labrador"), option("ON", "Ontario"), option("YT", "Yukon")];
    expect(
      pickOption(canadian, pick("billing_region", { billing_country: "CA", billing_region: "Newfoundland" })),
    ).toEqual({ at: 0 });
    expect(
      pickOption(canadian, pick("billing_region", { billing_country: "CA", billing_region: "Yukon Territory" })),
    ).toEqual({ at: 2 });
  });

  it("chooses a postal code as held, in any list", () => {
    const codes = [option("", "ZIP"), option("94110", "94110"), option("10001", "10001")];
    expect(pickOption(codes, pick("billing_postal_code", { billing_postal_code: " 10001 " }))).toEqual({ at: 2 });
    expect(pickOption(codes, pick("billing_postal_code", { billing_postal_code: "60601" }))).toEqual({
      refusal: "unmatched",
    });
  });

  it("finds each one alone in a full list of countries, and of US states and territories", () => {
    const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
    const codes = `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN
      BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK
      DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS
      GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP
      KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS
      MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS
      PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC
      TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE
      YT ZA ZM ZW`.split(/\s+/u);
    const world = [
      option("", "Country"),
      ...codes.map((code) => option(code, names.of(code) ?? code)),
    ];
    const byNumber = world.map((country, place) =>
      place === 0 ? country : option(String(place), country.label),
    );
    for (const code of codes) {
      expect(pickOption(world, pick("billing_country", { billing_country: code }))).toEqual({
        at: at(world, code),
      });
      expect(pickOption(byNumber, pick("billing_country", { billing_country: code }))).toEqual({
        at: at(world, code),
      });
    }
    const usRegions = `AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT
      NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AS GU MP PR VI`.split(
      /\s+/u,
    );
    const byCode = [option("", "State"), ...usRegions.map((code) => option(code, code))];
    const named = usRegions.map((code) => {
      const form = pick("billing_region", { billing_region: code, billing_country: "US" }).texts[1];
      return option(code, form ?? code);
    });
    for (const list of [byCode, [option("", "State"), ...named]])
      for (const code of usRegions) {
        expect(
          pickOption(list, pick("billing_region", { billing_region: code, billing_country: "US" })),
        ).toEqual({ at: at(list, code) });
        expect(pickOption(list, pick("billing_country", { billing_country: "US" }))).toEqual({
          refusal: "not_country_list",
        });
      }
    expect(
      pickOption(world, pick("billing_region", { billing_region: "GA", billing_country: "US" })),
    ).toEqual({ refusal: "not_region_list" });
  });

  it("takes an option only for a country, region or postal code", () => {
    for (const slot of ["cardholder_name", "billing_city", "billing_address_line1", "billing_phone"] as const)
      expect(billingOptionPick(slot, details({ [slot]: "held" }))).toBeUndefined();
  });
});
