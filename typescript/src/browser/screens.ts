import { consentBanners } from "./consent-banners.js";

/**
 * A site's screen recognizers at run time (`ScreenRecognizerEntry` in
 * `pomerado/core/destinations/screen-recognizers`), pasted after `waitCode`, which it builds on:
 *
 * - `await screens(library, { known })` takes the site's recognizers, as its host passes them into
 *   the call. Each dismiss or decline recognizer joins the call's `optionalScreens` set, so its
 *   screen is closed wherever it shows where it may (`where`), before each action and while a wait
 *   is held back, through the same checks, records and limits. A consent platform's banner is
 *   declined as `optionalScreens` declines one (`known`, default true).
 * - `await screensCheck(step, { unknown })` checks the page after a step: it names the step a
 *   recognizer's `where` reads, closes what the set recognizes, fails the step as `screen_failed`
 *   when a fail recognizer's screen shows, and as `unknown_screen` when a dialog, a modal or a
 *   fixed element covering most of the page covers the middle of the page and no recognizer
 *   recognizes it, unless `unknown` is false. An unknown screen is never clicked: its failure holds
 *   a value-free fingerprint (its role, whether modal, how much of the page it covers and how many
 *   controls it shows), which a host gives a repair to add a recognizer.
 *
 * Every automatic action and failure has a record in `waitReport()` (`wait: "optionalScreens"`):
 * `closed`, `tried`, `kept` and `refused` as `optionalScreens` writes them, and `failed` or
 * `unknown`. A failure is a `ScreenFailure` whose `reason` is `screen_failed`, with the
 * recognizer's own reason as `cause`, or `unknown_screen`.
 */
