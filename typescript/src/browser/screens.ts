import { consentBanners } from "./consent-banners.js";

/**
 * A site's screen recognizers at run time (`ScreenRecognizerEntry` in
 * `pomerado/core/destinations/screen-recognizers`), pasted after `waitCode`, which it builds on:
 *
 * - `await screens(library, { known })` takes the site's recognizers, as its host passes them into
 *   the call: entries it read back (`decodeScreenRecognizerEntries`), which drops any
 *   `checkScreenRecognizer` refuses. The runtime checks only their shape here, and each control
 *   again on the page before it clicks. Each dismiss or decline recognizer joins the call's `optionalScreens` set, so its
 *   screen is closed wherever it shows where it may (`where`), before each action and while a wait
 *   is held back, through the same checks, records and limits. A consent platform's banner is
 *   declined as `optionalScreens` declines one (`known`, default true).
 * - `await screensCheck(step, { unknown, settleMs })` checks the page after a step: it names the
 *   step a recognizer's `where` reads, closes what the set recognizes, fails the step as
 *   `screen_failed` when a fail recognizer's screen shows, and as `unknown_screen` when a screen no
 *   recognizer recognizes covers the middle of the page and blocks page content, still after
 *   `settleMs` (500): a modal dialog, a dialog covering a quarter of the page or over a backdrop of
 *   its own, or a fixed element covering half, with content showing under it, or page content in
 *   its flow, shown and before it, that the page made inert or unclickable. Never one that is loading (aria-busy on it or what holds it), nor an
 *   app shell fixed over the whole page with only its own content under it, nor a screen over a
 *   page with nothing under it, such as a full-page interstitial on an empty page. `unknown` false
 *   skips that. This check never clicks an unknown screen: its failure holds a value-free
 *   fingerprint (its role, whether modal, how much of the page it covers and how many controls it
 *   shows), which a host gives a repair to add a recognizer. The set's look before an action may
 *   still give a dialog that keeps a step from ending its one try through a lone acknowledgement,
 *   as `optionalScreens` does.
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
// A landmark's name as recognizers compare it (screenPhrase): its words in order, spaces folded,
// case ignored, in any script.
const screenName = (name) =>
  new RegExp("^" + name.trim().split(/\s+/).map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("\\s+") + "$", "iu");
// A recognizer's screen on page p, where it may show: its platform's banner, its landmark, or any
// dialog, holding each of its phrases.
const screenLocator = (entry, p) => {
  if (!screenMayShow(entry, p)) return undefined;
  const banner = screenBanners.find((each) => each.provider === entry.match.vendor);
  let located = banner !== undefined ? p.locator(banner.banner)
    : entry.match.landmark !== undefined ? p.getByRole(entry.match.landmark.role, { name: screenName(entry.match.landmark.name) })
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
// What covers the middle of the page and blocks page content under it: a modal dialog, a dialog
// covering at least a quarter of the page or over a backdrop of its own (an empty fixed element
// covering half, right under it), or a fixed element covering at least half, with its value-free
// fingerprint. Content is blocked when the screen is modal, when content shows under it, or when
// the page made content it covers and paints over inert or took its pointer events. None when nothing does, when it
// shows it is loading (it or what holds it is aria-busy), when the only content under it is its
// own, as with an app shell fixed over the whole page, or when it is, holds or sits in an element
// the set recognizes (recognized).
const screenCoveringInPage = (recognized) => {
  const page = new Set([document.documentElement, document.body]);
  const up = (element) => element.parentElement ?? element.getRootNode()?.host ?? null;
  const related = (a, b) => a === b || a.contains(b) || b.contains(a);
  const coverOf = (box) => Math.min(1, (box.width * box.height) / Math.max(1, innerWidth * innerHeight));
  const fixed = (element) => ["fixed", "sticky"].includes(getComputedStyle(element).position);
  // What lies right under element at a point of its box, other than its own content and the page.
  const under = (element, box, fx, fy) => {
    const x = box.left + fx * box.width;
    const y = box.top + fy * box.height;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return [];
    const stack = document.elementsFromPoint(x, y);
    const at = stack.indexOf(element);
    return at < 0 ? [] : stack.slice(at + 1).filter((each) => !page.has(each) && !related(each, element));
  };
  const overlaps = (other, box) => {
    const its = other.getBoundingClientRect();
    return its.width > 0 && its.height > 0 && its.left < box.right && its.right > box.left && its.top < box.bottom && its.bottom > box.top;
  };
  // Whether other is page content painted under element: it shows, comes before element in the
  // page, and neither it nor what holds it is lifted out of the page's flow (fixed, sticky or
  // absolute, or given a z-index), as a hidden menu, a tooltip, a badge drawn over the page or a
  // toast layer is.
  const beneath = (other, element) => {
    if (!(other.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
    if (typeof other.checkVisibility === "function" && !other.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
      return false;
    for (let at = other; at !== null && !page.has(at); at = up(at)) {
      const style = getComputedStyle(at);
      if (!["static", "relative"].includes(style.position) || style.zIndex !== "auto") return false;
    }
    return true;
  };
  for (let element = document.elementFromPoint(innerWidth / 2, innerHeight / 2); element !== null && !page.has(element);
    element = up(element)) {
    const role = element.getAttribute("role");
    const modal = element.getAttribute("aria-modal") === "true" || (element.localName === "dialog" && element.matches(":modal"));
    const box = element.getBoundingClientRect();
    const covers = coverOf(box);
    const dialog = role === "dialog" || role === "alertdialog" || element.localName === "dialog" || modal;
    const backdrop = dialog && !modal && covers < 0.25 && (() => {
      const next = under(element, box, 0.5, 0.5)[0];
      return next !== undefined && fixed(next) && coverOf(next.getBoundingClientRect()) >= 0.5 && next.textContent.trim() === "";
    })();
    if (dialog ? !modal && covers < 0.25 && !backdrop : !(fixed(element) && covers >= 0.5)) continue;
    if (element.closest('[aria-busy="true"]') !== null) return null;
    const blocks = modal || backdrop ||
      // Content under it at its middle and its quarters.
      [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].some(([fx, fy]) => under(element, box, fx, fy).length > 0) ||
      // Page content it covers that the page made inert or took pointer events from.
      [...document.querySelectorAll("[inert], body > *, body > * > *, body > * > * > *")].some((other) =>
        !related(other, element) && overlaps(other, box) && beneath(other, element) &&
        (other.closest("[inert]") !== null || (getComputedStyle(other).pointerEvents === "none" && other.textContent.trim() !== "")));
    if (!blocks) continue;
    if ((recognized ?? []).some((each) => related(each, element))) return null;
    const controls = [...element.querySelectorAll('button, a[href], input[type="submit"], input[type="button"], [role="button"], [role="link"]')]
      .filter((each) => each.getBoundingClientRect().width > 0).length;
    return {
      role: role === "alertdialog" ? "alertdialog" : dialog ? "dialog" : "overlay",
      modal,
      covers: Math.round(covers * 10) / 10,
      controls,
    };
  }
  return null;
};
// The screen covering page p that no recognizer recognizes, once it still shows after settleMs, so a
// screen on its way out is not one.
const screenUnknown = async (p, settleMs) => {
  const look = () => p.evaluate(screenCoveringInPage, null).catch(() => null);
  if ((await look()) === null) return undefined;
  await p.waitForTimeout(settleMs);
  if ((await look()) === null) return undefined;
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
    if (located === undefined || (await optionalScreenCheck(located.filter({ visible: true }), "count").catch(() => 0)) === 0) continue;
    screenRecord("failed", entry.handler.reason, entry.name, where, "its recognizer fails the step (" + entry.handler.reason + ")");
    throw screenFailure("screen_failed", '"' + entry.name + '" showed ' + where, { screen: entry.name, cause: entry.handler.reason });
  }
  if (options.unknown === false) return;
  const unknown = await screenUnknown(p, options.settleMs ?? 500);
  if (unknown === undefined) return;
  const what = unknown.role + (unknown.modal ? ", modal" : "") + ", covering " + unknown.covers + " of the page, " +
    unknown.controls + " controls";
  screenRecord("unknown", "unknown_screen", "unknown", where, "no recognizer recognizes it (" + what + ")");
  throw screenFailure("unknown_screen", "a screen no recognizer recognizes showed " + where + " (" + what + ")", { fingerprint: unknown });
};
`;
