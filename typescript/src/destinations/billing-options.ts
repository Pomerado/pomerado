import type { BillingSlot } from "./payment-frames.js";

/**
 * How the host picks the option of a billing field that is a native select, on the host itself:
 * the page lists the select's options, the host matches the payer's detail against them, and the
 * page call that chooses one names only its place in the list. So no payer value enters a page
 * call's code, as none does for a field the host types.
 */

/** One option of a native select as the page lists it: page content, never the payer's. */
export interface ListedOption {
  readonly value: string;
  readonly label: string;
  /** Disabled or hidden, itself or by its group: an option no person could choose. */
  readonly disabled: boolean;
}

/**
 * The texts any of which names the option to choose, and the kind of list the select must be: a
 * country's only among countries, a region's only among regions, so a state never takes a
 * country's name or code, or the other way round (Georgia; CA, California or Canada).
 */
export interface OptionPick {
  readonly texts: readonly string[];
  readonly list?: "country" | "region" | undefined;
}

/**
 * Why no option was chosen: `ambiguous`, options of two or more values name the detail;
 * `unmatched`, none does; `not_country_list` and `not_region_list`, the select is not a list of
 * the kind the pick needs, or can't be told to be one.
 */
export type OptionRefusal = "ambiguous" | "unmatched" | "not_country_list" | "not_region_list";

/**
 * The ISO 3166-1 alpha-2 codes assigned to a country or territory. `Intl` also names withdrawn
 * and reserved codes, so only these count as countries.
 */
const countryCodes: ReadonlySet<string> = new Set(
  `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ
   BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM
   DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS
   GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN
   KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ
   MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM
   PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV
   SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI
   VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/u),
);

const englishNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

/** A code's English name, for an assigned code only. */
const englishName = (code: string) => (countryCodes.has(code) ? englishNames.of(code) : undefined);

/**
 * A label or text as the host matches it: trimmed, in any case, its spaces and apostrophes each as
 * one and its accents dropped, with "&" as "and" and a leading "St." as "Saint", as lists spell
 * the same country or province either way.
 */
export const optionText = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[\u2018\u2019\u02BC`]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase()
    .replace(/ & /gu, " and ")
    .replace(/^st\.? /u, "saint ");

const countryNames: ReadonlySet<string> = new Set(
  [...countryCodes].flatMap((code) => {
    const name = englishName(code);
    return name === undefined ? [] : [optionText(name)];
  }),
);

/**
 * The billing details whose field may be a native select, whose option the host picks
 * (`billingOptionPick`): the country, by code or name, the region and the postal code. Every
 * other takes typing.
 */
export const selectableBillingSlots: ReadonlySet<string | undefined> = new Set<BillingSlot>([
  "billing_country",
  "billing_country_name",
  "billing_region",
  "billing_postal_code",
]);

/** The US states, federal district and inhabited territories, and Canada's provinces and territories. */
const regions: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  US: {
    AL: "Alabama",
    AK: "Alaska",
    AZ: "Arizona",
    AR: "Arkansas",
    CA: "California",
    CO: "Colorado",
    CT: "Connecticut",
    DE: "Delaware",
    DC: "District of Columbia",
    FL: "Florida",
    GA: "Georgia",
    HI: "Hawaii",
    ID: "Idaho",
    IL: "Illinois",
    IN: "Indiana",
    IA: "Iowa",
    KS: "Kansas",
    KY: "Kentucky",
    LA: "Louisiana",
    ME: "Maine",
    MD: "Maryland",
    MA: "Massachusetts",
    MI: "Michigan",
    MN: "Minnesota",
    MS: "Mississippi",
    MO: "Missouri",
    MT: "Montana",
    NE: "Nebraska",
    NV: "Nevada",
    NH: "New Hampshire",
    NJ: "New Jersey",
    NM: "New Mexico",
    NY: "New York",
    NC: "North Carolina",
    ND: "North Dakota",
    OH: "Ohio",
    OK: "Oklahoma",
    OR: "Oregon",
    PA: "Pennsylvania",
    RI: "Rhode Island",
    SC: "South Carolina",
    SD: "South Dakota",
    TN: "Tennessee",
    TX: "Texas",
    UT: "Utah",
    VT: "Vermont",
    VA: "Virginia",
    WA: "Washington",
    WV: "West Virginia",
    WI: "Wisconsin",
    WY: "Wyoming",
    AS: "American Samoa",
    GU: "Guam",
    MP: "Northern Mariana Islands",
    PR: "Puerto Rico",
    VI: "U.S. Virgin Islands",
  },
  CA: {
    AB: "Alberta",
    BC: "British Columbia",
    MB: "Manitoba",
    NB: "New Brunswick",
    NL: "Newfoundland and Labrador",
    NS: "Nova Scotia",
    NT: "Northwest Territories",
    NU: "Nunavut",
    ON: "Ontario",
    PE: "Prince Edward Island",
    QC: "Quebec",
    SK: "Saskatchewan",
    YT: "Yukon",
  },
};