export const screensCode = String.raw`
const screenSet = { step: undefined, failing: [] };
const screenBanners = ${JSON.stringify(consentBanners)};
const screenFailure = (reason, message, details) =>
  Object.assign(new Error(reason + ": " + message), { name: "ScreenFailure", reason, ...details });
const screenRecord = (outcome, reason, screen, where, why) =>
  waitRecord({
    wait: "optionalScreens",
    outcome,
    reason,
    screen,
    where,
    elapsedMs: 0,
    looks: 0,
    progress: "",
    summary: "screens: " + outcome + ' "' + screen + '" ' + where + ": " + why,
  });
// Whether a recognizer's screen may show now on page p: after one of its steps, on its address.
const screenMayShow = (entry, p) => {
  if ("after" in entry.where && (screenSet.step === undefined || !entry.where.after.includes(screenSet.step))) return false;
  const url = entry.match.url;
  if (url === undefined) return true;
  let at;
  try {
    at = new URL(p.url());
  } catch {
    return false;
  }
  return at.origin === url.origin && (url.path === undefined || at.pathname.startsWith(url.path));
};
// A recognizer's screen on page p, where it may show: its platform's banner, its landmark, or any
// dialog, holding each of its phrases.
const screenLocator = (entry, p) => {
  if (!screenMayShow(entry, p)) return undefined;
  const banner = screenBanners.find((each) => each.provider === entry.match.vendor);
  let located = banner !== undefined ? p.locator(banner.banner)
    : entry.match.landmark !== undefined ? p.getByRole(entry.match.landmark.role, { name: entry.match.landmark.name })
    : p.getByRole("dialog").or(p.getByRole("alertdialog"));
  for (const phrase of entry.match.text ?? []) located = located.filter({ hasText: phrase });
  return located;
};
const screens = async (library, options = {}) => {
  if (!Array.isArray(library)) throw new TypeError("screens takes a site's screen recognizers");
  for (const entry of library)
    if (entry === null || typeof entry !== "object" || entry.format !== 1 || entry.kind !== "screen" ||
      typeof entry.name !== "string" || entry.match === null || typeof entry.match !== "object" ||
      entry.handler === null || typeof entry.handler !== "object" || entry.where === null || typeof entry.where !== "object")
      throw new TypeError("screens takes screen recognizers of format 1");
  // The shared library's banners are the consent platforms optionalScreens knows by itself.
  const own = library.filter((entry) => entry.source === "recorded");
  screenSet.failing = own.filter((entry) => entry.handler.kind === "fail");
  return optionalScreens(
    own.filter((entry) => entry.handler.kind !== "fail" && typeof entry.handler.control?.role === "string").map((entry) => ({
      name: entry.name,
      screen: (p) => screenLocator(entry, p),
      close: (p) => p.getByRole(entry.handler.control.role, { name: entry.handler.control.name, exact: true }),
      limit: entry.limit,
    })),
    { known: options.known },
  );
};
// What covers the middle of page p, when it is a dialog, a modal or a fixed element covering most
// of the page: its value-free fingerprint and the element. Recognized elements are those the set's
// recognizers match; one inside or around them is recognized too.
const screenCoveringInPage = (recognized) => {
  const hit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  for (let element = hit; element !== null && element !== document.body && element !== document.documentElement;
    element = element.parentElement ?? element.getRootNode()?.host ?? null) {
    const role = element.getAttribute("role");
    const modal = element.getAttribute("aria-modal") === "true" || (element.localName === "dialog" && element.matches(":modal"));
    const box = element.getBoundingClientRect();
    const covers = Math.min(1, (box.width * box.height) / Math.max(1, innerWidth * innerHeight));
    const dialog = role === "dialog" || role === "alertdialog" || element.localName === "dialog" || modal;
    const position = getComputedStyle(element).position;
    if (!dialog && !((position === "fixed" || position === "sticky") && covers >= 0.5)) continue;
    if ((recognized ?? []).some((each) => each === element || each.contains(element) || element.contains(each))) return null;
    const controls = [...element.querySelectorAll('button, a[href], input[type="submit"], input[type="button"], [role="button"], [role="link"]')]
      .filter((each) => each.getBoundingClientRect().width > 0).length;
    return { role: dialog ? role ?? "dialog" : position, modal, covers: Math.round(covers * 10) / 10, controls };
  }
  return null;
};
const screenUnknown = async (p) => {
  const found = await p.evaluate(screenCoveringInPage, null).catch(() => null);
  if (found === null) return undefined;
  const recognized = [];
  try {
    for (const entry of optionalScreenSet.entries) {
      const located = optionalScreenOn(entry.screen, p);
      if (located !== undefined) recognized.push(...(await located.filter({ visible: true }).elementHandles()));
    }
    return (await p.evaluate(screenCoveringInPage, recognized)) ?? undefined;
  } catch {
    return undefined;
  } finally {
    await Promise.all(recognized.map((each) => each.dispose().catch(() => undefined)));
  }
};
const screensCheck = async (step, options = {}) => {
  if (step !== undefined) screenSet.step = String(step);
  const p = options.page ?? page;
  const where = step === undefined ? "at a check" : "after " + step;
  await optionalScreensClear(p, optionalScreenSet.focus, Date.now() + waitLimits.action, where);
  for (const entry of screenSet.failing) {
    const located = screenLocator(entry, p);
    if (located === undefined || (await located.filter({ visible: true }).count().catch(() => 0)) === 0) continue;
    screenRecord("failed", entry.handler.reason, entry.name, where, "its recognizer fails the step (" + entry.handler.reason + ")");
    throw screenFailure("screen_failed", '"' + entry.name + '" showed ' + where, { screen: entry.name, cause: entry.handler.reason });
  }
  if (options.unknown === false) return;
  const unknown = await screenUnknown(p);
  if (unknown === undefined) return;
  const what = unknown.role + (unknown.modal ? ", modal" : "") + ", covering " + unknown.covers + " of the page, " +
    unknown.controls + " controls";
  screenRecord("unknown", "unknown_screen", "unknown", where, "no recognizer recognizes it (" + what + ")");
  throw screenFailure("unknown_screen", "a screen no recognizer recognizes showed " + where + " (" + what + ")", { fingerprint: unknown });
};
`;
