/**
 * Card answers and the payment processors' frames they may be typed into.
 *
 * A checkout often keeps its card fields in a frame its payment processor serves, so the card
 * never touches the site's own page. The host types a card answer only into a field on the site
 * itself or into a field whose own frame is on one of `paymentFrameOrigins`, on a page whose top
 * document is on the site. Each entry is an exact origin a processor serves its card fields from,
 * as its own documentation shows or, where it publishes none, its own checkout or script does, a
 * `*` in one standing for exactly one DNS label; nothing else counts, not another subdomain and not
 * another scheme or port.
 */

/**
 * The payer's billing details a card form may ask for beside the card: the billing postal code,
 * the cardholder's name, whole or as its given and family names, the billing address's two street
 * lines, city, region (a state or province) and country, as its ISO 3166-1 alpha-2 code or its
 * name, and the payer's email and phone. A host that fills a payment method gives core the
 * payer's own, and core types each one itself once the host filled the card.
 */
export type BillingSlot =
  | "billing_postal_code"
  | "cardholder_name"
  | "cardholder_given_name"
  | "cardholder_family_name"
  | "billing_address_line1"
  | "billing_address_line2"
  | "billing_city"
  | "billing_region"
  | "billing_country"
  | "billing_country_name"
  | "billing_email"
  | "billing_phone";

export const billingSlots: readonly BillingSlot[] = [
  "billing_postal_code",
  "cardholder_name",
  "cardholder_given_name",
  "cardholder_family_name",
  "billing_address_line1",
  "billing_address_line2",
  "billing_city",
  "billing_region",
  "billing_country",
  "billing_country_name",
  "billing_email",
  "billing_phone",
];

/** Whether a field's slot is one of the payer's billing details. */
export const isBillingSlot = (slot: string | undefined): slot is BillingSlot =>
  slot !== undefined && (billingSlots as readonly string[]).includes(slot);

const autocompleteSlots = new Map<string, BillingSlot>([
  ["postal-code", "billing_postal_code"],
  ["cc-name", "cardholder_name"],
  ["cc-given-name", "cardholder_given_name"],
  ["cc-family-name", "cardholder_family_name"],
  ["address-line1", "billing_address_line1"],
  ["address-line2", "billing_address_line2"],
  ["address-level2", "billing_city"],
  ["address-level1", "billing_region"],
  ["country", "billing_country"],
  ["country-name", "billing_country_name"],
  ["email", "billing_email"],
  ["tel", "billing_phone"],
  ["tel-national", "billing_phone"],
]);

/**
 * The billing detail a card form's box takes, by the field name its `autocomplete` ends with; none
 * for a shipping box or any other.
 */
