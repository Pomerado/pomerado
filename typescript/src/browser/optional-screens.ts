/**
 * The set of optional screens a call declares (`optionalScreens`), pasted inside `waitCode`: screens a
 * site shows only sometimes, at any point of a flow, such as a consent banner, a promotion, an offer
 * to add more items, an app prompt, a survey or a chat widget. Each has a recognizer (`screen`) and a
 * close or decline control (`close`). Wherever one shows, before an action or while a wait is held
 * back, the runtime closes it, in whatever order the screens come, through its own control only.
 * Uses `page`, and `waitLimits`, `waitRecord` and `waitContextLost` from the progress code before it.
 */
export const optionalScreensCode = String.raw`
// The call's declared screens, its budget of closing clicks, and the handlers it installed. A screen
// is closed only by the runtime, never twice at once: closing is set while a close runs.
const optionalScreenSet = {
  entries: [],
  budget: 20,
  used: 0,
  closing: false,
  focus: [],
  handlers: [],
  listener: undefined,
  context: undefined,
  known: false,
};
const optionalScreenKey = Symbol.for("pomerado.optionalScreens");
const optionalScreenIsLocator = (value) =>
  value !== null && typeof value === "object" && typeof value.filter === "function" &&
  typeof value.count === "function" && typeof value.page === "function";
// A screen's or a control's locator on page p: a function of the page gives one on every page of the
// browser context, new tabs included; a locator only on its own page.
const optionalScreenOn = (spec, p) => {
  if (typeof spec !== "function") return spec.page() === p ? spec : undefined;
  const made = spec(p);
  return optionalScreenIsLocator(made) ? made : undefined;
};
// A close control's name that does more than close or decline: it accepts, buys, saves, submits,
// subscribes, cancels or changes something. A name that starts by declining, such as "No thanks",
// "Not now" or "Continue without accepting", may go on with one of the weaker words.
const optionalScreenStrong = /\b(?:accept|agree|allow|buy|purchase|pay|place|order|checkout|check out|submit|save|confirm|subscribe|sign up|add|remove|delete|cancel|book|reserve)\b/i;
const optionalScreenWeak = /\b(?:ok|okay|yes|got it|continue|send|join|register|apply|install|download|enroll|upgrade|start|redeem|claim|open)\b/i;
const optionalScreenDeclines = /^\s*(?:close\b|dismiss|no\b|not\b|skip\b|decline|reject|refuse|deny|later\b|maybe later|continue without|continue (?:on|in|to) (?:the )?(?:web|browser|site|website))/i;
const optionalScreenCommits = (name) =>
  optionalScreenStrong.test(name) || (optionalScreenWeak.test(name) && !optionalScreenDeclines.test(name));
// A control in the screen that decides something for the request: it places, pays, buys, books,
// confirms, transfers or deletes. A screen that shows one is a decision, never an optional screen.
const optionalScreenDecides = /\b(?:place|pay|buy|purchase|checkout|check out|confirm|delete|transfer|book|reserve)\b|\bsubmit\b.*\b(?:order|payment|request|application|booking)\b|\bcomplete\b.*\b(?:order|purchase|payment|booking)\b/i;
// For each visible match of the close control: whether it sits inside the screen, whether a click at
// its centre would reach it (another screen may lie over this one), its name, whether it submits a
// form, whether the screen is a dialog, a modal or a fixed overlay, and the names of the screen's
// other controls that decide something.
const optionalScreenInPage = (controls, { screen, decides }) => {
  const decision = new RegExp(decides, "i");
  const named = (element) => {
    const label = element.getAttribute("aria-label");
    if (label !== null && label.trim() !== "") return label;
    const by = element.getAttribute("aria-labelledby");
    if (by !== null) {
      const text = by.split(/\s+/).map((id) => element.ownerDocument.getElementById(id)?.textContent ?? "").join(" ");
      if (text.trim() !== "") return text;
    }
    if (element.localName === "input") return element.value || element.getAttribute("title") || "";
    const text = element.innerText ?? element.textContent ?? "";
    if (text.trim() !== "") return text;
    return element.getAttribute("title") ?? element.querySelector("img[alt]")?.getAttribute("alt") ?? "";
  };
  const clean = (text) => String(text).replace(/\s+/g, " ").trim().slice(0, 120);
  const visible = (element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  let shaped = false;
  for (let element = screen; element !== null && !shaped; element = element.parentElement) {
    const role = element.getAttribute("role");
    const position = getComputedStyle(element).position;
    shaped = role === "dialog" || role === "alertdialog" || element.getAttribute("aria-modal") === "true" ||
      element.localName === "dialog" || position === "fixed" || position === "sticky";
  }
  const decisions = [...screen.querySelectorAll('button, a[href], input[type="submit"], input[type="button"], [role="button"], [role="link"]')]
    .filter((element) => visible(element) && !controls.includes(element))
    .map((element) => clean(named(element)))
    .filter((name) => decision.test(name))
    .slice(0, 3);
  return controls.map((control) => {
    const type = (control.getAttribute("type") ?? "").toLowerCase();
    const submits = control.localName === "input" ? type === "submit" || type === "image"
      : control.localName === "button" ? (type === "" || type === "submit") && control.form !== null
      : false;
    const box = control.getBoundingClientRect();
    const hit = control.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const reached = hit !== null && (control === hit || control.contains(hit));
    return { inside: screen.contains(control), reached, name: clean(named(control)), submits, shaped, decisions };
  });
};
const optionalScreenFailure = (reason, message, details) =>
  Object.assign(new Error(reason + message), { name: "OptionalScreenFailure", reason, ...details });
// One record per screen and outcome, in waitReport(): each close, and the first time a screen was
// kept or refused for each reason.
const optionalScreenNote = (entry, outcome, where, why) => {
  const key = outcome + ":" + where + ":" + why;
  if (outcome !== "closed" && outcome !== "tried" && entry.noted.has(key)) return;
  entry.noted.add(key);
  waitRecord({
    wait: "optionalScreens",
    outcome,
    screen: entry.name,
    where,
    elapsedMs: 0,
    looks: 0,
    progress: "",
    summary: "optionalScreens: " + outcome + ' "' + entry.name + '" ' + where + (why === "" ? "" : ": " + why),
  });
};
// Closes entry's screen when it shows on page p, through its own close control, unless the screen
// holds what the step reads or acts on (holds), is no dialog, modal or fixed overlay, asks for a
// decision, or its control does more than close or decline. A screen that shows again once its
// limit or the call's budget is spent throws optional_screen_loop where loud, else is left.
const optionalScreenClose = async (entry, p, holds, until, where, loud) => {
  const screens = optionalScreenOn(entry.screen, p);
  const controls = optionalScreenOn(entry.close, p);
  if (screens === undefined || controls === undefined) return false;
  const shown = screens.filter({ visible: true });
  if ((await shown.count()) === 0) return false;
  const left = () => Math.max(1, until - Date.now());
  if (entry.closed >= entry.limit || optionalScreenSet.used >= optionalScreenSet.budget) {
    const why = entry.closed >= entry.limit
      ? "it showed again after " + entry.closed + (entry.closed === 1 ? " close" : " closes") + ", its limit"
      : "the call's budget of " + optionalScreenSet.budget + " closes is spent";
    optionalScreenNote(entry, "loop", where, why);
    if (loud) throw optionalScreenFailure("optional_screen_loop", ': "' + entry.name + '" ' + why.replace(/^it /, ""), { screen: entry.name });
    return false;
  }
  const handle = await shown.first().elementHandle({ timeout: Math.min(1000, left()) }).catch(() => null);
  if (handle === null) return false;
  try {
    for (const held of holds) {
      if (held.page() !== p) continue;
      let inside;
      try {
        inside = await held.filter({ visible: true }).evaluateAll((elements, screen) => elements.some((element) => screen.contains(element)), handle);
      } catch (error) {
        if (waitContextLost(error)) return false;
        inside = true;
      }
      if (inside) {
        optionalScreenNote(entry, "kept", where, "it holds what the step reads or acts on");
        return false;
      }
    }
    const read = await controls.filter({ visible: true })
      .evaluateAll(optionalScreenInPage, { screen: handle, decides: optionalScreenDecides.source });
    const index = read.findIndex((each) => each.inside);
    if (index < 0) {
      optionalScreenNote(entry, "kept", where, "its close control does not show inside it");
      return false;
    }
    const control = read[index];
    const refusal = !control.shaped ? "it is no dialog, modal or fixed overlay"
      : control.decisions.length > 0 ? "it asks for a decision (" + control.decisions.map((name) => '"' + name + '"').join(", ") + ")"
      : control.submits ? 'its close control "' + control.name + '" submits a form'
      : optionalScreenCommits(control.name) ? 'its close control "' + control.name + '" does more than close or decline'
      : undefined;
    if (refusal !== undefined) {
      optionalScreenNote(entry, "refused", where, refusal);
      return false;
    }
    // Another screen over this one is closed first: this one waits for a later pass.
    if (!control.reached) return false;
    entry.closed += 1;
    optionalScreenSet.used += 1;
    await controls.filter({ visible: true }).nth(index).click({ timeout: Math.min(waitLimits.action, left()) }).catch(() => undefined);
    const gone = await shown.first().waitFor({ state: "hidden", timeout: Math.min(1000, left()) }).then(() => true, () => false);
    optionalScreenNote(entry, gone ? "closed" : "tried", where, control.name === "" ? "" : 'through "' + control.name + '"');
    return true;
  } finally {
    await handle.dispose().catch(() => undefined);
  }
};
// Closes every declared screen that shows on page p, in any order, and returns how many it closed.
// The waits call it while what they read or act on is held back; holds are the locators of that.
const optionalScreensClear = async (p, holds, until, where) => {
  if (optionalScreenSet.entries.length === 0 || optionalScreenSet.closing) return 0;
  let closed = 0;
  optionalScreenSet.closing = true;
  try {
    // Screens stacked over each other close top first, one pass each, so at most one pass a screen.
    for (let pass = 0; pass < optionalScreenSet.entries.length; pass += 1) {
      let closedNow = 0;
      for (const entry of optionalScreenSet.entries) {
        if (Date.now() >= until) break;
        if (await optionalScreenClose(entry, p, holds, until, where, true)) closedNow += 1;
      }
      closed += closedNow;
      if (closedNow === 0) break;
    }
  } finally {
    optionalScreenSet.closing = false;
  }
  return closed;
};
// Before each action on page p, such as a click or a fill, Playwright runs the handler of a declared
// screen that shows there, which closes it as a wait would. The last waitForReady's control is what
// the action acts on.
const optionalScreenWatch = async (p) => {
  if (typeof p.addLocatorHandler !== "function") return;
  for (const entry of optionalScreenSet.entries) {
    if (entry.watched.has(p)) continue;
    const screens = optionalScreenOn(entry.screen, p);
    if (screens === undefined) continue;
    entry.watched.add(p);
    await p.addLocatorHandler(screens, async () => {
      if (optionalScreenSet.closing) return;
      optionalScreenSet.closing = true;
      try {
        await optionalScreenClose(entry, p, optionalScreenSet.focus, Date.now() + waitLimits.action, "before an action", false);
      } catch (error) {
        if (!waitContextLost(error)) optionalScreenNote(entry, "failed", "before an action", String(error?.message ?? error).slice(0, 200));
      } finally {
        optionalScreenSet.closing = false;
      }
    }, { noWaitAfter: true });
    optionalScreenSet.handlers.push({ page: p, locator: screens });
  }
};
// The screens of the consent platforms the runtime knows, each closed through its decline control.
const optionalScreenKnown = [
  { name: "consent banner", screen: (p) => p.locator("#onetrust-banner-sdk"), close: (p) => p.locator("#onetrust-reject-all-handler") },
  { name: "consent banner", screen: (p) => p.locator("#CybotCookiebotDialog"), close: (p) => p.locator("#CybotCookiebotDialogBodyButtonDecline") },
  { name: "consent banner", screen: (p) => p.locator("#didomi-notice"), close: (p) => p.locator("#didomi-notice-disagree-button") },
];
const optionalScreenRelease = async (set) => {
  for (const { page: p, locator } of set.handlers.splice(0)) await p.removeLocatorHandler(locator).catch(() => undefined);
  if (set.listener !== undefined) set.context?.off("page", set.listener);
  set.listener = undefined;
  set.entries = [];
};
const optionalScreens = async (screens, options = {}) => {
  const list = [screens].flat();
  const refuse = (what) => {
    throw new TypeError("optionalScreens " + what);
  };
  const spec = (value) => optionalScreenIsLocator(value) || typeof value === "function";
  for (const [index, entry] of list.entries()) {
    if (entry === null || typeof entry !== "object") refuse("needs { name, screen, close } for each screen");
    if (typeof entry.name !== "string" || entry.name.trim() === "") refuse("screen " + (index + 1) + " needs a name");
    if (!spec(entry.screen)) refuse('"' + entry.name + '" needs its screen as a Playwright locator or a function of the page');
    if (!spec(entry.close)) refuse('"' + entry.name + '" needs its close or decline control as a Playwright locator or a function of the page');
    if (entry.limit !== undefined && !(Number.isInteger(entry.limit) && entry.limit >= 1)) refuse('"' + entry.name + '" needs a limit of 1 or more');
  }
  if (options.budget !== undefined && !(Number.isInteger(options.budget) && options.budget >= 1)) refuse("needs a budget of 1 or more");
  if (options.budget !== undefined) optionalScreenSet.budget = options.budget;
  const added = list.map((entry) => ({ name: entry.name, screen: entry.screen, close: entry.close, limit: entry.limit ?? 3 }));
  if (options.known !== false && !optionalScreenSet.known) {
    optionalScreenSet.known = true;
    added.push(...optionalScreenKnown.map((entry) => ({ ...entry, limit: 2 })));
  }
  for (const entry of added) optionalScreenSet.entries.push({ ...entry, closed: 0, watched: new WeakSet(), noted: new Set() });
  // A set an earlier call declared on this browser context stops: each call declares its own.
  const context = page.context();
  const earlier = context[optionalScreenKey];
  if (earlier !== undefined && earlier !== optionalScreenSet) await optionalScreenRelease(earlier);
  context[optionalScreenKey] = optionalScreenSet;
  optionalScreenSet.context = context;
  for (const each of context.pages()) await optionalScreenWatch(each);
  if (optionalScreenSet.listener === undefined) {
    optionalScreenSet.listener = (opened) => {
      optionalScreenWatch(opened).catch(() => undefined);
    };
    context.on("page", optionalScreenSet.listener);
  }
  return {
    release: () => optionalScreenRelease(optionalScreenSet),
    closed: () => optionalScreenSet.entries.reduce((counts, entry) =>
      (entry.closed > 0 ? { ...counts, [entry.name]: (counts[entry.name] ?? 0) + entry.closed } : counts), {}),
  };
};
`;
