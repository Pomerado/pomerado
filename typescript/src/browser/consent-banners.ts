/**
 * The cookie and tracking consent banners of common consent platforms, each by the CSS selector of
 * the platform's own banner and of its own control that rejects or declines what is not essential.
 * The selectors are the platforms' own fixed element ids and classes, never a site's, so one entry
 * serves every site that uses that platform. Each banner selector ends in an id or a class, which the
 * runtime's look before each action tests in the page's own document.
 *
 * `optionalScreens` in `waitCode` adds these to every declared set unless told `known: false`, and
 * closes a banner only through its `reject` control. Other code may use the same list, such as to
 * decline a banner before an explore or a sign-in step reads the page.
 */
export interface ConsentBanner {
  /** The platform, for records and diagnostics. */
  readonly provider: string;
  /** The platform's own banner, the screen it covers the page with. */
  readonly banner: string;
  /** The platform's own control in that banner that rejects or declines what is not essential. */
  readonly reject: string;
}

/** The dimmed layers some of those platforms lay over the page beside their banner. */
const consentLayers = [
  ".onetrust-pc-dark-filter",
  "#CybotCookiebotDialogBodyUnderlay",
  "#trustarc-banner-overlay",
];

export const consentBanners: readonly ConsentBanner[] = [
  { provider: "OneTrust", banner: "#onetrust-banner-sdk", reject: "#onetrust-reject-all-handler" },
  { provider: "Cookiebot", banner: "#CybotCookiebotDialog", reject: "#CybotCookiebotDialogBodyButtonDecline" },
  { provider: "Didomi", banner: "#didomi-notice", reject: "#didomi-notice-disagree-button" },
  { provider: "TrustArc", banner: "#truste-consent-track", reject: "#truste-consent-required" },
  { provider: "Osano", banner: ".osano-cm-dialog", reject: ".osano-cm-dialog .osano-cm-denyAll" },
  { provider: "Klaro", banner: ".klaro .cookie-notice", reject: ".klaro .cookie-notice .cn-decline" },
  { provider: "Complianz", banner: ".cmplz-cookiebanner", reject: ".cmplz-cookiebanner .cmplz-deny" },
  { provider: "CookieYes", banner: ".cky-consent-container", reject: ".cky-consent-container .cky-btn-reject" },
  { provider: "iubenda", banner: "#iubenda-cs-banner", reject: "#iubenda-cs-banner .iubenda-cs-reject-btn" },
];

/** Each platform's banner and layer: what of theirs may sit over a page's own controls. */
export const consentCovers: readonly string[] = [
  ...consentBanners.map(({ banner }) => banner),
  ...consentLayers,
];

/**
 * The platforms' own controls in their banners. A dialog inside a banner's container is the
 * platform's own only when it holds one: any other there is the site's, with a question of its own.
 */
export const consentControls: readonly string[] = [
  ...consentBanners.map(({ reject }) => reject),
  "#onetrust-accept-btn-handler",
];