export const billingSlotOf = (box: { readonly autocomplete: string | null }) => {
  const tokens = (box.autocomplete ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
  const field = tokens.filter((token) => token !== "webauthn").at(-1);
  return tokens.includes("shipping") || field === undefined
    ? undefined
    : autocompleteSlots.get(field);
};

/**
 * The parts of a payment card a checkout asks for, and the payer's billing details beside them.
 * The card's number, whole expiry and security code and the billing postal code are each a secret
 * question's kind. The rest only a host that fills a payment method fills: the expiry's month and
 * year, for a checkout that splits the expiry into those two fields, and the other billing details.
 */
export type CardSlot =
  | "card_number"
  | "card_expiry"
  | "card_expiry_month"
  | "card_expiry_year"
  | "card_cvc"
  | BillingSlot;

export const cardSlots: readonly CardSlot[] = [
  "card_number",
  "card_expiry",
  "card_expiry_month",
  "card_expiry_year",
  "card_cvc",
  ...billingSlots,
];

/** Whether a field's slot or a question's kind is a part of a payment card. */
export const isCardSlot = (slot: string | undefined): slot is CardSlot =>
  slot !== undefined && (cardSlots as readonly string[]).includes(slot);

/**
 * The exact frame origins of the major payment processors' card fields. Adding one needs the
 * processor's own documentation of that origin for its card fields or, where it publishes none,
 * its own checkout or script, with the entry's comment saying which.
 */
export const paymentFrameOrigins: readonly string[] = [
  // Stripe: Stripe.js Elements and the Payment Element (docs.stripe.com/security/guide, frame-src).
  "https://js.stripe.com",
  // Square: the Web Payments SDK card element (developer.squareup.com, Web Payments CSP).
  "https://web.squarecdn.com",
  // Braintree: Hosted Fields, from its production assets URL (braintree-web, ASSETS_URLS).
  "https://assets.braintreegateway.com",
  // Adyen: Secured Fields, one shopper host per live region (adyen-web, API_ENVIRONMENTS).
  "https://checkoutshopper-live.adyen.com",
  "https://checkoutshopper-live-us.adyen.com",
  "https://checkoutshopper-live-au.adyen.com",
  "https://checkoutshopper-live-apse.adyen.com",
  "https://checkoutshopper-live-in.adyen.com",
  // Toast: the hosted checkout iframe, on its SDK's production host (doc.toasttab.com).
  "https://payments.toasttab.com",
  // Shopify: the origin Shopify Checkout loads its card-field frames from; no Shopify doc names it.
  "https://checkout.pci.shopifyinc.com",
  // Gr4vy: Secure Fields, its production host per Gr4vy ID (docs.gr4vy.com, Secure Fields CSP).
  "https://secure-fields.*.gr4vy.app",
  // Cybersource: Microform Integration v2, its production host (Security Recommendations, frame-src):
  // https://developer.cybersource.com/docs/cybs/en-us/digital-accept-flex/developer/all/rest/digital-accept-flex/microform-integ-v2/microform-integ-next-steps/security-recommendations-v2.html
  "https://flex.cybersource.com",
  // Spreedly: the iFrame payment form's number and CVV frames, on the host its script loads from
  // and sets as their src (developer.spreedly.com, iFrame payment form; iframe-v1.min.js).
  "https://core.spreedly.com",
  // FreedomPay: Hosted Payment Controls; its HPC script accepts messages only from this origin. No
  // public FreedomPay doc names it, and it was not seen as a frame: on the one checkout seen, the
  // card frame opened only after its final submit.
  "https://hpc.freedompay.com",
];

/**
 * Whether a URL's own origin is exactly one of `origins`, a `*` in one matching any one DNS label;
 * a URL with credentials never is.
 */
export const onPaymentFrameOrigin = (
  url: string,
  origins: readonly string[] = paymentFrameOrigins,
) => {
  const parsed = URL.parse(url);
  const labels = parsed?.origin.split(".") ?? [];
  return (
    parsed !== null &&
    parsed.username === "" &&
    parsed.password === "" &&
    origins.some((origin) => {
      const wanted = origin.split(".");
      return (
        wanted.length === labels.length &&
        wanted.every((label, index) => label === "*" || label === labels[index])
      );
    })
  );
};

/**
 * The forms a page may show a card answer in besides as typed, for the secrets screen to mask
 * too: a card number's digits alone, in groups of four, and in the 4-6 groups American Express
 * (4-6-5) and Diners Club (4-6-4) numbers use, each spaced or dashed; and an expiry as `MM/YY` and
 * `MM / YY`, with a four-digit year when given one. A host that masks by pattern also masks the
 * number's `cardDigitRun`.
 */
export const cardValueForms = (slot: CardSlot, value: string): readonly string[] => {
  const digits = value.replace(/\D/gu, "");
  const forms = [value];
  if (slot === "card_number" && digits.length >= 12 && digits.length <= 19) {
    const fours = digits.match(/.{1,4}/gu)?.join(" ") ?? digits;
    forms.push(digits, fours, fours.replaceAll(" ", "-"));
    if (digits.length === 14 || digits.length === 15) {
      const sixes = `${digits.slice(0, 4)} ${digits.slice(4, 10)} ${digits.slice(10)}`;
      forms.push(sixes, sixes.replaceAll(" ", "-"));
    }
  }
  if (slot === "card_expiry" && (digits.length === 4 || digits.length === 6)) {
    const month = digits.slice(0, 2);
    for (const year of new Set([digits.slice(2), digits.slice(-2)]))
      forms.push(`${month}/${year}`, `${month} / ${year}`);
  }
  return [...new Set(forms)];
};

/**
 * A card number's digits in any grouping, as a global pattern: each digit, then at most one space,
 * non-breaking space, dash or dot before the next, with no digit adjoining the run. Undefined for
 * a value that is not a card number's length.
 */
export const cardDigitRun = (value: string) => {
  const digits = value.replace(/\D/gu, "");
  return digits.length < 12 || digits.length > 19
    ? undefined
    : new RegExp(`(?<![0-9])${[...digits].join("[ \\u00a0.-]?")}(?![0-9])`, "gu");
};

/** A card part this short or shorter, such as a security code, is masked only as a whole token. */
export const shortCardPart = 5;
