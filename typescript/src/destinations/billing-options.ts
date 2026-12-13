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
 * country's only among countries, a region's only among its country's regions, so a state never
 * takes a country's name or code, or the other way round (Georgia; CA, California or Canada). A
 * region outside the US and Canada, or of no known country, is `abroad`: see `pickOption`. A pick
 * with a `refusal` is one no option may meet, which refuses whatever the select lists.
 */
export interface OptionPick {
  readonly texts: readonly string[];
  readonly list?: "country" | "region" | undefined;
  readonly abroad?: boolean | undefined;
  readonly refusal?: OptionRefusal | undefined;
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

/**
 * The US states, federal district, inhabited territories and armed forces' postal regions, and
 * Canada's provinces and territories.
 */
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
    AA: "Armed Forces Americas",
    AE: "Armed Forces Europe",
    AP: "Armed Forces Pacific",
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

/**
 * Other names checkouts and payers often give a region, by its code: the Virgin Islands as Magento
 * labels them, Washington, D.C., and older or longer names of two Canadian ones.
 */
const regionAliases: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  US: {
    DC: ["Washington, D.C.", "Washington D.C.", "Washington DC", "D.C."],
    VI: [
      "Virgin Islands",
      "US Virgin Islands",
      "United States Virgin Islands",
      "Virgin Islands, U.S.",
    ],
  },
  CA: { NL: ["Newfoundland"], YT: ["Yukon Territory"] },
};

/** Each of a US or Canadian region's names, the table's first, by its code. */
const namesOf = (country: string, code: string) => {
  const name = regions[country]?.[code];
  return name === undefined ? [] : [name, ...(regionAliases[country]?.[code] ?? [])];
};

const regionNames: ReadonlySet<string> = new Set(
  Object.entries(regions).flatMap(([country, forms]) =>
    Object.keys(forms).flatMap((code) => namesOf(country, code).map(optionText)),
  ),
);
const regionCodes: ReadonlySet<string> = new Set(
  Object.values(regions).flatMap((forms) => Object.keys(forms)),
);

/** Whether an option is a US state or Canadian province, by its code or its name. */
const namesUsOrCanadaRegion = (option: ListedOption) =>
  regionCodes.has(option.value.trim().toUpperCase()) ||
  regionCodes.has(option.label.trim().toUpperCase()) ||
  regionNames.has(optionText(option.label));

/**
 * A text that reads as a code rather than a name: three letters or digits or fewer, all capitals,
 * once its dots and spaces are gone (WA, NSW, N.T.). Many countries' regions share such codes.
 */
const codeLike = (text: string) => /^[\p{Lu}\p{N}]{1,3}$/u.test(text.replace(/[.\s]/gu, ""));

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

/** The options but the first, when it is no option of the kind `names` tells, as a prompt is. */
const withoutPrompt = (
  usable: readonly ListedOption[],
  names: (option: ListedOption) => boolean,
) => {
  const [first, ...rest] = usable;
  return first !== undefined && rest.length > 0 && !names(first) ? rest : usable;
};

/**
 * The share of the options that are US states or Canadian provinces, a first option that is none
 * left out as a prompt when `prompt`: that raises the share, so only for a list that must be theirs.
 */
const usOrCanadaShare = (usable: readonly ListedOption[], prompt: boolean) => {
  const counted = prompt ? withoutPrompt(usable, namesUsOrCanadaRegion) : usable;
  return counted.length === 0 ? 0 : counted.filter(namesUsOrCanadaRegion).length / counted.length;
};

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
  const counted = withoutPrompt(usable, namesCountry);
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
 *
 * A region's list must also be its country's, as many countries' regions share codes (WA is
 * Washington and Western Australia, NT a territory of Canada's and of Australia's). A US or
 * Canadian payer's needs at least 80% of its options to be US states or Canadian provinces, whose
 * codes and names the two countries never share. An `abroad` payer's must be no more than half
 * those, and only an option's full name matches the payer's full name, never a code (`codeLike`)
 * in either, and never an option's value.
 */
export const pickOption = (
  options: readonly ListedOption[],
  pick: OptionPick,
): { readonly at: number } | { readonly refusal: OptionRefusal } => {
  if (pick.refusal !== undefined) return { refusal: pick.refusal };
  const usable = options.flatMap((option, at) =>
    option.disabled || option.value === "" ? [] : [{ ...option, at }],
  );
  if (pick.list !== undefined && listKind(usable) !== pick.list)
    return { refusal: pick.list === "country" ? "not_country_list" : "not_region_list" };
  if (pick.list === "region") {
    const abroad = pick.abroad === true;
    const share = usOrCanadaShare(usable, !abroad);
    if (abroad ? share > 0.5 : share < 0.8) return { refusal: "not_region_list" };
  }
  const texts = pick.texts
    .map((text) => text.trim())
    .filter((text) => text !== "" && !(pick.abroad === true && codeLike(text)));
  const read = new Set(texts.map(optionText));
  const named = usable.filter((option) =>
    pick.abroad === true
      ? !codeLike(option.label) && read.has(optionText(option.label))
      : texts.includes(option.value) || read.has(optionText(option.label)),
  );
  const values = new Set(named.map((option) => option.value));
  const [chosen] = named;
  if (chosen === undefined) return { refusal: "unmatched" };
  return values.size === 1 ? { at: chosen.at } : { refusal: "ambiguous" };
};

/**
 * A US or Canadian region's code and every name it goes by (`namesOf`), from its code or any of
 * those names, in any case. None for a region the country's table doesn't hold.
 */
const allForms = (country: string, forms: Readonly<Record<string, string>>, region: string) => {
  const upper = region.trim().toUpperCase();
  const read = optionText(region);
  const code =
    forms[upper] !== undefined
      ? upper
      : Object.keys(forms).find((candidate) =>
          namesOf(country, candidate).some((name) => optionText(name) === read),
        );
  return code === undefined ? [] : [code, ...namesOf(country, code)];
};

/**
 * The pick for a billing field that is a native select, from the payer's details by slot: a
 * country by its code, its name or the code's English name, only among countries; a region only
 * among its country's regions, in the US and Canada by its code and its names, all found from any
 * in the country's table and nothing when the table holds none, elsewhere by its full name as
 * held (`abroad`); a postal code as held. Undefined for any other slot, which only takes typing.
 *
 * Abroad, a list of another country's regions may name a region of the same name (Limburg is a
 * Dutch and a Belgian province), and only a form that took the payer's country first shows its
 * own: without `countrySet`, a step that set no country field, a region abroad refuses as
 * `not_region_list`.
 */
export const billingOptionPick = (
  slot: BillingSlot,
  detail: (slot: BillingSlot) => string | undefined,
  countrySet = false,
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
    const region = detail("billing_region") ?? "";
    const forms = country === undefined ? undefined : regions[country];
    if (country === undefined || forms === undefined)
      return {
        texts: held(region),
        list: "region",
        abroad: true,
        ...(countrySet ? {} : { refusal: "not_region_list" as const }),
      };
    return { texts: allForms(country, forms, region), list: "region" };
  }
  if (slot === "billing_postal_code") return { texts: held(detail("billing_postal_code")) };
  return undefined;
};