const regionNames: ReadonlySet<string> = new Set(
  Object.values(regions).flatMap((forms) => Object.values(forms).map(optionText)),
);

/**
 * A country's English name that no US state or Canadian province shares: Georgia is both, so it
 * tells neither kind of list.
 */
const tellsCountry = (label: string) => {
  const read = optionText(label);
  return countryNames.has(read) && !regionNames.has(read);
};

/** A country's code as a list may write it, in either case. */
const coded = (text: string) => countryCodes.has(text.trim().toUpperCase());

/** Whether an option names a country, by its label (an English name or a code) or its value. */
const namesCountry = (option: ListedOption) =>
  tellsCountry(option.label) || coded(option.label) || coded(option.value);

/**
 * Whether the options are a list of countries, of regions, or can't be told. A list's first
 * option may be its own prompt, such as "Select a country", so one that names no country is left
 * out. A country list's labels are at least 80% countries' English names or codes, or, for one
 * of 20 options or more, at least 90% of its values are codes, as a list in another language
 * has. A region list's labels name a country at most 20% of the time, and fewer than 90% of its
 * values are country codes, which many states' and provinces' own codes are as well (CA, GA,
 * IN). A short list whose values are nearly all country codes and whose labels aren't English
 * names is neither.
 */
const listKind = (usable: readonly ListedOption[]): "country" | "region" | undefined => {
  const [first, ...rest] = usable;
  const counted = first !== undefined && rest.length > 0 && !namesCountry(first) ? rest : usable;
  if (counted.length === 0) return undefined;
  const share = (test: (option: ListedOption) => boolean) =>
    counted.filter(test).length / counted.length;
  const named = share((option) => tellsCountry(option.label));
  const labelled = share((option) => tellsCountry(option.label) || coded(option.label));
  const valued = share((option) => coded(option.value));
  if (labelled >= 0.8 || (valued >= 0.9 && counted.length >= 20)) return "country";
  return named <= 0.2 && valued < 0.9 ? "region" : undefined;
};

/**
 * The one option the pick names, by its place among `options`: one whose value is exactly one of
 * the texts, or whose label matches one as `optionText` reads them, among the options a person
 * could choose with a value, so never a list's prompt. Options that share one value are one
 * choice, as a list that repeats its most common countries at its top does; options of two
 * values or more are `ambiguous`. A pick with a `list` first needs a list of its kind.
 */
export const pickOption = (
  options: readonly ListedOption[],
  pick: OptionPick,
): { readonly at: number } | { readonly refusal: OptionRefusal } => {
  const usable = options.flatMap((option, at) =>
    option.disabled || option.value === "" ? [] : [{ ...option, at }],
  );
  if (pick.list !== undefined && listKind(usable) !== pick.list)
    return { refusal: pick.list === "country" ? "not_country_list" : "not_region_list" };
  const texts = pick.texts.map((text) => text.trim()).filter((text) => text !== "");
  const read = new Set(texts.map(optionText));
  const named = usable.filter(
    (option) => texts.includes(option.value) || read.has(optionText(option.label)),
  );
  const values = new Set(named.map((option) => option.value));
  const [chosen] = named;
  if (chosen === undefined) return { refusal: "unmatched" };
  return values.size === 1 ? { at: chosen.at } : { refusal: "ambiguous" };
};

/**
 * A US or Canadian region's other form: a state's or province's name for its postal code, or its
 * code for its name. None for another country's region or a region the list holds no form of.
 */
const otherForm = (country: string | undefined, region: string) => {
  const forms = country === undefined ? undefined : regions[country];
  if (forms === undefined) return undefined;
  const code = region.trim().toUpperCase();
  const name = forms[code];
  if (name !== undefined) return name;
  const read = optionText(region);
  return Object.entries(forms).find(([, candidate]) => optionText(candidate) === read)?.[0];
};

/**
 * The pick for a billing field that is a native select, from the payer's details by slot: a
 * country by its code, its name or the code's English name, only among countries; a region as the
 * payer's details hold it and, in the US and Canada, its other form, only among regions; a postal
 * code as held. Undefined for any other slot, which only takes typing.
 */
export const billingOptionPick = (
  slot: BillingSlot,
  detail: (slot: BillingSlot) => string | undefined,
): OptionPick | undefined => {
  const country = detail("billing_country")?.trim().toUpperCase();
  const held = (...texts: (string | undefined)[]) =>
    texts.filter((text): text is string => text !== undefined && text.trim() !== "");
  if (slot === "billing_country" || slot === "billing_country_name")
    return {
      texts: held(
        country,
        detail("billing_country_name"),
        country === undefined ? undefined : englishName(country),
      ),
      list: "country",
    };
  if (slot === "billing_region") {
    const region = detail("billing_region");
    return {
      texts: held(region, region === undefined ? undefined : otherForm(country, region)),
      list: "region",
    };
  }
  if (slot === "billing_postal_code") return { texts: held(detail("billing_postal_code")) };
  return undefined;
};
