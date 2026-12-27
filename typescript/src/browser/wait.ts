import { timeoutDefaults } from "../runtime/deadline.js";
import { outcomeKindsCode, readyWaitCode } from "./action-waits.js";
import { formControlMessageWords } from "./form-controls.js";
import { optionalScreensCode } from "./optional-screens.js";

/**
 * What one outcome's locator matched at the last look: all its matches and the visible ones, and
 * after an `action`, how many visible ones are new or changed since before it.
 */
export interface OutcomeObservation {
  readonly count: number;
  readonly visible: number;
  readonly changed?: number;
}

/** When a progress sign was first and last seen, in milliseconds from the wait's start. */
export interface WaitProgressSign {
  readonly first: number;
  readonly last: number;
}

/**
 * What a wait saw of the page's progress: each kind of sign and when, how long ago the last one
 * was, the page's own requests still in flight, and how many repeating requests it ignored.
 */
export interface WaitProgress {
  readonly signs: Readonly<Record<string, WaitProgressSign>>;
  readonly quietSinceMs: number;
  readonly inflight: number;
  readonly ignoredRepeats: number;
}

/**
 * One entry of `waitReport()`: a wait this call ran and how it ended, in words and numbers, or an
 * optional screen (`optionalScreens`) the runtime closed, kept or refused to close, with its `screen`
 * and `where` it showed.
 */
export interface WaitRecord {
  readonly wait: "waitForOutcome" | "waitForRows" | "waitForValues" | "waitForChange" | "waitForReady" | "optionalScreens";
  readonly outcome?: string;
  readonly reason?: string;
  readonly screen?: string;
  readonly where?: string;
  readonly elapsedMs: number;
  readonly looks: number;
  readonly progress: string;
  readonly summary: string;
}

/**
 * `confirmCommit`'s answer (`confirmCommitCode`): whether a write's commit went through
 * (`done`), did not (`not_done`) or can't be told from the response and the page (`unclear`); its
 * status in the core notation, `queued` with the site's own word in `status_label` when the site
 * took the work to finish later, or `pending` with the site's text in `status_label` when the
 * in-between answer its wait named still showed as the wait ended; a sentence saying what
 * decided it; and `body`, the commit response's body as parsed JSON, when it read one of at most
 * 65,536 characters, such as the new record's id. `body` is not enumerable: read it in the call,
 * since an answer the call returns whole, or spreads, leaves it out.
 */
export interface CommitConfirmation {
  readonly state: "done" | "not_done" | "unclear";
  readonly status: "completed" | "queued" | "pending" | "failed" | "unconfirmed";
  readonly status_label?: string;
  readonly reason: string;
  readonly body?: unknown;
}

/**
 * The page-progress tracker every wait shares. A wait keeps going while the page shows progress
 * and fails once it has shown none for `noProgressMs`. Progress is any of:
 *
 * - the author's `loading` locator showing (for as long as it shows);
 * - a generic loading sign, within `region` when one is named, coming, going, or new: a busy
 *   region, an indeterminate progress bar, or a skeleton, shimmer, spinner or loader class (never
 *   on a form control) counts while it shows until it has held for `noProgressMs`, or in
 *   `waitForOutcome` after an action, for as long as it shows. Determinate
 *   bars (ratings, steps, meters) never count, and signs showing before the action in the same
 *   number, or class hints already there at the first look, are the page's own decoration. One
 *   page call counts them at each look; a sign element in content the browser skips rendering
 *   does not show, and a look whose count runs out of time takes the class hints as unchanged.
 *   `waitForRows` also counts a sign beside its rows (in their container or the element around
 *   it, never inside a row, and only when it is visible): one there before the action, in the
 *   same number, is the page's own; any other counts while it shows, until it and the rows have
 *   held for `noProgressMs` with no request the action started in flight;
 * - in `waitForOutcome` after an action, a countdown ticking, within `region` when one is named:
 *   a visible element whose own short text keeps its words while its numbers fall, read as a
 *   clock (0:10 to 0:09), such as a review step that submits on its own at zero. One showing
 *   before the action is the page's own, such as a hold timer, and never counts;
 * - DOM changes inside the author's `region` (never the whole page: carousels and ads never stop);
 * - one of the site's own `document`, `xhr` or `fetch` requests in flight (the site is
 *   `siteDomain`, else a conservative guess from the page's host). A request the action started
 *   counts until it ends, up to `lateFillCap`, and the page then gets `unchangedMs` to render its
 *   answer; any other counts for 10 s and keeps the page busy for 4 s, since long-polls and
 *   streams stay open. Beacons, images, fonts and media never count, and a request repeated with
 *   the same method, URL and body (numbers aside) at a steady interval is a poll and is ignored;
 * - the page's URL changing, or the page being replaced;
 * - the wait's own reads changing: an outcome's matches, rows or values filling or changing.
 *
 * Network activity alone never proves the content is coming; it only keeps a wait alive.
 */
const progressCode = String.raw`
const waitLimits = Object.freeze(${JSON.stringify({
  navigation: timeoutDefaults.navigation,
  action: timeoutDefaults.action,
  answer: timeoutDefaults.answer,
  answerCap: timeoutDefaults.answerCap,
  settle: timeoutDefaults.settle,
  unchanged: timeoutDefaults.unchanged,
  lateFillCap: timeoutDefaults.lateFillCap,
  pending: timeoutDefaults.pending,
})});
const waitRecords = [];
// Every wait this call ran, oldest first, each with a sentence saying how it ended.
const waitReport = () => waitRecords.map((record) => ({ ...record }));
const waitSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A promise, or fallback once ms have passed without it settling; its timer never outlives it.
const waitBounded = (promise, ms, fallback = undefined) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
    }),
  ]).finally(() => clearTimeout(timer));
};
// Whether a native dialog is open on the page, which stops its scripts. Playwright then answers a
// title at once, empty, while a read stays held; on a page that is only busy both wait, and the read,
// sent first, ends beside the title.
const waitDialogOpen = async () => {
  const read = page.evaluate(() => true).then(() => true, () => true);
  const title = await page.title().catch(() => undefined);
  return title === "" && !(await waitBounded(read, 250, false));
};
const waitSeconds = (ms) => (Math.max(0, ms) / 1000).toFixed(1) + " s";
// How many reads in a row the running wait lost to a closed target. waitProgress sets it to 0 as a
// wait starts, and again at the sample after a look that lost none.
let waitClosedLosses = 0;
// How many waits are running, from waitProgress to its stop: a plain check outside them takes the
// look for declared screens an action takes (optionalScreens), while one inside leaves it to the wait.
let waitsRunning = 0;
// A read the page cut short by replacing or removing what it read, so the next look reads again.
// A cross-site frame runs as a target of its own, and a read of one that went reports a closed
// target. While the call's page is open, that target was a frame of it, which goes once. A page
// that closed, such as a popup the wait reads, fails every look instead, so the third such read in
// a row throws.
const waitContextLost = (error) => {
  const message = String(error?.message);
  if (/Execution context was destroyed|Frame was detached/.test(message)) return true;
  if (!/Target page, context or browser has been closed|Target closed/.test(message) || page.isClosed()) return false;
  waitClosedLosses += 1;
  return waitClosedLosses < 3;
};
// Generic loading signs. A busy region or an indeterminate progress bar says the page is loading;
// a determinate bar (one with a value) is a rating, a step or a meter. A class that names a
// skeleton, shimmer, spinner or loader is only a hint, and never on a form control.
const waitLoadingSigns = '[aria-busy="true"], [role="progressbar"]:not([aria-valuenow], [aria-valuetext])';
const waitLoadingClasses =
  ':is([class*="skeleton" i], [class*="shimmer" i], [class*="spinner" i], [class*="loader" i]):not(input, select, textarea, button, option, [role="progressbar"])';
// How long one look's sign count may run in the page, which runs one call at a time, before it
// leaves the class hints uncounted.
const waitClassesBudgetMs = 250;
// Runs in the page, as page.evaluate(spec) or region.evaluateAll(elements, spec): how many generic
// loading signs and class hints show in the document or the region's elements, through open
// shadow roots, in one call, since a locator's count can cost a protocol call for each element it
// matches. A sign shows as a visible locator match does: rendered, not hidden by visibility, with
// a box, or for display: contents, a child element or text that shows. An element in content the
// browser skips rendering (content-visibility) does not show, and its box is never read: reading
// it would lay that content out, one element at a time. A display: contents sign is judged by its
// children even there, its text by a range's box, as the visible check judges it. A closed shadow
// root is out of page code's reach, so a sign inside one, which a Patchright locator could count,
// is not counted. Class hints left uncounted after the budget are null.
const waitSignsInPage = (first, second) => {
  const [roots, spec] = second === undefined ? [[document], first] : [first, second];
  const started = performance.now();
  const scopes = new Set(roots);
  for (const scope of scopes) {
    if (scope.shadowRoot) scopes.add(scope.shadowRoot);
    for (const node of scope.querySelectorAll("*")) if (node.shadowRoot) scopes.add(node.shadowRoot);
  }
  const boxed = (box) => box.width > 0 && box.height > 0;
  const textShows = (text) => {
    const range = text.ownerDocument.createRange();
    range.selectNode(text);
    return boxed(range.getBoundingClientRect());
  };
  const shows = (element) => {
    const rendered = typeof element.checkVisibility !== "function" ||
      element.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true });
    // Without a box: display: contents shows when a child element or text does; hidden or skipped
    // content does not.
    if (!rendered)
      return !element.checkVisibility() && getComputedStyle(element).display === "contents" &&
        [...element.childNodes].some((child) =>
          child.nodeType === Node.ELEMENT_NODE ? shows(child) : child.nodeType === Node.TEXT_NODE && textShows(child));
    return boxed(element.getBoundingClientRect());
  };
  const count = (selector, budgetMs) => {
    const seen = new Set();
    let shown = 0;
    for (const scope of scopes)
      for (const element of scope.querySelectorAll(selector)) {
        if (seen.has(element)) continue;
        seen.add(element);
        if (shows(element)) shown += 1;
        if (performance.now() - started > budgetMs) return null;
      }
    return shown;
  };
  // Countdown ticks, read when spec.countdown: an element whose own text is short and holds a
  // number is kept between looks. The same text with its numbers lower, read as a clock (0:10 to
  // 0:09), is a tick. The baseline look reads every element, however long that takes, and marks
  // what shows as the wait's own, such as a hold timer from before the action, which never ticks
  // for it and is not measured again while its text keeps its words. A later look reads no
  // further once past the budget.
  const ticks = () => {
    const timers = (globalThis[Symbol.for("pomerado.waitCountdowns")] ??= new WeakMap());
    const begun = performance.now();
    const seen = new Set();
    let ticked = 0;
    for (const scope of scopes) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
        if (!spec.baseline && performance.now() - begun > spec.budgetMs) return ticked;
        const element = text.parentElement;
        if (element === null || seen.has(element) || !/\d/.test(text.data)) continue;
        seen.add(element);
        let own = "";
        for (const child of element.childNodes) if (child.nodeType === Node.TEXT_NODE) own += child.data;
        own = own.trim();
        if (own.length > 80) continue;
        const shape = own.replace(/\d+/g, "#");
        const last = timers.get(element);
        const same = last?.shape === shape;
        if ((!spec.baseline && same && last.wait === spec.key) || !shows(element)) continue;
        const numbers = own.match(/\d+/g).map(Number);
        if (!spec.baseline && same) {
          const at = numbers.findIndex((value, index) => value !== last.numbers[index]);
          if (at >= 0 && numbers[at] < last.numbers[at]) ticked += 1;
        }
        timers.set(element, { shape, numbers, wait: spec.baseline ? spec.key : undefined });
      }
    }
    return ticked;
  };
  const counted = { signs: count(spec.signs, Infinity), classes: count(spec.classes, spec.budgetMs) };
  if (spec.countdown) counted.ticks = ticks();
  return counted;
};
const waitSignsSpec = { signs: waitLoadingSigns, classes: waitLoadingClasses, budgetMs: waitClassesBudgetMs };
// A request the wait's action started, while it ran or in the second after, is the answer on its
// way: it counts as progress and keeps the page busy until it ends, up to
// lateFillCap. Any other request counts as progress for up to 10 s, and keeps the page busy for up
// to 4 s (or the no-progress window when shorter): a long-poll or a stream stays open with nothing
// to come, and starts on its own.
const waitCausedMs = 1000;
const waitInflightMs = 10000;
const waitBusyRequestMs = 4000;
// The site's registrable domain, when the code gave none: the last two labels of the page's host,
// or three under a country's shared second level (example.co.uk, never co.uk). Pass the context's
// siteDomain, which the host computed with the public suffix list, to be exact.
const waitSiteDomain = (host) => {
  const labels = host.split(".");
  if (labels.length <= 2 || /^\d+$/.test(labels.at(-1))) return host;
  const shared = labels.at(-1).length === 2 &&
    /^(?:ac|co|com|edu|gen|go|gob|gov|gv|in|ind|info|int|lg|ltd|me|mil|ne|net|nhs|nic|nom|or|org|plc|sch|web)$/.test(labels.at(-2));
  return labels.slice(shared ? -3 : -2).join(".");
};
// What makes two requests the same one again: method, path, query and body, with every number
// (counters, timestamps, cache busters) read as the same.
const waitRequestKey = (request) => {
  const url = new URL(request.url());
  const body = String(request.postData() ?? "").slice(0, 4096).replace(/\d+/g, "#");
  let hash = 2166136261;
  for (let i = 0; i < body.length; i += 1) hash = Math.imul(hash ^ body.charCodeAt(i), 16777619);
  return request.method() + " " + url.origin + url.pathname + url.search.replace(/\d+/g, "#") + " " + (hash >>> 0).toString(36);
};
// A host that holds the page for work of its own while a call runs, such as a challenge check, and
// limits the extra time a call may take, reports both on globalThis.__pomeradoPageReady: held, the
// ms of its holds that ended (total) and when one still open began (since), and in its store, an
// AsyncLocalStorage, the call's state: the extra time it took (extra) and its limits per call
// (limits.callExtraMs), per execution (limits.executionExtraMs, with each execution's in spent)
// and before the browser ends the call (end less limits.callEndMarginMs). A wait's no-progress
// window leaves the time held out, and a wait past its end goes on for the time held since it
// began, taken from that extra time, never past its deadline. With no report, it times as before.
const waitHeldMs = () => {
  const held = globalThis.__pomeradoPageReady?.held;
  return typeof held?.total !== "number" ? 0 : held.total + (typeof held.since === "number" ? Date.now() - held.since : 0);
};
const waitProgress = (options = {}) => {
  const noProgressMs = options.noProgressMs ?? waitLimits.answer;
  const key = "pomerado.waitProgress." + Date.now() + "." + Math.random();
  waitClosedLosses = 0;
  waitsRunning += 1;
  let running = true;
  let closedAtSample = 0;
  let started = Date.now();
  // Requests that start before this are the action's: from the baseline look, taken just before
  // the action, to a second after it returned. A wait without an action causes none.
  let causedUntil = -Infinity;
  let acted = false;
  let lastProgress = started;
  // The host's held time as the wait began, at its last progress and at its last look, what the
  // wait took of it, the wait's end before it took any, and the call state it took it from.
  let heldFrom = waitHeldMs();
  let heldAtProgress = heldFrom;
  let heldAtSample = heldFrom;
  let heldGiven = 0;
  let heldBase;
  let heldHost;
  let signs = {};
  const mark = (kind, at = Date.now()) => {
    const sign = (signs[kind] ??= { first: at - started, last: at - started });
    sign.last = at - started;
    if (at > lastProgress) {
      lastProgress = at;
      heldAtProgress = waitHeldMs();
    }
  };
  const sameSite = (url) => {
    try {
      const host = new URL(url).hostname;
      const domain = options.siteDomain ?? waitSiteDomain(new URL(page.url()).hostname);
      return domain !== "" && (host === domain || host.endsWith("." + domain));
    } catch {
      return false;
    }
  };
  // The site's requests in flight, by request: when each started and what makes it the same again.
  const pending = new Map();
  const starts = new Map();
  const polls = new Set();
  let ignoredRepeats = 0;
  const onRequest = (request) => {
    if (!["document", "xhr", "fetch"].includes(request.resourceType()) || !sameSite(request.url())) return;
    const key = waitRequestKey(request);
    const now = Date.now();
    // A poll repeats the same request at a steady interval: from its third start, once two
    // intervals of at least 50 ms agree within half, it is ignored with every copy in flight.
    // Requests to one path that differ, such as an API's different queries, never are.
    const times = [...(starts.get(key) ?? []), now].slice(-3);
    starts.set(key, times);
    if (!polls.has(key) && times.length === 3) {
      const [first, second] = [times[1] - times[0], times[2] - times[1]];
      if (Math.min(first, second) >= 50 && Math.abs(first - second) <= Math.max(first, second) / 2) {
        polls.add(key);
        for (const [other, entry] of pending) if (entry.key === key) pending.delete(other);
      }
    }
    if (polls.has(key)) {
      ignoredRepeats += 1;
      return;
    }
    pending.set(request, { at: now, key, caused: now <= causedUntil });
    mark("site request");
  };
  // When the action's last request ended: the page then gets unchangedMs to render its answer.
  let causedEnded = -Infinity;
  // When the page first showed it reacted to the action: a request the action started got its
  // answer, or a look saw the URL change, the page replaced, the region changed, a loading sign
  // come or go, or the wait's own reads change. A wait without an action sees none.
  let reactedAt;
  const react = (at) => {
    if (acted && reactedAt === undefined) reactedAt = at;
  };
  const onDone = (request, answered) => {
    const entry = pending.get(request);
    if (entry === undefined) return;
    pending.delete(request);
    if (entry.caused) {
      causedEnded = Date.now();
      if (answered) react(causedEnded);
    }
    mark("site request");
  };
  const onFinished = (request) => onDone(request, true);
  const onFailed = (request) => onDone(request, false);
  page.on("request", onRequest);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);
  let url = page.url();
  // Generic signs, each kind with its count before the action (or, for class hints, at the first
  // look), its count at the last look and when that last changed. A sign counts while it shows
  // more than before, until its count has held for the no-progress window. A sign that stays is
  // part of the page. (waitForRows also judges the signs beside its rows: see listSigns.)
  const generic = {
    signs: { holdMs: noProgressMs, before: undefined, count: 0, changedAt: started, shows: false },
    classes: { holdMs: noProgressMs, before: undefined, count: 0, changedAt: started, shows: false, firstLook: true },
  };
  let loadingShows = false;
  let region = { count: 0, targets: 0 };
  // One look at the page's signs. The baseline look, taken before the action, notes them without
  // counting anything as progress.
  // Quiet time runs to the latest look that could see progress: the first look after the start
  // only installs the region's observer and notes the signs.
  let samples = 0;
  let sampledAt = started;
  const sample = async (changes = [], baseline = false) => {
    const now = Date.now();
    samples += 1;
    sampledAt = now;
    heldAtSample = waitHeldMs();
    // A look that lost a read to a closed target saw no progress by it. One that lost none ends
    // the run of such losses.
    if (waitClosedLosses > closedAtSample) changes = changes.filter((kind) => kind !== "page replaced");
    else waitClosedLosses = 0;
    closedAtSample = waitClosedLosses;
    // Every kind shows the page reacting but a site request still in flight, the responses a
    // response outcome saw, which count any response the page got, a beacon's or a poll's included,
    // and a panel the wait closed itself, which is the runtime's own click.
    const note = (kind) => {
      if (baseline) return;
      mark(kind, now);
      if (kind !== "site request" && kind !== "responses seen" && kind !== "panel closed") react(now);
    };
    for (const kind of changes) note(kind);
    if (page.url() !== url) {
      url = page.url();
      note("URL change");
    }
    for (const { at, caused } of pending.values())
      if (now - at < (caused ? waitLimits.lateFillCap : waitInflightMs)) {
        note("site request");
        break;
      }
    try {
      loadingShows = options.loading !== undefined && (await options.loading.filter({ visible: true }).count()) > 0;
      if (loadingShows) note("loading sign");
      // A generic sign counts when it comes or goes, and while it is new: see generic above. Both
      // kinds are counted in one page call; class hints left uncounted are no news at this look.
      // After an action, waitForOutcome's call also reads countdowns.
      const spec = options.whileSending && acted ? { ...waitSignsSpec, key, countdown: true, baseline } : waitSignsSpec;
      const counted = await (options.region === undefined
        ? page.evaluate(waitSignsInPage, spec)
        : options.region.evaluateAll(waitSignsInPage, spec));
      if (counted.ticks > 0) note("countdown");
      for (const [name, sign] of Object.entries(generic)) {
        // A count left undone is no news: the last count stands, so a sign showing keeps its
        // hold, and a baseline or first look notes nothing.
        const fresh = counted[name];
        if (fresh === null && (baseline || (sign.firstLook && sign.before === undefined))) continue;
        const count = fresh ?? sign.count;
        if (baseline || (sign.firstLook && sign.before === undefined)) {
          sign.before = count;
          sign.changedAt = now;
        } else {
          if (count !== sign.count) {
            sign.changedAt = now;
            note("loading sign");
          }
          sign.shows = count > (sign.before ?? 0) && now - sign.changedAt < sign.holdMs;
          if (sign.shows) note("loading sign");
        }
        sign.count = count;
      }
      if (options.region !== undefined) {
        const seen = await options.region.evaluateAll((elements, key) => {
          const state = (globalThis[Symbol.for(key)] ??= { count: 0, targets: new Set() });
          state.observer ??= new MutationObserver((records) => {
            state.count += records.length;
          });
          for (const element of elements)
            if (!state.targets.has(element)) {
              state.targets.add(element);
              state.observer.observe(element, {
                subtree: true,
                childList: true,
                characterData: true,
                attributes: true,
                attributeFilter: ["class", "hidden", "aria-busy", "aria-hidden", "src", "value", "disabled"],
              });
            }
          return { count: state.count, targets: state.targets.size };
        }, key);
        // The first look only installs the observer; a region that appears later is progress.
        if (seen.count !== region.count || (seen.targets !== region.targets && region.targets !== 0))
          note("region changes");
        region = seen;
      }
    } catch (error) {
      const closedBefore = waitClosedLosses;
      if (!waitContextLost(error)) throw error;
      if (waitClosedLosses === closedBefore) note("page replaced");
    }
  };
  const quietMs = () => (samples < 2 ? 0 : sampledAt - lastProgress - (heldAtSample - heldAtProgress));
  // How much longer a wait past its end, until, goes on: the time the host held the page since the
  // wait began that it has not taken yet, as far as the call's extra time allows (waitHeldMs), and
  // none when that ends before now. It takes it at once, and gives back what it didn't use as it
  // stops (heldReturn).
  const heldMore = (until) => {
    const ready = globalThis.__pomeradoPageReady;
    const call = ready?.store?.getStore?.();
    const spent = ready?.spent?.get?.(call?.execution) ?? 0;
    const ms = Math.floor(Math.min(waitHeldMs() - heldFrom - heldGiven, call?.limits?.callExtraMs - call?.extra,
      call?.limits?.executionExtraMs - spent, call?.end - call?.limits?.callEndMarginMs - until, (options.deadline ?? Infinity) - until));
    if (!(ms >= 1) || until + ms <= Date.now() || typeof ready.spent?.set !== "function") return 0;
    call.extra += ms;
    ready.spent.set(call.execution, spent + ms);
    heldBase ??= until;
    heldHost = { ready, call };
    heldGiven += ms;
    return ms;
  };
  const heldReturn = () => {
    if (heldHost === undefined) return;
    const { ready, call } = heldHost;
    const unused = heldGiven - Math.min(heldGiven, Math.max(0, Date.now() - heldBase));
    call.extra -= unused;
    ready.spent.set(call.execution, (ready.spent.get(call.execution) ?? 0) - unused);
    heldHost = undefined;
  };
  const causedInflight = () => {
    const now = Date.now();
    return [...pending.values()].some(({ at, caused }) => caused && now - at < waitLimits.lateFillCap);
  };
  const answerable = () => reactedAt !== undefined && Date.now() - started >= waitCausedMs && !causedInflight();
  return {
    // Before the action: what already shows is the page from before it.
    baseline: () => {
      acted = true;
      causedUntil = Infinity;
      // waitForOutcome counts a sign the action brought for as long as it shows: the page is
      // still sending.
      if (options.whileSending) for (const sign of Object.values(generic)) sign.holdMs = Infinity;
      return sample([], true);
    },
    // The budgets start once the action returns; requests it started stay in flight.
    begin: () => {
      started = Date.now();
      causedUntil = acted ? started + waitCausedMs : -Infinity;
      lastProgress = started;
      heldFrom = heldAtProgress = heldAtSample = waitHeldMs();
      heldGiven = 0;
      heldBase = undefined;
      signs = {};
      samples = 0;
    },
    // Without a baseline, a sign already showing at the first look is the page still loading.
    sample: (changes) => sample(changes),
    quietMs,
    heldMore,
    // Whether the page may have answered the action: it reacted, no request the action started is
    // still in flight, and waitCausedMs have passed since the action returned, so a request the page
    // sends that late still counts as the action's and holds the answer.
    answerable,
    // Whether the page answered the action: answerable, and since then no progress for quietFor, a
    // site request in flight or a loading sign showing included, up to the last look.
    answered: (quietFor) => answerable() && quietMs() >= quietFor,
    // A loading sign showing or a site request in flight, at the last look. waitForRows judges the
    // generic signs itself, beside its rows (pageSigns false).
    busy: (pageSigns = true) => {
      const now = Date.now();
      const busyRequestMs = Math.min(noProgressMs, waitBusyRequestMs);
      return loadingShows || (pageSigns && (generic.signs.shows || generic.classes.shows)) ||
        now - causedEnded < (options.unchangedMs ?? waitLimits.unchanged) ||
        [...pending.values()].some(({ at, caused }) => now - at < (caused ? waitLimits.lateFillCap : busyRequestMs));
    },
    // A request the action started still in flight.
    causedInflight,
    diagnostics: () => ({
      signs: Object.fromEntries(Object.entries(signs).map(([kind, sign]) => [kind, { ...sign }])),
      quietSinceMs: lastProgress - started,
      inflight: pending.size,
      ignoredRepeats,
    }),
    describe: () => {
      const entries = Object.entries(signs);
      const seen = entries.length === 0
        ? "no progress seen"
        : "progress seen: " +
          entries
            .map(([kind, { first, last }]) =>
              kind + " " + (last > first ? waitSeconds(first) + "–" + waitSeconds(last) : "at " + waitSeconds(first)))
            .join(", ") +
          "; last progress at " + waitSeconds(lastProgress - started);
      return seen + (ignoredRepeats > 0 ? "; ignored " + ignoredRepeats + " repeating requests" : "");
    },
    stop: async (inPage = true) => {
      if (running) waitsRunning -= 1;
      running = false;
      heldReturn();
      page.off("request", onRequest);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
      if (inPage && options.region !== undefined) {
        const cleanup = options.region
          .evaluateAll((elements, key) => {
            globalThis[Symbol.for(key)]?.observer?.disconnect();
            delete globalThis[Symbol.for(key)];
          }, key)
          .catch(() => undefined);
        let timer;
        await Promise.race([cleanup, new Promise((resolve) => { timer = setTimeout(resolve, 250); })]);
        clearTimeout(timer);
      }
    },
  };
};
const waitRecord = (record) => {
  waitRecords.push(record);
  return record;
};
`;

/**
 * The site's messages as `confirmCommit` reads and judges them, shared with a commit's
 * `waitForOutcome`: the words that say a write failed or was refused, the elements that may hold
 * the site's message, how many show each text, and which ones beyond those counts refuse the write
 * (`errors`, not done) or leave it open (`open`, unclear).
 */
const siteMessageCode = String.raw`
  // Words that say a write failed; "no errors" says none. Words that refuse a value prove nothing
  // on their own, nor do words a write may itself have meant, as declining or rejecting something.
  const errorWords = /\b(?:errors?|fail(?:s|ed|ure)?|invalid|forbidden|unauthori[sz]ed)\b/i;
  const noErrors = /\b(?:no|without|zero|0)\s+errors?\b/i;
  const refusalWords = /\b(?:required|must|cannot|can't|could not|couldn't|unable|not valid|please (?:enter|select|choose|provide|fill|complete|correct|try again))\b/i;
  const openWords = /\b(?:declined|rejected|denied)\b/i;
  const successWords = /\b(?:success(?:ful|fully)?|saved|created|updated|submitted|completed|confirmed|thank you)\b/i;
  // Words that say the site ended its session, so a write it meets was not done.
  const endedSession = /\bsession\s+(?:(?:has|had|was|is)\s+)?(?:expired|timed\s+out|ended)\b/i;
  const words = (value) => String(value).replace(/[_-]+/g, " ");
  const saysError = (value) =>
    typeof value === "string" && ((errorWords.test(words(value)) && !noErrors.test(words(value))) || endedSession.test(words(value)));
  const saysRefusal = (value) => typeof value === "string" && refusalWords.test(words(value));
  // Elements that may hold the site's message: alerts, assertive live regions, and anything styled
  // as an error.
  const messages =
    '[role="alert"], [role="alertdialog"], [aria-live="assertive"], [class*="error" i], [class*="danger" i], [class*="invalid" i]';
  // Runs in the page: each visible message with letters, outside links, buttons and labels and
  // wider than a pixel, its text (500 characters at most, unless whole), what its styling says (its
  // own or up to two elements around it), and whether it is an alert. Given the messages' and the
  // dialogs' selectors in place of whole, it reads the elements that match either in one call:
  // those that match each, as they are, and with ended, all of them whole and the page's text.
  const messagesInPage = function inPage(elements, whole) {
    if (typeof whole === "object" && whole !== null)
      return {
        messages: inPage(elements.filter((element) => element.matches(whole.messages))),
        dialogs: inPage(elements.filter((element) => element.matches(whole.dialogs))),
        ...(whole.ended ? { whole: inPage(elements, true), text: document.body?.innerText ?? "" } : {}),
      };
    const shows = (element) =>
      typeof element.checkVisibility === "function"
        ? element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        : element.getClientRects().length > 0;
    const styling = (element) => {
      const parts = [];
      for (let node = element, depth = 0; node instanceof Element && depth < 3; node = node.parentElement, depth += 1)
        for (const name of ["class", "data-type", "data-status", "data-variant", "data-severity"]) parts.push(node.getAttribute(name) ?? "");
      return parts.join(" ");
    };
    return elements.flatMap((element) => {
      if (element.closest('a, button, label, summary, input, select, textarea, option, [role="button"], [role="link"]') || !shows(element))
        return [];
      const box = element.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) return [];
      const text = String(element.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, whole ? undefined : 500);
      if (!/\p{L}/u.test(text)) return [];
      const style = styling(element);
      return [{
        text,
        errorStyle: /error|danger|invalid|fail/i.test(style),
        successStyle: /success/i.test(style),
        alert: element.matches('[role="alert"], [role="alertdialog"], [aria-live="assertive"]'),
      }];
    });
  };
  const neutralAlert = " (an alert that says neither error nor success)";
  // How many messages show each text.
  const messageCounts = (shown) => {
    const counts = new Map();
    for (const message of shown) {
      const text = message.text.toLowerCase();
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    return counts;
  };
  // The messages shown beyond as many as stale counted with each text, whatever element shows
  // them: one whose words refuse the write and say no success is an error; one that mixes them
  // with a success, says declined, rejected or denied, is styled as an error with no words of one,
  // or is an alert that says neither error nor success leaves the write open.
  const judgeMessages = (shown, stale) => {
    const errors = [];
    const open = [];
    const counted = new Map();
    for (const message of shown) {
      const text = message.text.toLowerCase();
      counted.set(text, (counted.get(text) ?? 0) + 1);
      if (counted.get(text) <= (stale.get(text) ?? 0)) continue;
      const refuses = saysError(message.text) || saysRefusal(message.text);
      const succeeds = message.successStyle || successWords.test(message.text);
      if (refuses && !succeeds) errors.push(message.text);
      else if (refuses) open.push(message.text + " (a success beside a refusal)");
      else if (openWords.test(message.text)) open.push(message.text);
      else if (message.errorStyle && !message.successStyle) open.push(message.text + " (styled as an error, with no words of one)");
      else if (message.alert && !succeeds) open.push(message.text + neutralAlert);
    }
    return { errors, open };
  };
`;

/**
 * `waitForOutcome`, unchanged in what it decides, now with a progress budget: it fails as
 * `outcome_unknown` once the page shows no outcome and no progress for `noProgressMs`, or as
 * `outcome_refused` after a commit's click when the page shows the site's refusal instead.
 */
const outcomeCode = String.raw`
// errors: the last error each check or URL function threw, if any, named after what it saw.
const outcomeWaitSeen = (observations, errors = new Map()) =>
  Object.entries(observations)
    .map(([name, observation]) => {
      const { kind, count, visible, changed, matched, invalid, seen } = observation;
      const threw = errors.has(name) ? ', last threw "' + outcomeWaitClean(String(errors.get(name)), 200) + '"' : "";
      if (kind === undefined || kind === "gone")
        return name + (kind === "gone" ? " (gone) " : " ") + visible + " visible of " + count +
          (changed === 0 && visible > 0 ? ", unchanged" : "");
      if (kind === "invalid") return name + " " + invalid + " invalid fields";
      if (kind === "url") return name + (matched ? " URL matched" : " URL not matched") + threw;
      if (kind === "check") return name + (matched ? " check true" : " check not true") + threw;
      if (kind === "announced") return name + (matched ? " announced" : " no matching announcement of " + seen + " seen");
      return name + (matched ? " " + kind + " matched" : " no matching " + kind + " of " + seen + " seen");
    })
    .join(", ");
// The outcomes' reads as the page shows them, for the reaction a look sees: a response outcome's
// count of responses seen counts every response the page gets, other sites' beacons and polls too.
const outcomeWaitPageReads = (observations) =>
  JSON.stringify(observations === undefined ? null
    : Object.fromEntries(Object.entries(observations).map(([name, observation]) =>
      [name, observation.kind === "response" ? { ...observation, seen: undefined } : observation])));
const outcomeWaitFailure = (reason, message, observations, extra) =>
  Object.assign(new Error(reason + message), {
    name: "OutcomeWaitFailure",
    reason,
    observations,
    ...extra,
  });
// What each visible element showed before the action, kept in the page by a key of this wait's
// own; a page the action replaced has none, so everything on it is new.
const outcomeWaitNote = (locator, key) =>
  locator.filter({ visible: true }).evaluateAll((elements, key) => {
    const noted = (globalThis[Symbol.for(key)] ??= new WeakMap());
    for (const element of elements) noted.set(element, element.innerText);
  }, key);
const outcomeWaitChanged = (locator, key) =>
  locator.filter({ visible: true }).evaluateAll((elements, key) => {
    const noted = globalThis[Symbol.for(key)];
    return elements.filter((element) => noted?.get(element) !== element.innerText).length;
  }, key);
// Reads the outcomes highest priority last, so a look that sees one also sees a higher one drawn
// in the same render. Locator and gone outcomes listed together are counted together: their
// counts go to the browser at once, highest priority last, so they cost one round trip however
// many there are. The browser runs a page's counts in the order sent, but a locator inside a frame
// first finds its frame, so its counts can run after counts sent later. So once a locator shows,
// or a gone outcome is gone, the outcomes above it are counted again: after its counts and, after
// an action, after a locator's read of whether it changed. What a look records of an outcome is
// then read after every lower one that shows or is gone. Any other outcome is read alone, in its
// place. The observations keep the listed order.
const outcomeWaitObserve = async (outcomes, key, state, events) => {
  const candidates = Array.isArray(outcomes) ? outcomes
    : Object.entries(outcomes).map(([name, locator]) => ({ name, kind: "locator", locator }));
  const observations = {};
  const count = (counted) => outcomeWaitSent(counted.map((candidate) => outcomeWaitCounts(candidate.locator)));
  let together = [];
  const readTogether = async () => {
    let counts = count(together);
    for (const [index, candidate] of together.entries()) {
      const counted = await counts[index];
      observations[candidate.name] = await outcomeWaitRead(candidate, state, key, events, counted);
      if (candidate.kind === "locator" ? counted.visible > 0 : observations[candidate.name].matched)
        counts = [...counts.slice(0, index + 1), ...count(together.slice(index + 1))];
    }
    together = [];
  };
  for (const candidate of [...candidates].reverse()) {
    if (candidate.kind === "locator" || candidate.kind === "gone") together.push(candidate);
    else {
      await readTogether();
      observations[candidate.name] = await outcomeWaitRead(candidate, state, key, events);
    }
  }
  await readTogether();
  return Object.fromEntries(candidates.map(({ name }) => [name, observations[name]]));
};
// How long a look the page holds up may still finish once a response or popup outcome arrived, and
// once the deadline passed.
const outcomeWaitGraceMs = 1000;
const outcomeWaitLateMs = 500;
// What a pending hold leaves of the call, whose end the runtime declares as __pomeradoCallEnds, for
// the code after the wait, such as confirmCommit's reads.
const outcomeWaitCallRoomMs = 5000;
// The site's messages as confirmCommit reads and judges them, for a commit's wait.
const outcomeWaitSite = (() => {
${siteMessageCode}
  // Whether a message says a success: words of one, and none of an error, a refusal, a decline
  // or a negation. Styling alone never does.
  const succeeds = (message) =>
    successWords.test(message.text) &&
    !(saysError(message.text) || saysRefusal(message.text) || openWords.test(message.text) || /\b(?:not|no|never)\b|n't\b/i.test(message.text));
  // Whether a message refuses only as a form's own check of a field does, such as "required" or
  // "please select": no words of an error, a decline or another choice, and none of a refusal once
  // a field check's are left out.
  const fieldCheckWords = /${formControlMessageWords.source}/gi;
  const fieldCheckOnly = (text) =>
    !saysError(text) && !openWords.test(text) && !/\b(?:another|different|later)\b/i.test(text) &&
    !saysRefusal(words(text).replace(fieldCheckWords, " "));
  // Whether a message says the site ended its session.
  const endsSession = (text) => endedSession.test(words(text));
  const dialogs = '[role="dialog"], dialog, [aria-modal="true"]';
  // In one page call, the site's messages, and its dialogs that say it ended the session (shown);
  // with ended, also whether the page's text, or the whole text of any message or dialog read the
  // way shown reads one, says the site ended its session (ended).
  const read = async (page, ended = false) => {
    const found = await page.locator(messages + ", " + dialogs).evaluateAll(messagesInPage, { messages, dialogs, ended });
    return {
      shown: [...found.messages, ...found.dialogs.filter((message) => endsSession(message.text))],
      ended: ended && [found.text, ...found.whole.map((message) => message.text)].some(endsSession),
    };
  };
  return { saysError, succeeds, fieldCheckOnly, endsSession, messages, messagesInPage, read, messageCounts, judgeMessages };
})();
// Other sites' hosts whose requests are a bot vendor's, a captcha's or an analytics service's
// beacons, never a site's write: each host and those below it, * one label, and with a path, only
// that path, or under it when it ends in a slash. Any other host, a payment service's included,
// may carry the write.
const outcomeWaitBeacons = [
  "perimeterx.net", "px-cloud.net", "px-cdn.net", "pxchk.net", "datadome.co", "captcha-delivery.com", "hcaptcha.com",
  "recaptcha.net", "www.google.com/recaptcha/", "challenges.cloudflare.com", "arkoselabs.com", "funcaptcha.com", "awswaf.com",
  "go-mpulse.net", "akstat.io", "google-analytics.com", "analytics.google.com", "doubleclick.net", "segment.io",
  "amplitude.com", "mixpanel.com", "heapanalytics.com", "hotjar.com", "hotjar.io", "fullstory.com", "clarity.ms", "sentry.io",
  "browser-intake-datadoghq.com", "nr-data.net", "sdk.*.braze.com", "www.facebook.com/tr", "bat.bing.com", "analytics.tiktok.com",
  "px.ads.linkedin.com",
];
const outcomeWaitBeacon = (url) =>
  outcomeWaitBeacons.some((entry) => {
    const [host, path] = entry.includes("/") ? [entry.slice(0, entry.indexOf("/")), entry.slice(entry.indexOf("/"))] : [entry, ""];
    return new RegExp("(?:^|\\.)" + host.replaceAll(".", "\\.").replace("*", "[^.]+") + "$").test(url.hostname) &&
      (path === "" || (path.endsWith("/") ? url.pathname.startsWith(path) : [path, path + "/"].includes(url.pathname)));
  });
// Whether this call already began a wait: in a commit's call only the first reads the site's
// refusal, and only with an action, since a later one's click came after the commit's.
let outcomeWaitBegun = false;
const waitForOutcomeResult = async (outcomes, options = {}) => {
  const names = Object.keys(outcomes ?? {});
  if (names.length === 0) throw new TypeError("waitForOutcome needs at least one outcome");
  const candidates = names.map((name) => outcomeWaitCandidate(name, outcomes[name]));
  const pendingNames = new Set(options.pending === undefined ? [] : [options.pending].flat());
  for (const name of pendingNames) {
    if (typeof name !== "string")
      throw new TypeError("waitForOutcome pending takes outcome keys, not locators: add the locator to the outcomes and name its key in pending");
    const kind = candidates.find((candidate) => candidate.name === name)?.kind;
    if (kind === undefined) throw new TypeError('waitForOutcome pending "' + name + '" names none of its outcomes');
    if (["response", "dialog", "popup"].includes(kind))
      throw new TypeError('waitForOutcome pending "' + name + '" names a ' + kind + " outcome; pending takes outcomes the page shows");
  }
  const timeout = options.timeout ?? waitLimits.answerCap;
  const noProgressMs = options.noProgressMs ?? waitLimits.answer;
  // The runtime declares __pomeradoCommitting on a commit's own call, the first after the script's
  // enteringCommit: there, the call's first wait, with an action, reads the site's refusal before
  // ending outcome_unknown.
  const committing = options.action !== undefined && !outcomeWaitBegun &&
    typeof __pomeradoCommitting !== "undefined" && __pomeradoCommitting === true;
  outcomeWaitBegun = true;
  const progress = waitProgress({ ...options, noProgressMs, whileSending: true });
  const events = outcomeWaitEvents(candidates);
  const state = {
    goneSeen: new Set(),
    goneSince: new Map(),
    invalidFields: new Map(),
    invalidBefore: new Map(),
    checked: new Map(),
    checkThrows: new Map(),
    checkErrors: new Map(),
    checkFailed: undefined,
    announcedText: new Map(),
    announceKey: candidates.some((candidate) => candidate.kind === "announced")
      ? "pomerado.outcomeAnnounce." + Date.now() + "." + Math.random() : undefined,
    urlBefore: undefined,
    actedAt: -Infinity,
    // Whether the reads before the action were given up, whether the outcomes' own then ended late,
    // and whether a document loaded since the action, as of the look's start.
    gaveUp: false,
    noted: false,
    loaded: false,
    messagesBefore: undefined,
    serverError: false,
    unanswered: new Set(),
  };
  let looks = 0;
  const finish = (fields, summary) =>
    waitRecord({
      wait: "waitForOutcome",
      ...fields,
      elapsedMs: Date.now() - begun,
      looks,
      progress: progress.describe(),
      summary: "waitForOutcome: " + summary + "; " + progress.describe(),
    });
  let begun = Date.now();
  let key;
  // How long the cleanup may take: 250 ms, and nothing past the wait's hard stop.
  let cleanupMs = () => 250;
  let stopWrites;
  try {
    if (options.action !== undefined) {
      key = "pomerado.outcomeWait." + Date.now() + "." + Math.random();
      // A page can't be read while a native dialog is open, and the action may be what closes it:
      // reads before the action that have not ended after 2 s are given up (gaveUp) when one is
      // open. What was sent still runs once it closes. With none open, the action waits for them.
      const readBy = Date.now() + 2000;
      const readBefore = async (reading) => {
        const ended = reading.then(() => true);
        ended.catch(() => undefined);
        if (state.gaveUp || (await waitBounded(ended, readBy - Date.now(), false))) return;
        state.gaveUp = await Promise.race([ended.then(() => false), waitDialogOpen()]);
        if (!state.gaveUp) await ended;
      };
      // What each outcome shows before the action, all read at once. The page's locator outcomes
      // are noted in one page call, which finds them all in one pass; one alone is noted as it is.
      // A locator that enters a frame, which a composite locator can't hold, one in another frame,
      // and one whose description hides what it is are each noted in a call of their own, and the
      // page's are noted one by one when their one call fails.
      const joined = [];
      let union;
      const alone = [];
      for (const candidate of candidates) {
        if (candidate.kind !== "locator") continue;
        const named = String(candidate.locator);
        try {
          if (!/^(?:locator|getBy\w+)\(/.test(named) || /contentFrame\(\)|frameLocator\(/.test(named)) throw new Error("own call");
          union = union === undefined ? candidate.locator : union.or(candidate.locator);
          joined.push(candidate.locator);
        } catch {
          alone.push(candidate.locator);
        }
      }
      const noting = outcomeWaitSent([
        ...(joined.length === 0 ? []
          : joined.length === 1 ? [outcomeWaitNote(union, key)]
          : [outcomeWaitNote(union, key).catch(() => Promise.all(joined.map((locator) => outcomeWaitNote(locator, key))))]),
        ...alone.map((locator) => outcomeWaitNote(locator, key)),
        ...candidates.map(async (candidate) => {
          if (candidate.kind === "gone" && (await candidate.locator.filter({ visible: true }).count()) > 0)
            state.goneSeen.add(candidate.name);
          if (candidate.kind === "invalid")
            state.invalidBefore.set(candidate.name, outcomeWaitInvalidKey(await candidate.locator.evaluateAll(outcomeWaitInvalidInPage)));
        }),
      ]);
      await readBefore((async () => {
        for (const noted of noting) await noted;
        state.noted = true;
      })());
      // How many of the site's messages show each text before a commit's click, as confirmCommit
      // notes them where it is pasted, in one page call given 2 s. A page it can't read then has
      // its messages read as none new.
      if (committing) {
        const both = await waitBounded(outcomeWaitSite.read(page, true).catch(() => undefined), state.gaveUp ? 0 : 2000);
        if (both !== undefined) state.messagesBefore = outcomeWaitSite.messageCounts(both.shown);
        // A session note before the click, in the page's text or whole in any message or dialog the
        // wait reads, says nothing of it; a page that can't tell counts as one.
        state.endedBefore = both?.ended ?? true;
        // A request that may write, to any host, sent from here on may still save the commit while
        // it has no answer, unless it went to another site's beacon host (writeOpen), and a server
        // error to any one may have come after the commit saved: as confirmCommit reads one, the
        // commit is then unclear, never refused.
        const writes = (request) => !["GET", "HEAD", "OPTIONS"].includes(request.method());
        const sent = (request) => {
          if (writes(request)) state.unanswered.add(request);
        };
        const answered = (response) => {
          state.unanswered.delete(response.request());
          if (response.status() >= 500 && writes(response.request())) state.serverError = true;
        };
        page.on("request", sent);
        page.on("response", answered);
        stopWrites = () => {
          page.off("request", sent);
          page.off("response", answered);
        };
      }
      state.urlBefore = page.url();
      if (state.announceKey !== undefined) await readBefore(page.evaluate(outcomeWaitAnnounceInPage, { key: state.announceKey, seed: false }));
      await readBefore(progress.baseline());
      state.actedAt = Date.now();
      // A click whose handler opens a native dialog does not return until the dialog is handled,
      // and the wait's dialog listener keeps Playwright from dismissing it: with a dialog outcome,
      // the wait goes on once the action returns or a dialog opens.
      // The action's own click keeps a screen holding what the wait reads, or what the last
      // waitForReady waited for (optionalScreens).
      const holds = candidates.flatMap((candidate) => (candidate.locator === undefined ? [] : [candidate.locator]));
      if (candidates.some((candidate) => candidate.kind === "dialog")) {
        const acting = Promise.resolve().then(() => optionalScreensActing(holds, options.action));
        acting.catch(() => undefined);
        const first = await Promise.race([acting.then(() => "acted"), events.dialogSignal.then(() => "dialog")]);
        if (first === "acted") await acting;
      } else await optionalScreensActing(holds, options.action);
    }
    progress.begin();
    begun = Date.now();
    // deadline, a Date.now() time such as the call's own, bounds the wait wherever the action left it.
    let until = Math.min(begun + timeout, options.deadline ?? Infinity);
    // Past the deadline, every page call shares outcomeWaitLateMs of grace and then ends: the wait
    // never outlasts hardStop, however long the page holds it.
    let hardStop = until + outcomeWaitLateMs;
    let pendingSince;
    const beforeStop = () => Math.max(0, hardStop - Date.now());
    cleanupMs = () => Math.min(250, beforeStop());
    const unchangedMs = options.unchangedMs ?? waitLimits.unchanged;
    const unchangedFrom = begun + unchangedMs;
    // A page or frame the action is replacing or removing can drop a look midway; the next look
    // reads the page again.
    // The page cannot always be read: a native dialog stops its scripts, and while a navigation
    // is pending Playwright cannot evaluate in it. A look the page holds up ends at the deadline
    // (with outcomeWaitLateMs of grace, so a look begun just before it finishes), at once for a dialog,
    // and outcomeWaitGraceMs after a response or popup outcome arrived, which then decides on the
    // outcomes the page announced as events.
    const unblocked = (reading) => {
      reading.catch(() => undefined);
      const bounded = waitBounded(reading, beforeStop());
      if (!candidates.some((candidate) => ["response", "dialog", "popup"].includes(candidate.kind))) return bounded;
      return Promise.race([
        bounded,
        events.dialogSignal.then(() => undefined),
        events.hitSignal.then(() => waitBounded(reading, Math.min(outcomeWaitGraceMs, beforeStop()))),
      ]);
    };
    const look = () => {
      state.checkFailed = undefined;
      state.loaded = events.loadedSince(state.actedAt);
      return unblocked(outcomeWaitObserve(candidates, key, state, events).catch((error) => {
        if (waitContextLost(error)) return undefined;
        throw error;
      }));
    };
    // The page's site at the click, the code's siteDomain or else a guess from its host. A page
    // with none, such as about:blank, has no other site's request.
    const siteAtClick = options.siteDomain ?? (() => {
      try {
        return waitSiteDomain(new URL(state.urlBefore).hostname);
      } catch {
        return "";
      }
    })();
    // Whether a request went to another site's beacon host, which never carries the site's write.
    const otherSitesBeacon = (request) => {
      try {
        const url = new URL(request.url());
        return siteAtClick !== "" && url.hostname !== siteAtClick && !url.hostname.endsWith("." + siteAtClick) && outcomeWaitBeacon(url);
      } catch {
        return false;
      }
    };
    // Whether a request that may write leaves the commit unclear: one unanswered, other than
    // another site's beacon, or a server error to any one.
    const writeOpen = () => state.serverError || [...state.unanswered].some((request) => !otherSitesBeacon(request));
    // Whether an outcome is the site's message, as a refusal is, unless it says a success: fields
    // marked invalid, a native dialog, an announcement, or an element that is, holds or sits in a
    // dialog or one of the site's messages as confirmCommit reads them, never a control or a frame.
    // An element gone since the look, one whose text can't be read yet, or a page that can't tell,
    // counts.
    const siteMessage = async (candidate) => {
      if (candidate.kind === "invalid") return true;
      if (candidate.kind === "dialog" || candidate.kind === "announced") {
        const text = candidate.kind === "dialog" ? events.hit(candidate.name)?.evidence?.message : state.announcedText.get(candidate.name);
        return !outcomeWaitSite.succeeds({ text: String(text ?? "") });
      }
      if (candidate.kind !== "locator") return false;
      const elements = candidate.locator.filter({ visible: true });
      const read = (reading) => waitBounded(reading.catch(() => undefined), Math.min(1000, beforeStop()));
      // The texts first: an element gone by the second read is gone from both.
      const shown = await read(elements.evaluateAll(outcomeWaitSite.messagesInPage));
      const placed = await read(elements.evaluateAll(
        (elements, selector) => ({
          count: elements.length,
          inMessage: elements.some((element) => element.closest(selector) !== null || element.querySelector(selector) !== null),
          control: elements.every((element) =>
            element.closest('a, button, label, summary, input, select, textarea, option, [role="button"], [role="link"], iframe, frame, object, embed') !== null),
        }),
        outcomeWaitSite.messages + ', [role="dialog"], dialog',
      ));
      if (shown === undefined || placed === undefined || placed.count === 0) return true;
      if (!placed.inMessage || placed.control) return false;
      return shown.length === 0 || !shown.every(outcomeWaitSite.succeeds);
    };
    // When a site's message first showed while a request that may write left the commit unclear.
    let heldSince;
    // After a commit's click, the site's messages new since it that confirmCommit would judge the
    // commit not done from, read once: undefined when none shows, the page can't be read, or a
    // request that may write leaves the commit unclear.
    const siteRefusal = async () => {
      if (state.messagesBefore === undefined || writeOpen()) return undefined;
      const shown = (await waitBounded(outcomeWaitSite.read(page).catch(() => undefined), Math.min(1000, beforeStop())))?.shown;
      // A form's own check of a field is the step's input, not the site's refusal, nor is a session
      // note once one showed before the click.
      const errors = shown === undefined ? []
        : outcomeWaitSite.judgeMessages(shown, state.messagesBefore).errors.filter((text) =>
          !outcomeWaitSite.fieldCheckOnly(text) && !(state.endedBefore && outcomeWaitSite.endsSession(text)));
      return errors.length === 0 ? undefined : [...new Set(errors)].map((text) => outcomeWaitClean(text, 500));
    };
    // early: the winner read as before the action and counted only because the page answered it.
    const result = (candidate, observations, evidence, early = false) => {
      const handles = events.hit(candidate.name)?.handles ?? {};
      // A native dialog stops the page, so the last look it allowed can predate an event outcome
      // that matched since, such as a save's response just before the dialog. Once a dialog opened,
      // each event outcome reads as it stands now, and those that matched besides the winner, the
      // dialog's own outcome included, are on the result and in the summary too.
      const evented = ["response", "dialog", "popup"];
      const dialogOpened = events.dialogOpen();
      const also = !dialogOpened ? []
        : candidates.filter((each) => each !== candidate && evented.includes(each.kind) && events.hit(each.name) !== undefined);
      const observed = !dialogOpened ? observations
        : Object.fromEntries(candidates.flatMap((each) =>
          evented.includes(each.kind) ? [[each.name, outcomeWaitEventRead(each, events)]]
            : observations[each.name] === undefined ? [] : [[each.name, observations[each.name]]]));
      const pending = pendingNames.has(candidate.name);
      const answer = {
        outcome: candidate.name,
        kind: candidate.kind,
        ...(pending ? { pending: true } : {}),
        afterMs: Date.now() - begun,
        looks,
        evidence,
        observations: observed,
      };
      for (const [name, value] of Object.entries(handles)) outcomeWaitHidden(answer, name, value);
      for (const each of also)
        for (const [name, value] of Object.entries(events.hit(each.name).handles))
          if (answer[name] === undefined) outcomeWaitHidden(answer, name, value);
      // A dialog that opened while the wait listened stays open whichever outcome won, and the
      // summary says so.
      if (answer.dialog === undefined) outcomeWaitHidden(answer, "dialog", events.dialog());
      finish(
        { outcome: candidate.name },
        '"' + candidate.name + '"' + (candidate.kind === "locator" ? "" : " (" + candidate.kind + ")") + " showed after " +
          (pending ? pendingSince - begun + " ms and was still pending after " : "") +
          answer.afterMs + " ms (" + looks + (looks === 1 ? " look)" : " looks)") +
          (early ? ", unchanged since the action, once the page had answered it and gone quiet" : "") +
          also.map((each) => '; "' + each.name + '" (' + each.kind + ") also matched").join("") +
          (answer.dialog === undefined ? "" : "; a native " + answer.dialog.type() + " dialog is left open on the result's dialog"),
      );
      return answer;
    };
    // The first look that shows an outcome decides: no second look confirms it. An answer from
    // before the action is kept out of that look by the stale rule below, not by a second look.
    let last;
    let signature;
    let pageSignature;
    let quietBefore = false;
    // A page load the action set off holds a url or check outcome up to the wait's end, never later
    // than outcomeWaitCallRoomMs before the call's own end.
    const loadHoldEnds = Math.min(until, typeof __pomeradoCallEnds === "number" ? __pomeradoCallEnds - outcomeWaitCallRoomMs : Infinity);
    // The url or check the page load last held back, as it was at that look.
    let lastHeld;
    while (true) {
      // A request the action started that was in flight as the look began counts as in flight for
      // that look's matches, even when it ends while the look runs.
      const inflightAtStart = progress.causedInflight();
      const observations = await look();
      events.rethrow();
      looks += 1;
      last = observations ?? last;
      // A match from before the action stays stale while a request the action started is in flight,
      // but only until the deadline less the unchanged window, so a match the wait returned before
      // such requests held it back still returns in time. One clock read serves this and the
      // deadline below, so the hold never outlasts the deadline even with no unchanged window.
      const now = Date.now();
      const holding = now < until - unchangedMs && (inflightAtStart || progress.causedInflight());
      let stale = now < unchangedFrom || holding;
      let answered = false;
      // With the page unreadable, a native dialog open included, only the outcomes the page
      // announced as events decide, in the listed order: a dialog outcome wins unless a response
      // or popup outcome listed before it already matched, and that one wins with the dialog held.
      const blocked = events.dialogOpen() || (observations === undefined && events.anyHit());
      // While a navigation the action set off is on its way, the elements shown are the old
      // document's, about to be replaced: a locator or invalid fields count only on the new one. An
      // address or check counts only once the new one has loaded, since the page may still move on,
      // such as an in-between page that sends itself on, up to loadHoldEnds.
      const navigating = key === undefined ? undefined : events.navigating(state.actedAt);
      const replacing = navigating === "replacing";
      const loading = navigating !== undefined && now < loadHoldEnds;
      const shows = (candidate, staleNow = stale) =>
        blocked ? ["response", "dialog", "popup"].includes(candidate.kind) && events.hit(candidate.name) !== undefined
          : !(replacing && (candidate.kind === "locator" || candidate.kind === "invalid")) &&
            !(loading && (candidate.kind === "url" || candidate.kind === "check")) &&
            outcomeWaitShows(candidate, observations?.[candidate.name], state, staleNow, now);
      // A url or check the page load holds back keeps the page from being quiet, and a check or URL
      // function that throws meanwhile fails nothing. A final one is kept, even once the page moves
      // on, so a look the page drops forgets nothing; an in-between one the code named in pending is
      // not.
      const heldHere = (candidate) => !blocked && loading && (candidate.kind === "url" || candidate.kind === "check") &&
        observations?.[candidate.name]?.matched === true;
      const heldNow = candidates.find((candidate) => !pendingNames.has(candidate.name) && heldHere(candidate));
      if (heldNow !== undefined)
        lastHeld = { candidate: heldNow, observations, evidence: await outcomeWaitEvidence(heldNow, observations[heldNow.name], state, events, now) };
      const heldBack = !blocked && loading && (lastHeld !== undefined || candidates.some(heldHere));
      // This look's progress sample. A look that decides nothing takes it after deciding.
      const current = JSON.stringify(observations ?? null);
      const reads = outcomeWaitPageReads(observations);
      let sampled = false;
      const sampleProgress = async () => {
        sampled = true;
        await unblocked(progress.sample(
          observations === undefined ? ["page replaced"]
            : signature === undefined || current === signature ? []
            : reads !== pageSignature ? ["outcome matches changing"] : ["responses seen"],
        ));
      };
      // Once the page answered the action, by reacting and then going quiet for the settle window, a
      // match from before it that still reads the same is its answer before the unchanged window
      // ends. A look whose only answer is such a match takes its sample first, so the quiet runs
      // past the look it decides on. An in-between answer the code named in pending, showing, says
      // the page is still working. An unchangedMs the code passed always holds in full.
      const final = (staleNow) => candidates.some((candidate) => !pendingNames.has(candidate.name) && shows(candidate, staleNow));
      const between = candidates.some((candidate) => pendingNames.has(candidate.name) && shows(candidate, true));
      if (stale && !holding && !blocked && !between && options.unchangedMs === undefined && progress.answerable() && !final(true) &&
          final(false)) {
        await sampleProgress();
        // An outcome the page announced as an event during the sample decides at the next look.
        if (events.dialogOpen() || events.anyHit()) continue;
        signature = current;
        pageSignature = reads;
        answered = progress.answered(waitLimits.settle);
        if (answered) stale = false;
      }
      // An in-between answer the code named in pending never decides while it shows: it holds the
      // wait for a final one, up to waitLimits.pending from the first look that shows it, never past
      // the deadline nor later than outcomeWaitCallRoomMs before the call's own end. One still
      // showing when the hold ends is the answer. One that showed before the action, unchanged, is
      // no answer to it and never holds the wait.
      const shown = candidates.find((candidate) => !pendingNames.has(candidate.name) && shows(candidate));
      const held = blocked ? undefined : candidates.find((candidate) => pendingNames.has(candidate.name) && shows(candidate, true));
      if (held !== undefined && pendingSince === undefined) {
        pendingSince = now;
        const callEnds = typeof __pomeradoCallEnds === "number" ? __pomeradoCallEnds - outcomeWaitCallRoomMs : Infinity;
        until = Math.max(until, Math.min(now + waitLimits.pending, options.deadline ?? Infinity, callEnds));
        hardStop = until + outcomeWaitLateMs;
      }
      if (shown !== undefined) {
        const observation = observations?.[shown.name];
        // Whether a look shows the winner more than once, every match visible or, after a commit's
        // click, every visible match new since the click, and no other outcome, a pending one from
        // before the action aside.
        const alone = (observed) => observed?.[shown.name]?.visible > 1 &&
          (committing ? observed[shown.name].changed : observed[shown.name].count) === observed[shown.name].visible &&
          !candidates.some((each) => each !== shown &&
            outcomeWaitShows(each, observed[each.name], state, stale || pendingNames.has(each.name), now));
        // A locator with more than one match decides only when it shows more than once, its visible
        // matches all read the same, and none is left from before the action beside a new one. While
        // no other outcome shows at this look and the next, since a look reads the outcomes listed
        // after the winner before it, matches that are all visible decide however they read, and
        // after a commit's click, visible matches all new since the click do instead.
        if (shown.kind === "locator" && observation.count > 1 && !(observation.visible > 1 &&
            !(observation.changed > 0 && observation.changed < observation.visible) &&
            ((alone(observations) && alone(await look())) ||
              (await waitBounded(outcomeWaitSameText(shown.locator).catch(() => false), Math.max(250, Math.min(1000, beforeStop())), false))))) {
          const failure = outcomeWaitFailure("outcome_ambiguous", ": " + outcomeWaitSeen(observations), observations, {
            outcome: shown.name,
          });
          finish({ reason: "outcome_ambiguous", outcome: shown.name }, failure.message);
          throw failure;
        }
        // After a commit's click, the site's message may be its refusal: while a request that may
        // write has no answer, it waits for one, up to noProgressMs, and decides as before once
        // answered. With none in time, or after a server error to one, the commit is unclear.
        if (committing && writeOpen() && (await siteMessage(shown))) {
          heldSince ??= now;
          if (!state.serverError && now - heldSince < noProgressMs && now < until) {
            await waitSleep(100);
            continue;
          }
          const failure = outcomeWaitFailure(
            "outcome_unknown",
            " after " + (Date.now() - begun) + ' ms: "' + shown.name + '"' + (shown.kind === "locator" ? "" : " (" + shown.kind + ")") +
              " showed " + (state.serverError ? "after a request that may write got a server error" : "while a request that may write had no answer") +
              "; " + progress.describe(),
            observations ?? last ?? {},
            { outcome: shown.name, progress: progress.diagnostics() },
          );
          finish({ reason: "outcome_unknown", outcome: shown.name }, failure.message);
          throw failure;
        }
        const evidence = await waitBounded(
          outcomeWaitEvidence(shown, observation, state, events, now),
          Math.max(250, until - Date.now()),
          {},
        );
        const early = answered && ["locator", "invalid"].includes(shown.kind) && observation !== undefined &&
          !outcomeWaitShows(shown, observation, state, true, now);
        return result(shown, observations ?? last ?? {}, evidence, early);
      }
      // Once the hold ends with no outcome showing, as when the page moved on to an address that
      // doesn't match, the final url or check it last held back is the answer.
      if (lastHeld !== undefined && !loading) return result(lastHeld.candidate, lastHeld.observations, lastHeld.evidence);
      if (events.unnamedDialog() !== undefined) {
        const opened = events.unnamedDialog();
        // After a commit's click, one that says the write failed is the site's refusal, as
        // confirmCommit reads such a dialog.
        const refused = committing && !writeOpen() && outcomeWaitSite.saysError(opened.message());
        const reason = refused ? "outcome_refused" : "outcome_unknown";
        const failure = outcomeWaitFailure(
          reason,
          " after " + (now - begun) + " ms: a native " + opened.type() + " dialog opened that no outcome names" +
            (refused ? ', saying "' + outcomeWaitClean(opened.message(), 160) + '"' : ""),
          last ?? {},
          refused ? { evidence: { type: opened.type(), message: outcomeWaitClean(opened.message(), 500) } } : {},
        );
        outcomeWaitHidden(failure, "dialog", opened);
        finish({ reason }, failure.message);
        throw failure;
      }
      // A check or URL function that threw a third time in a row at a look no outcome other than a
      // pending one shows at fails the wait.
      if (state.checkFailed !== undefined && !heldBack) throw state.checkFailed;
      // A look that decides nothing samples the page's progress, unless the early release above did.
      if (!sampled) {
        await sampleProgress();
        // An outcome the page announced as an event during the sample decides at the next look.
        if (events.dialogOpen() || events.anyHit()) continue;
        signature = current;
        pageSignature = reads;
      }
      // A declared optional screen that shows while no outcome does is closed, unless it holds an
      // outcome's element, and the next look reads what it uncovered.
      if (!blocked && observations !== undefined && held === undefined && now < until && optionalScreenSet.entries.length > 0) {
        let closed = 0;
        try {
          closed = await optionalScreensClear(page, candidates.flatMap((candidate) => (candidate.locator === undefined ? [] : [candidate.locator])),
            until, "during waitForOutcome");
        } catch (error) {
          if (!waitContextLost(error)) {
            finish({ reason: error.reason ?? "optional_screen_loop" }, error.message);
            throw error;
          }
        }
        if (closed > 0) {
          quietBefore = false;
          await unblocked(progress.sample(["panel closed"]));
          continue;
        }
      }
      // Past its end, a wait no pending answer holds goes on for the time the host held the page.
      if (now >= until && pendingSince === undefined) {
        const more = progress.heldMore(until);
        until += more;
        hardStop += more;
      }
      if (now >= until && held !== undefined) {
        const evidence = await waitBounded(
          outcomeWaitEvidence(held, observations[held.name], state, events, now),
          Math.max(250, until - Date.now()),
          {},
        );
        return result(held, observations, evidence);
      }
      if (now >= until) {
        const seen = last ?? (beforeStop() > 0 ? await look().catch(() => undefined) : undefined) ?? {};
        const failure = outcomeWaitFailure(
          "outcome_timeout",
          " after " + Math.round(Math.max(0, until - begun)) + " ms: " +
            (Object.keys(seen).length === 0 ? "the page could not be read" : outcomeWaitSeen(seen, state.checkErrors)) + "; " + progress.describe(),
          seen,
          { progress: progress.diagnostics() },
        );
        finish({ reason: "outcome_timeout" }, failure.message);
        throw failure;
      }
      // Nothing shows, not even an answer from before the action, and the page went quiet.
      // A quiet page fails only when the next look agrees, since the page may have answered
      // between this look's outcomes and its progress sample.
      const anyShown = candidates.some((candidate) =>
        state.gaveUp ? shows(candidate) : outcomeWaitShowsAny(candidate, observations?.[candidate.name]));
      const quiet = !anyShown && !heldBack && held === undefined && progress.quietMs() >= noProgressMs;
      if (quiet && !quietBefore) quietBefore = true;
      else if (quiet) {
        const seen = last ?? {};
        const refused = await siteRefusal();
        if (refused !== undefined) {
          const failure = outcomeWaitFailure(
            "outcome_refused",
            " after " + (Date.now() - begun) + " ms, no outcome showing, the page shows " +
              (refused.some(outcomeWaitSite.endsSession) ? "the site ended its session, " : "the site's refusal ") +
              refused.slice(0, 3).map((text) => '"' + outcomeWaitClean(text, 160) + '"').join(", ") + ": " +
              outcomeWaitSeen(seen, state.checkErrors) + "; " + progress.describe(),
            seen,
            { evidence: { messages: refused }, progress: progress.diagnostics() },
          );
          finish({ reason: "outcome_refused" }, failure.message);
          throw failure;
        }
        const failure = outcomeWaitFailure(
          "outcome_unknown",
          " after " + (Date.now() - begun) + " ms, " + Math.round(noProgressMs) + " ms without progress, no outcome showing: " +
            outcomeWaitSeen(seen, state.checkErrors) + "; " + progress.describe(),
          seen,
          { progress: progress.diagnostics() },
        );
        finish({ reason: "outcome_unknown" }, failure.message);
        throw failure;
      } else quietBefore = false;
      await waitSleep(100);
    }
  } catch (error) {
    // A dialog that opened while the wait listened stays open: the failure carries it too.
    if (error !== null && typeof error === "object" && error.dialog === undefined) outcomeWaitHidden(error, "dialog", events.dialog());
    throw error;
  } finally {
    events.stop();
    stopWrites?.();
    // With a native dialog open the page cannot run the cleanup; what it leaves is inert.
    const inPage = !events.dialogOpen();
    // A page held up by a pending navigation gets a moment; what it keeps is inert. The cleanups
    // go out at once.
    await Promise.all([
      ...[key, state.announceKey].filter((each) => each !== undefined && inPage).map((each) =>
        waitBounded(
          page.evaluate((key) => {
            globalThis[Symbol.for(key)]?.observer?.disconnect?.();
            delete globalThis[Symbol.for(key)];
          }, each),
          cleanupMs(),
        ).catch(() => undefined)),
      progress.stop(inPage && cleanupMs() > 0),
    ]);
  }
};
const waitForOutcome = async (outcomes, options = {}) => (await waitForOutcomeResult(outcomes, options)).outcome;
`;

/**
 * The page function `waitForRows` and `waitForValues` read values with, as source. `valueCode`
 * declares it as `waitReadInPage`, and the pager runs it inside its own look, so one read of the
 * page gives a step's rows with the controls around them.
 */
export const waitReadInPageCode = String.raw`(elements, spec) => {
  const loadingWords = /^(?:loading|updating|calculating|fetching|searching|please wait)\b/i;
  const visible = (element) =>
    typeof element.checkVisibility === "function" ? element.checkVisibility()
      : element.getClientRects().length > 0;
  const busy = (element, stop) => {
    for (let node = element, depth = 0; node instanceof Element && depth < 8; node = node.parentElement, depth += 1) {
      if (node.getAttribute("aria-busy") === "true") return true;
      if (/skeleton|shimmer/i.test(node.getAttribute("class") ?? "")) return true;
      if (node === stop) break;
    }
    return false;
  };
  const read = (element, field, stop, identity) => {
    if (!(element instanceof Element)) return { state: "absent" };
    const raw = field.attribute ? element.getAttribute(field.attribute) : visible(element) ? element.innerText : "";
    const value = String(raw ?? "").trim();
    const placeholder = field.placeholder ? new RegExp(field.placeholder.source, field.placeholder.flags) : undefined;
    if (value === "" || loadingWords.test(value) || /^[.…\s]+$/.test(value) || placeholder?.test(value))
      return { state: "loading" };
    if (!identity && busy(element, stop)) return { state: "loading" };
    return { state: "filled", value };
  };
  // How many loading signs show beside a list's rows: in the rows' container or the element around
  // it, never inside a row. A decoration lives in its card, while a list still loading shows its
  // spinner, skeleton or busy state beside the rows. A class hint that holds rows is their layout,
  // not a sign, and a sign kept in layout but invisible (visibility or opacity) does not show.
  const shown = (element) =>
    typeof element.checkVisibility === "function"
      ? element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      : element.getClientRects().length > 0;
  const listSigns = (rows, selectors) => {
    if (rows.length === 0) return 0;
    let common = rows[0].parentElement;
    while (common !== null && !rows.every((row) => common.contains(row))) common = common.parentElement;
    if (common === null) return 0;
    const outer = common.parentElement;
    const root = outer === null || outer === document.body || outer === document.documentElement ? common : outer;
    let count = 0;
    for (const element of [root, ...root.querySelectorAll(selectors.all)])
      if (
        element.matches(selectors.all) &&
        shown(element) &&
        !rows.some((row) => row.contains(element)) &&
        (element.matches(selectors.signs) || !rows.some((row) => element.contains(row)))
      )
        count += 1;
    return count;
  };
  if (spec.mode === "rows")
    return { signs: listSigns(elements, spec.signs), rows: elements.map((row) => {
      // A row's field is its first visible match, such as the price a responsive card shows
      // beside a hidden copy. Read text whose matches are all hidden is hidden, not loading: the
      // selector names the wrong copy, or the site shows it only on another layout.
      const at = (field) => {
        if (!field.selector) return row;
        const matches = [...row.querySelectorAll(field.selector)];
        return matches.find(visible) ?? (field.attribute || matches.length === 0 ? matches[0] : "hidden");
      };
      const take = (field, identity) => {
        const element = at(field);
        return element === "hidden" ? { state: "hidden" } : read(element, field, row, identity);
      };
      const fields = {};
      for (const [name, field] of Object.entries(spec.fields)) fields[name] = take(field, false);
      return { key: take(spec.key, true), fields };
    }) };
  const field = spec.field;
  const candidates = field.attribute ? elements : elements.filter(visible);
  if (candidates.length === 0) return { state: "absent" };
  if (field.all) {
    const values = candidates.map((element) => read(element, field, undefined, false));
    return values.some((value) => value.state !== "filled") ? { state: "loading" }
      : { state: "filled", value: values.map((value) => value.value) };
  }
  if (candidates.length > 1) return { state: "ambiguous", count: candidates.length };
  return read(candidates[0], field, undefined, false);
}`;

/**
 * `waitForRows`, `waitForValues` and `waitForChange`: wait for the values a tool returns to be
 * filled in and to read the same on two looks.
 */
const valueCode = String.raw`
// Runs in the page: reads each element's value, or says it is absent or still loading. A value is
// still loading when it is empty, reads as a loading word or only dots, matches the author's
// placeholder, or sits in an aria-busy, skeleton or shimmer element (up to its row).
const waitReadInPage = ${waitReadInPageCode};
// A field as the page code reads it: a CSS selector inside the row (or the row itself), or for
// waitForValues a Playwright locator, with an attribute to read instead of the text.
const waitFieldSpec = (field, where) => {
  const spec = typeof field === "string" ? { selector: field }
    : field !== null && typeof field === "object" && typeof field.evaluateAll === "function" ? { locator: field }
    : field !== null && typeof field === "object" ? field
    : undefined;
  if (spec === undefined) throw new TypeError(where + " needs a selector, a locator or { selector | locator, attribute }");
  const placeholder = spec.placeholder instanceof RegExp
    ? { source: spec.placeholder.source, flags: spec.placeholder.flags.replace("g", "") }
    : undefined;
  return {
    ...(spec.selector === undefined ? {} : { selector: spec.selector }),
    ...(spec.locator === undefined ? {} : { locator: spec.locator }),
    ...(spec.attribute === undefined ? {} : { attribute: spec.attribute }),
    ...(spec.all === true ? { all: true } : {}),
    ...(spec.optional === true ? { optional: true } : {}),
    ...(placeholder === undefined ? {} : { placeholder }),
  };
};
const valueWaitFailure = (reason, message, details) =>
  Object.assign(new Error(reason + message), { name: "ValueWaitFailure", reason, ...details });
const valueWaitRows = (list) =>
  list.length === 0 ? "" : (list.length === 1 ? " in row " : " in rows ") + list.slice(0, 10).join(", ") + (list.length > 10 ? " and " + (list.length - 10) + " more" : "");
// Runs the shared loop for a value wait: look, note progress, return once ready on two agreeing
// looks, fail once quiet or past the cap. evaluate() returns { ready, snapshot, filled, problems,
// result, settleMs }.
// evaluate's blocked says the wait still lacks what it reads, so a dismiss control may be clicked,
// and a declared optional screen (optionalScreens) closed unless it holds one of holds, the
// locators the wait reads.
const valueWaitLoop = async (wait, options, evaluate, timeoutDefault, holds = []) => {
  const timeout = options.timeout ?? timeoutDefault;
  const noProgressMs = options.noProgressMs ?? waitLimits.answer;
  const dismiss = options.dismiss === undefined ? [] : [options.dismiss].flat();
  for (const control of dismiss)
    if (control === null || typeof control !== "object" || typeof control.filter !== "function" || typeof control.click !== "function")
      throw new TypeError(wait + "'s dismiss takes the close or decline controls' Playwright locators");
  const progress = waitProgress({ ...options, noProgressMs });
  const dismissLimit = options.dismissLimit ?? 5;
  let dismissed = 0;
  let looks = 0;
  let begun = Date.now();
  // A screen the site shows only sometimes in front of what the wait reads, such as an offer, a
  // survey or an app prompt, is closed through the close or decline control the code names in
  // dismiss: only while the wait still lacks its values, up to dismissLimit clicks in all, each
  // given a moment to close. A click is progress, so the wait looks again at what it uncovered.
  const close = async (until) => {
    let clicked = false;
    for (const control of dismiss) {
      if (dismissed >= dismissLimit) break;
      if ((await control.filter({ visible: true }).count()) === 0) continue;
      const shown = control.filter({ visible: true }).first();
      dismissed += 1;
      clicked = true;
      const left = Math.max(1, until - Date.now());
      await optionalScreensHeld(() => shown.click({ timeout: Math.min(waitLimits.action, left) }).catch(() => undefined));
      await shown.waitFor({ state: "hidden", timeout: Math.min(1000, left) }).catch(() => undefined);
    }
    return clicked;
  };
  const finish = (fields, summary) =>
    waitRecord({
      wait,
      ...fields,
      elapsedMs: Date.now() - begun,
      looks,
      ...(dismissed > 0 ? { dismissed } : {}),
      progress: progress.describe(),
      summary: wait + ": " + summary + (dismissed > 0 ? ", " + dismissed + " closed through dismiss" : "") + "; " + progress.describe(),
    });
  try {
    await options.prepare?.();
    if (options.action !== undefined) {
      await progress.baseline();
      // The action's own click keeps a screen holding what the wait reads, or what the last
      // waitForReady waited for (optionalScreens).
      await optionalScreensActing(holds, options.action);
    }
    progress.begin();
    begun = Date.now();
    let until = begun + timeout;
    let candidate;
    let candidateAt = begun;
    let filled = -1;
    let quietBefore = false;
    while (true) {
      let state;
      try {
        state = await evaluate(progress);
      } catch (error) {
        if (!waitContextLost(error)) throw error;
        state = undefined;
      }
      looks += 1;
      const changes = [];
      if (state === undefined || state.blocked === true) {
        let closed = false;
        try {
          if (dismiss.length > 0 && dismissed < dismissLimit) closed = await close(until);
          if ((await optionalScreensClear(holds[0]?.page() ?? page, holds, until, "during " + wait)) > 0) closed = true;
        } catch (error) {
          if (error?.name === "OptionalScreenFailure") {
            finish({ reason: error.reason }, error.message);
            throw error;
          }
          if (!waitContextLost(error)) throw error;
        }
        if (closed) changes.push("panel closed");
      }
      if (state === undefined) changes.push("page replaced");
      else if (state.signs) changes.push("loading sign");
      else if (candidate !== undefined && state.snapshot !== candidate) {
        changes.push(state.filled > filled ? "values filling" : "values changing");
      }
      await progress.sample(changes);
      const now = Date.now();
      if (state !== undefined) {
        if (state.snapshot !== candidate) {
          candidate = state.snapshot;
          candidateAt = now;
        }
        filled = state.filled;
        // Readiness that depends on progress is judged after this look's sample.
        state.ready = typeof state.ready === "function" ? state.ready() : state.ready;
        if (state.ready && now - candidateAt >= state.settleMs) {
          finish({ outcome: "ready" }, state.summary(now - begun, looks));
          return state.result;
        }
      }
      if (now >= until) until += progress.heldMore(until);
      if (now >= until) {
        const problems = state?.problems ?? "the page was being replaced";
        const failure = valueWaitFailure(
          "values_timeout",
          " after " + Math.round(until - begun) + " ms: " + problems + "; " + progress.describe(),
          { progress: progress.diagnostics() },
        );
        finish({ reason: "values_timeout" }, failure.message);
        throw failure;
      }
      // A quiet page fails only when the next look agrees, as in waitForOutcome.
      const quiet = progress.quietMs() >= noProgressMs && !state?.ready;
      if (quiet && !quietBefore) quietBefore = true;
      else if (quiet) {
        const reason = state?.reason ?? "values_loading";
        const failure = valueWaitFailure(
          reason,
          " after " + (now - begun) + " ms, " + Math.round(noProgressMs) + " ms without progress: " +
            (state?.problems ?? "nothing read") + "; " + progress.describe(),
          { progress: progress.diagnostics() },
        );
        finish({ reason }, failure.message);
        throw failure;
      } else quietBefore = false;
      await waitSleep(100);
    }
  } finally {
    await progress.stop();
  }
};
const waitForRows = async (rows, fields, options = {}) => {
  const count = options.count;
  if (!Number.isInteger(count) || count < 1) throw new TypeError("waitForRows needs count, the number of rows you return");
  if (options.key === undefined) throw new TypeError("waitForRows needs key, the field that identifies a row");
  const key = waitFieldSpec(options.key, "waitForRows key");
  const spec = {
    mode: "rows",
    key,
    fields: Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, waitFieldSpec(field, "waitForRows field " + name)])),
  };
  const settle = options.stableMs ?? waitLimits.settle;
  const fewSettle = Math.max(settle, options.unchangedMs ?? waitLimits.unchanged);
  spec.signs = { all: waitLoadingSigns + ", " + waitLoadingClasses, signs: waitLoadingSigns };
  const noProgressMs = options.noProgressMs ?? waitLimits.answer;
  // The signs beside the rows. Those there before the action, in the same number, are the page's
  // own. One that came after it, or that shows without an action, counts while it shows, until it
  // and the rows have held unchanged for noProgressMs with no request the action started still in
  // flight: then it is decoration too, so a sign that never leaves costs one window, never the cap.
  let signsBefore = 0;
  let signsCount;
  let signsChangedAt = 0;
  let rowsSeen;
  let rowsChangedAt = 0;
  const prepare = async () => {
    await options.prepare?.();
    if (options.action !== undefined) signsBefore = (await rows.evaluateAll(waitReadInPage, spec)).signs;
  };
  return valueWaitLoop("waitForRows", { ...options, prepare }, async (progress) => {
    const { rows: read, signs: listSigns } = await rows.evaluateAll(waitReadInPage, spec);
    const identified = read.filter((row) => row.key.state === "filled");
    const hiddenKeys = read.flatMap((row, index) => (row.key.state === "hidden" ? [index + 1] : []));
    const taken = identified.slice(0, count);
    const loading = {};
    const hidden = {};
    const missing = {};
    let filledCount = 0;
    taken.forEach((row, index) => {
      for (const [name, value] of Object.entries(row.fields)) {
        if (value.state === "filled") filledCount += 1;
        else if (value.state === "loading") (loading[name] ??= []).push(index + 1);
        else if (spec.fields[name].optional) continue;
        else if (value.state === "hidden") (hidden[name] ??= []).push(index + 1);
        else (missing[name] ??= []).push(index + 1);
      }
    });
    const problems = [
      ...Object.entries(loading).map(([name, list]) => name + " still loading" + valueWaitRows(list)),
      ...Object.entries(hidden).map(([name, list]) => name + " hidden" + valueWaitRows(list)),
      ...Object.entries(missing).map(([name, list]) => name + " missing" + valueWaitRows(list)),
    ];
    const complete = problems.length === 0;
    const few = taken.length < count;
    if (hiddenKeys.length > 0) problems.push("key hidden" + valueWaitRows(hiddenKeys));
    const now = Date.now();
    if (listSigns !== signsCount) {
      signsCount = listSigns;
      signsChangedAt = now;
    }
    const rowsNow = JSON.stringify(taken);
    if (rowsNow !== rowsSeen) {
      rowsSeen = rowsNow;
      rowsChangedAt = now;
    }
    const listLoading = listSigns > signsBefore &&
      (now - Math.max(signsChangedAt, rowsChangedAt) < noProgressMs || progress.causedInflight());
    return {
      // No identified row is never an answer: an empty list is waitForOutcome's to decide. Fewer
      // rows than asked are an answer only once nothing shows the list is still loading.
      ready: () => complete && taken.length > 0 && (!few || (!listLoading && !progress.busy(false))),
      blocked: !complete || taken.length === 0,
      signs: listLoading,
      settleMs: few ? fewSettle : settle,
      filled: taken.length * 1000 + filledCount,
      // The rows are read before the signs beside them, so a loader leaving in between restarts
      // the settle, and the next look sees the rows it left for.
      snapshot: JSON.stringify([listSigns, taken]),
      // A needed field the page still lacks once it stopped changing is a page the code does not
      // match, not one still loading.
      reason: Object.keys(missing).length > 0 && Object.keys(loading).length === 0 && Object.keys(hidden).length === 0
        ? "page_mismatch" : "values_loading",
      problems:
        identified.length + " identified rows of " + read.length + ", needed " + count +
        (problems.length === 0 ? "" : "; " + problems.join("; ")),
      summary: (elapsed, looks) =>
        taken.length + " of " + count + " rows filled and holding after " + elapsed + " ms (" + looks + " looks)" +
        (few ? ", fewer rows than asked and the count held" : ""),
      result: {
        rows: taken.map((row) => ({
          key: row.key.value,
          ...Object.fromEntries(Object.entries(row.fields).map(([name, value]) => [name, value.state === "filled" ? value.value : null])),
        })),
        more: identified.length > count,
      },
    };
  }, waitLimits.lateFillCap, typeof rows?.page === "function" ? [rows] : []);
};
// Reads each named field once: its value, or that it is absent, ambiguous or still loading.
const valueWaitRead = async (specs) => {
  const read = {};
  for (const [name, spec] of Object.entries(specs))
    read[name] = await spec.locator.evaluateAll(waitReadInPage, { mode: "field", field: { ...spec, locator: undefined } });
  return read;
};
const valueWaitState = (specs, read) => {
  const problems = [];
  let filled = 0;
  let absent = false;
  for (const [name, value] of Object.entries(read)) {
    if (value.state === "filled") filled += 1;
    else if (value.state === "loading") problems.push(name + " still loading");
    else if (value.state === "ambiguous") problems.push(name + " matches " + value.count + " visible elements");
    else if (!specs[name].optional) {
      absent = true;
      problems.push(name + " missing");
    }
  }
  const values = Object.fromEntries(Object.entries(read).map(([name, value]) => [name, value.state === "filled" ? value.value : null]));
  return { problems, filled, absent, values, complete: problems.length === 0 };
};
const valueWaitSpecs = (fields, where) => {
  const specs = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, waitFieldSpec(field, where + " field " + name)]));
  for (const [name, spec] of Object.entries(specs))
    if (spec.locator === undefined) throw new TypeError(where + " field " + name + " needs a Playwright locator");
  if (Object.keys(specs).length === 0) throw new TypeError(where + " needs at least one field");
  return specs;
};
const waitForValues = async (fields, options = {}) => {
  const specs = valueWaitSpecs(fields, "waitForValues");
  const settle = options.stableMs ?? waitLimits.settle;
  return valueWaitLoop("waitForValues", options, async () => {
    const state = valueWaitState(specs, await valueWaitRead(specs));
    return {
      ready: state.complete,
      blocked: !state.complete,
      settleMs: settle,
      filled: state.filled,
      snapshot: JSON.stringify(state.values),
      reason: state.absent && state.problems.every((problem) => problem.endsWith(" missing")) ? "page_mismatch" : "values_loading",
      problems: state.problems.join("; "),
      summary: (elapsed, looks) => Object.keys(specs).length + " values filled and holding after " + elapsed + " ms (" + looks + " looks)",
      result: { values: state.values },
    };
  }, waitLimits.lateFillCap, Object.values(specs).map((spec) => spec.locator));
};
const waitForChange = async (fields, options = {}) => {
  const specs = valueWaitSpecs(fields, "waitForChange");
  if (options.before === undefined && options.action === undefined)
    throw new TypeError("waitForChange needs before (the values from before the choice) or action (the choice itself)");
  let before = options.before;
  if (before !== undefined && (before === null || typeof before !== "object" || Array.isArray(before) ||
      Object.keys(before).sort().join() !== Object.keys(specs).sort().join()))
    throw new TypeError("waitForChange's before must be the values object an earlier wait returned, with the same field names");
  const settle = options.stableMs ?? waitLimits.settle;
  const unchangedMs = options.unchangedMs ?? waitLimits.unchanged;
  const noProgressMs = options.noProgressMs ?? waitLimits.answer;
  return valueWaitLoop("waitForChange", {
    ...options,
    prepare: async () => {
      if (before === undefined) before = valueWaitState(specs, await valueWaitRead(specs)).values;
    },
  }, async (progress) => {
    const state = valueWaitState(specs, await valueWaitRead(specs));
    const changed = JSON.stringify(state.values) !== JSON.stringify(before);
    const quietFor = Math.min(unchangedMs, noProgressMs);
    let answered = false;
    // The same values count once nothing has shown progress for unchangedMs: a loading sign or
    // request that came after the choice must first go. Once the page answered the choice, by
    // reacting and then going quiet for the settle window, they count then. An unchangedMs the code
    // passed always holds in full.
    return {
      blocked: !state.complete,
      ready: () => state.complete && (changed || progress.quietMs() >= quietFor ||
        (answered = options.unchangedMs === undefined && progress.answered(Math.min(quietFor, waitLimits.settle)))),
      settleMs: changed ? settle : 0,
      filled: state.filled,
      snapshot: JSON.stringify(state.values),
      reason: state.absent && state.problems.every((problem) => problem.endsWith(" missing")) ? "change_unknown" : "values_loading",
      problems: state.problems.length > 0 ? state.problems.join("; ") : changed ? "values changed but not yet holding" : "values unchanged",
      summary: (elapsed, looks) =>
        (changed ? "values changed"
          : answered ? "values confirmed unchanged once the page answered the choice and went quiet for " + Math.min(quietFor, waitLimits.settle) + " ms"
          : "values confirmed unchanged after " + unchangedMs + " ms without progress") +
        ", after " + elapsed + " ms (" + looks + " looks)",
      result: { values: state.values, changed },
    };
  }, waitLimits.answerCap, Object.values(specs).map((spec) => spec.locator));
};
`;

/**
 * Page code for a Kernel call body, where `page` is in scope: paste it once at the top of the code
 * string, then wait with your verified Playwright locators. It declares the waits below, which share
 * one set of limits (`waitLimits`, from `timeoutDefaults`) and one progress budget, and
 * `waitReport()`.
 *
 * Every wait returns as soon as its condition holds: a ready page costs `waitForOutcome` one look,
 * and the value waits two looks `settle` (0.5 s) apart. While it waits it watches the page's
 * progress: the site's own loading sign passed as `loading`, for as long as it shows; a generic
 * sign (a busy region, an indeterminate progress bar, a skeleton, shimmer, spinner or loader class,
 * within `region` when named) only while it is new, so a decoration holds a wait for at most one
 * no-progress window, and one there before the action not at all (`waitForOutcome` counts one
 * its action brought for as long as it shows, and a countdown ticking that was not there before
 * the action, such as a review step that submits on its own at zero); DOM changes
 * inside the `region` you name; one of the site's own document or API requests in flight (beacons,
 * polls and long-open requests aside; pass the context's `siteDomain` to say which hosts are the
 * site's); the URL changing; and the wait's own reads filling or changing. It keeps waiting while progress
 * continues, up to `timeout`, and fails once nothing has progressed for `noProgressMs` (default
 * `answer`, 8 s). A failure is an `Error` with a `reason`, and a message that names the reason, what
 * each outcome or field showed (counts and states, never page text), which progress signs it saw
 * and when progress stopped. `waitReport()` returns one record per wait this call ran, each with a
 * `summary` sentence: return it from a probe to see how each wait ended.
 *
 * `waitForOutcome(outcomes, { action, pending, loading, region, siteDomain, noProgressMs, timeout,
 * unchangedMs }?)` waits for whichever of the page's possible answers appears, after a step whose
 * answer can vary, such as a search, a filter, a date pick or a submit, and returns its key.
 * `outcomes` names one locator per answer, highest priority first, such as `{ refused, failed,
 * unavailable, empty, results }`: when several show at once, the first listed wins, so list a
 * refusal, the site's error or a greyed-out choice before an empty state, and an empty state before
 * results. Each locator names one element, such as the results list rather than its rows. It only
 * observes: about every 100 ms it counts each locator's matches and its visible ones, every locator
 * at once, so a look costs one round trip to the browser however many it names, and it never
 * clicks, types or navigates itself. It answers at the first look that shows an outcome.
 * `timeout` (default `answerCap`, 30 s) is the hard cap, reached only while the page keeps
 * progressing or a page load holds a `url` or `check` (below).
 * `action` is the step itself, such as `() => apply.click()`, which it runs exactly
 * once, after noting what each outcome showed: a match that was visible before it, with the same
 * text, counts only once it has stayed so for `unchangedMs` (default 2000) and no request the
 * action started is still in flight, or was as the look began. Such a request holds it back for
 * at most `lateFillCap` (15 s), and never past `timeout` less `unchangedMs`, so the match still
 * counts before the timeout. Without an `unchangedMs` of the code's own, the match counts sooner
 * once the page answered the action: it reacted (a request the action started got its answer, the
 * URL changed, the page was replaced, the `region` changed, a loading sign came or went, or the
 * outcomes' matches changed) and then showed no progress for `settle` (0.5 s), no site request in
 * flight and no loading sign showing included, at least 1 s after the action returned. A page
 * that shows no reaction keeps the whole `unchangedMs`.
 * With a native dialog open, which keeps the page from being read, the `action`, such as the one
 * that answers it, runs once the reads before it have had 2 s. A match that may then be from before the action never counts,
 * and a wait that sees only such matches fails as one with no outcome showing.
 * `timeout`, `noProgressMs` and `unchangedMs` start once the action returns; `deadline`, a
 * `Date.now()` time such as the call's own, ends the wait by then however long the action took.
 * `pending` names the outcomes, one key or a list, that are the site's in-between answers to the
 * action, such as a save it is still processing, each one the page shows (never a response, dialog
 * or popup), and counting only once new or changed since the action. One never decides while it
 * shows: from the first look that shows one, the wait holds for a final outcome for `pending` (60 s) past it, or past
 * `timeout` when that ends later, never past `deadline` nor later than 5 s before the call's own
 * end. A final outcome wins at once. One still showing when the hold ends is the answer, with
 * `pending: true` on the result. Its
 * `OutcomeWaitFailure` has `observations` (`OutcomeObservation` by key) and one of these reasons:
 *
 * - `outcome_ambiguous`, when the winning outcome's locator matches more than one element, unless
 *   more than one is visible and the visible ones all read the same text or, while no other outcome
 *   shows, every match is visible, except after a commit's click (below), where the visible ones
 *   must instead all be new since it; its `outcome` is that key. Scope the locator, for example
 *   with `.filter({ visible: true })`.
 * - `outcome_unknown`, when no outcome shows and the page made no progress for `noProgressMs`: a
 *   challenge, the site's error or a layout the code does not handle, never slowness. Also, after a
 *   commit's click (below), when an outcome that is the site's message shows while a request that
 *   may write, sent since the click, has no answer: fields marked invalid, a dialog, an
 *   announcement, or an element, not a control or a frame, that is, holds or sits in a dialog, an
 *   alert or an error-styled message, unless its words say a success. Such an outcome waits up to
 *   `noProgressMs` for the answer and then decides as before, and fails so, with `outcome` naming
 *   it, when none comes in time, or at once after a server error to any request that may write.
 *   An unanswered request to a bot vendor's, a captcha's or an analytics service's beacon host on
 *   another site than the page's at the click (`siteDomain`, else a guess from its host) never
 *   carries the write, so it doesn't count: with only those unanswered and no server error, the
 *   outcome decides as with none. A server error to one still counts.
 * - `outcome_refused`, in place of `outcome_unknown`, when the wait's `action` is a commit's click
 *   (the call's first wait, with an `action`, in the call the script sends right after its
 *   `enteringCommit`, which the runtime declares as `__pomeradoCommitting`) and the page shows a
 *   message new since the click that `confirmCommit` judges not done from, or an open dialog new
 *   since then whose words say the site ended its session, or, with a dialog outcome named, a
 *   native dialog no outcome names says the write failed, as `confirmCommit` reads one. A message
 *   that refuses only as a form's own check of a field does, such as "required" or "please
 *   select", is not the site's refusal, nor are words saying the session ended once the page's
 *   text, or the whole text of a message or dialog it reads, said so before the click. A request
 *   that may write sent since the click keeps it `outcome_unknown` while it has no answer, unless
 *   it went to another site's beacon host, and once it got a server error, whatever its host. Its `evidence` has the site's words:
 *   `messages`, or the dialog's `type` and `message`. The runtime then puts the step back unsent,
 *   as `notCommitted(name, { siteRefused: true })` does. The wait takes its `action` for the commit's
 *   click, so pass the commit's click as the `action`: after a commit clicked outside a wait, the
 *   next wait's `action` would read as the commit's.
 * - `outcome_timeout`, when the page was still progressing at `timeout`.
 *
 * An outcome may also be an object naming one declared kind, raced beside the locators in the same
 * listed order, so a site that answers in a way the code did not expect still ends the wait:
 *
 * - `{ gone: locator, stableMs? }`: the element, visible before the action (or at a look), has
 *   had no visible match for `stableMs` (default 300), such as a form or a modal closing. A form
 *   redrawn in place within that time is not gone.
 * - `{ invalid: locator }`: a control inside it is marked invalid (`aria-invalid="true"`, the
 *   `is-invalid` class, or the browser's own check after a submit). Fields flagged before the
 *   action, and unchanged, follow the same `unchangedMs` rule as a locator.
 * - `{ url }`: the page's URL matches a string (the whole URL, its path, or path and query), a
 *   RegExp or a function of the `URL`. After an `action` it counts only once the page navigated,
 *   by a document load or a route change, so an edit page whose URL already matched waits. While
 *   a page load the action set off is on its way, it counts only once the new page has loaded,
 *   so an in-between page that sends itself on before then holds it too, up to the wait's end,
 *   never later than 5 s before the call's own end. One the hold kept back, unless `pending`
 *   names it, counts when the hold ends with no outcome showing, as when the page moved on to an
 *   address that doesn't match. A function that throws reads as not matched at that look, as a
 *   `check` that throws does.
 * - `{ response }`: a response arrived, from before the action, that a function of the Playwright
 *   `Response` accepts, or that matches `{ method, url, status, navigation }` (`status` a number,
 *   `[low, high]` or a function). It races the page's answers, so a request the site batches,
 *   caches or renames never hangs the wait: name one only for a write's commit request.
 * - `{ dialog: true | type | [types] }`: a native dialog opened, even one the action's own click
 *   raised. Page scripts stop while it is open, so it decides at once, in the listed order: a
 *   response or popup outcome listed before it that already matched still wins, else the dialog
 *   does. Once a dialog opened, every other response, dialog or popup outcome that matched is on
 *   the result too, such as `result.response`, and the summary says it also matched: prefer
 *   checking a response before reading a dialog as a refusal. The wait never accepts or dismisses
 *   it: a dialog that opened while it listened is on the result's or failure's `dialog`, whichever
 *   won, and the result's summary names it. Until it is handled, reads of the page or of a
 *   response's body wait, so prefer handing a dialog on `result.dialog` over before any other
 *   read. A dialog of a type no outcome names fails as `outcome_unknown` only when no response or
 *   popup outcome has already matched; otherwise that outcome wins with the dialog still open on
 *   `result.dialog`. An action still waiting to click when a dialog opens clicks once the dialog
 *   is handled, so handle it before ending the call.
 * - `{ popup: true | (page) => boolean }`: the page opened a new tab or window.
 * - `{ announced: string | RegExp }`: a live region (`aria-live`, or the role `alert`, `status`,
 *   `log` or `alertdialog`) announced matching text after the action, as a screen reader hears
 *   it. A toast that comes and goes between two looks still counts.
 * - `{ check: async () => value }`: a condition of your own, true once it returns a truthy value.
 *   It has no stale rule: one already true before the action wins at the first look, unless a
 *   page load the action set off holds it, as it holds a `url`. A look at
 *   which it throws reads it as not true. From its third throw in a row, a look at which no
 *   outcome other than a `pending` one shows fails the wait with that error; a wait that ends as
 *   `outcome_timeout`, `outcome_unknown` or `outcome_refused` names the last error it threw.
 *
 * `waitForOutcomeResult(outcomes, options?)` is the same wait returning `OutcomeResult`: the
 * winning `outcome` and its `kind`, `afterMs`, `looks`, the `observations`, and `evidence` of what
 * showed it (a locator's visible text, the invalid fields' labels and messages, the URL reached,
 * the response's method, URL and status, the dialog's type and message). The winning Playwright
 * `response`, `dialog` or popup `page` is on the result too, kept off its JSON. Every listener
 * the losing outcomes used is removed before it returns or throws.
 *
 * `waitForRows(rows, fields, { count, key, ...options })` waits until the first `count` identified
 * rows have every field filled and read the same on two looks `stableMs` apart (default `settle`,
 * 0.5 s), and returns `{ rows: [{ key, ...fields }], more }`. `rows` is a locator for every row;
 * `key` and each field are a CSS selector inside the row, or `{ selector, attribute, optional,
 * placeholder }` (no selector reads the row itself), read from its first visible match; a needed
 * text field whose matches are all hidden is reported `hidden`. A row without a key is a
 * placeholder slot and is skipped. When fewer identified rows than `count` exist, it returns them
 * once their count and values held for `unchangedMs`, no loading sign beside the rows still counts,
 * no request the action started is in flight, and no other site request started under 4 s ago is;
 * no identified row at all
 * is never an answer, so decide an empty list with `waitForOutcome` first. Options also take
 * `action` (run once first, such as a "load more" click), `loading`, `region`, `siteDomain`,
 * `noProgressMs` and `timeout` (default `lateFillCap`, 15 s).
 *
 * `waitForValues(fields, options?)` waits until each named field (a Playwright locator, or
 * `{ locator, attribute, all, optional, placeholder }`) is filled in and the values read the same
 * on two looks, and returns `{ values }`. `all` reads every visible match as a list.
 *
 * `waitForChange(fields, { before, action, ...options })` waits, after a choice, for the values
 * that depend on it: it returns `{ values, changed }` once they differ from `before` (or from what
 * they were before `action` ran) and hold, or once they stayed the same for `unchangedMs` with no
 * progress sign showing, so a loading sign or request the choice started must first go. After an
 * `action`, and without an `unchangedMs` of the code's own, the same values count sooner once the
 * page answered the choice as `waitForOutcome` reads an answer: it reacted, then showed no progress
 * for `settle` (0.5 s), at least 1 s after the action returned.
 *
 * `waitForRows`, `waitForValues` and `waitForChange` also take `dismiss`, the close or decline
 * controls of screens the site shows only sometimes in front of what they read, such as an offer to
 * add more items on an order's confirmation, a survey or an app prompt, and `dismissLimit` (5). While
 * the wait still lacks a value or row it reads, it clicks one that shows, up to `dismissLimit` times
 * in all, and looks again. Name only a control that closes or declines, never one that accepts, adds,
 * removes, cancels, pays, submits or saves. Prefer declaring such a screen in `optionalScreens`,
 * which also closes it before actions and in every other wait.
 *
 * `waitForReady(control, { overlays, expand, dismiss, pending, until, editable, stableMs,
 * dismissLimit, watch, deadline, ...options })` waits before an action until the control's one visible
 * match is attached, visible, enabled (and not read-only when `editable`), not busy (no
 * `aria-busy` around it, no spinner inside it), in the same place on two looks, and what a click
 * at its centre would hit is the control itself, not an overlay. It also waits while an `overlays`
 * locator shows, while `pending` (a function run in the page, such as
 * `() => window.jQuery?.active ?? 0`) returns a truthy count, and until `until()` is true. A
 * `pending` or `until()` that throws holds the control back at that look; its third throw in a row
 * fails the wait with that error, and a wait that ends not ready names the last error it threw. Once
 * anything held it back, ready must hold for `stableMs` (default `settle`), so a spinner that
 * flickers off between two requests does not count as gone. `expand` names the toggle of the
 * control's section: it clicks it once while the control is hidden and the toggle says the
 * section is collapsed (`aria-expanded` false, or the summary of a closed `details`), so it never
 * closes an open one. `dismiss`
 * names the close or skip controls of panels that open on their own, such as a tour, a what's-new
 * dialog or a cookie banner: it clicks one that shows while the control is missing, hidden,
 * ambiguous or covered, up to `dismissLimit` (5) times, and once
 * ready keeps a Playwright locator handler on each, so one that opens later is closed before the
 * next action, until `result.release()` or `dismissLimit` uses (`watch: false` skips it). It
 * returns `ReadyResult`, and fails as a `ReadyWaitFailure` with `blockers` and a message naming
 * what held it back last: `not_ready` once nothing progressed for `noProgressMs`, `ready_timeout`
 * at `timeout` (default `answerCap`), `ready_ambiguous` when more than one visible element
 * matches, unless all are links that open the same other page the same way.
 *
 * A value is still loading, never absent, while it is empty, reads as a loading word or only dots,
 * matches the field's `placeholder` pattern, or sits in an `aria-busy`, skeleton or shimmer
 * element. An `optional` field may be absent and is then `null`; a needed one may not. A value
 * still loading when progress stops fails with `values_loading`, whether optional or not; a needed
 * one missing then, when only missing ones held the wait back, with `page_mismatch`;
 * `change_unknown` when waitForChange's fields are missing; `values_timeout` at the cap. Each is a
 * `ValueWaitFailure`.
 *
 * `await optionalScreens([{ name, screen, close, limit }], { budget, known })` declares, once at the
 * top of a call's code, the screens the site shows only sometimes, at any point of the flow and in any
 * order: a consent banner, a promotion, an offer to add more items, an app prompt, a survey, a chat
 * widget. `screen` recognizes one specific screen (a role and its name, not every dialog) and `close`
 * names its close or decline control, each a Playwright locator on its own page, or a function of a
 * page that gives one on every page of the browser context, new tabs included. Wherever one shows,
 * the runtime closes it through that control: before each action on its page (a Playwright locator
 * handler, so before a click, a fill or a press), before a locator's `count()`, `isVisible()` or
 * `isHidden()` made outside a wait, and while `waitForReady`, `waitForOutcome`,
 * `waitForRows`, `waitForValues` or `waitForChange` is held back, which then looks again at what it
 * uncovered. Screens stacked over each other close top first. Each screen is closed at most `limit`
 * (3) times and the call at most `budget` (20) times; a screen that shows again after that while a
 * wait is held back fails it as an `OptionalScreenFailure`, `optional_screen_loop`.
 *
 * Before it clicks, the runtime checks only this, and guarantees nothing more: the recognizer matches
 * exactly one visible element and the control is inside it; it is, or sits in, a dialog, a modal or a
 * fixed or sticky element; it holds none of the running wait's locators, nor the control the last
 * `waitForReady` waited for until a wait's action has run (the target of a raw click or fill is not
 * known to it); none of the other controls in the dialog or overlay it is, or sits in, reads as a
 * decision (place, pay, buy, book, confirm, submit, sign, transfer, remove, delete, cancel an order,
 * in English, Spanish, French, German, Italian, Portuguese or Dutch); and a click on the control
 * submits no form, through what it holds or labels either, and its label and its visible text are
 * each a close glyph, or start with a word that closes or declines
 * in those languages (close, no, not now, skip, reject, later, continue without) and holds no word
 * that acts or decides. Every other control is refused, one with no name included. A screen that
 * fails a check stays, and the step goes on or fails as it would without it; it is not read again
 * until something in it changes. The submit check reads the elements a click goes through, never
 * what the page's own script does on it (such as requestSubmit()), a frame under the control or
 * where a link goes. Names are read as words, so a decision worded another way is not
 * seen as one: the recognizer must name the specific screen. The look reads the page's own document,
 * so a screen inside a shadow root may be missed.
 *
 * With `known` (default true) the set also holds the banners of common consent platforms
 * (`consentBanners`), found only by each platform's own ids and selectors, never by how an overlay
 * looks, and closed only through its reject control, never one that submits a form or
 * whose name accepts, acts or decides.
 * `waitReport()` has a record (`wait: "optionalScreens"`, with `outcome`, `reason`, `screen` and
 * `where`) for each close, and for the first time a screen was kept, refused or ended the wait. It
 * returns `{ release, closed }`: `release()` removes the handlers and empties the set, and `closed()`
 * counts the closes by screen name. A set stops when its call's time is up, or when a later call
 * pastes `waitCode` on the same browser context.
 */
export const waitCode = `${progressCode}${optionalScreensCode}${outcomeKindsCode}${outcomeCode}${valueCode}${readyWaitCode}`;

/**
 * `waitForOutcome` alone, for code written against the first release of it: it declares only the
 * names that release declared (`waitForOutcome`, `outcomeWaitFailure`, `outcomeWaitNote`,
 * `outcomeWaitChanged` and `outcomeWaitObserve`), keeping every other helper inside, so code that
 * pastes it beside helpers of its own still parses. New code pastes `waitCode` instead; never both.
 */
export const outcomeOnlyWaitCode = `
const { outcomeWaitFailure, outcomeWaitNote, outcomeWaitChanged, outcomeWaitObserve, waitForOutcome } = (() => {
${progressCode}${optionalScreensCode}${outcomeKindsCode}${outcomeCode}
return { outcomeWaitFailure, outcomeWaitNote, outcomeWaitChanged, outcomeWaitObserve, waitForOutcome };
})();
`;

/**
 * `confirmCommit(outcome, page)`, pasted after `waitCode` in a write's commit call, just before the
 * click's wait. It declares that one name, its helpers inside, so code that pastes `waitCode`
 * beside a `confirmCommit` of its own still parses. It uses `page`, and `waitCode`'s `waitLimits`,
 * `waitBounded`, `waitDialogOpen`, `waitSleep`, `outcomeWaitClean` and `outcomeWaitInvalidInPage`. Pasting it notes
 * the page's address, how many messages show each text, and its flagged fields as they stand.
 * After, as many messages with a text as showed it then are stale, whatever element or page shows
 * them, so a page that draws its messages again, or a redirect to a page with the same banner,
 * adds no error, while one more message with an old text is new.
 *
 * It judges the commit from the `{ response }` answer of the click's `waitForOutcomeResult` and
 * the page, and returns `CommitConfirmation`, plain data a call can return, with the response's
 * JSON body as `body` when it read one of at most 65,536 characters, which the call reads itself.
 * It never marks a write done or not done without proof: whatever the response and the page leave
 * open is `unclear`.
 *
 * - A 4xx response, or one below 200, is `not_done`; a 5xx is `unclear`, since a server can fail
 *   after it saved; a 201 with a Location is `done` at once. Otherwise a bot check's challenge
 *   (`cf-mitigated: challenge`), or a whole HTML page (from `<!doctype html` or `<html`) in answer
 *   to a request whose `Accept` or `Content-Type` names JSON and whose `Accept` names no HTML, is
 *   `unclear` at any status below 500, since it is not the site's answer. A 3xx whose Location is
 *   the page that posted (same path), or whose query names an error or failure, is `unclear`
 *   unless the page shows an error.
 * - A 2xx body that reads as JSON is `not_done` for a success field (`success`, `succeeded`,
 *   `isSuccess`, any case) that is false, `"false"`, 0 or `"no"` or holds an error word, `ok:
 *   false`, an error field holding an error (not empty, and not a word for none such as "No
 *   error"), a status of 400 or more, or an error word in a status or message. An error field is
 *   any named for errors up to two levels down, and `error`, `errors` or `userErrors` up to four;
 *   true counts only under `error`, `errors` or `hasError(s)`, and a setting such as
 *   `notifyOnError` is never one. It is `unclear` for a success field holding anything but true,
 *   `"true"`, 1, `"yes"`, `"ok"` or `"success"`, or a status or message that refuses a value
 *   ("required", "unable", "could not") or says declined, rejected or denied, words a write may
 *   itself have meant. A string holding JSON, as in `{ d: "..." }`, is read too. A body that is
 *   neither JSON nor HTML, or can't be read within 1 s, is `unclear`; a 3xx's or an empty one is no
 *   body.
 * - The page then gets the settle window (`settle`, 0.5 s). A field newly marked invalid, or a
 *   message whose text is new with words of an error or a refusal, is `not_done`, whatever the
 *   body's message said. A message is an alert, an assertive live region or anything styled as an
 *   error, with letters, outside links, buttons and labels, and not one only a screen reader hears.
 *   A new message styled as an error with no such words, one that mixes them with a success, one
 *   that says declined, rejected or denied, an alert that says neither error nor success, or a
 *   field still marked invalid as before, is `unclear`.
 * - Otherwise the commit is `done`: `queued` for a 202, or a body whose status says queued, pending
 *   or processing, with that word as `status_label`, else `completed`. An outcome with no response
 *   is `not_done` when the page shows a new error, else `unclear`, except a `pending` answer still
 *   showing when its wait ended: that is `done` and `pending`, with its text as `status_label`,
 *   unless the page shows a new message other than an alert. A native dialog that opened
 *   during the wait and says the write failed is `not_done`, unless the response is a 5xx or
 *   proves a record (a 201 with a Location): that is `unclear`, naming both. While one stays open
 *   the page can't be read, which is `unclear`.
 *
 * It never clicks, and it reads the body for at most 1 s and the page for at most about 2 s.
 */
export const confirmCommitCode = String.raw`
const confirmCommit = await (async () => {
${siteMessageCode}
  const queuedWords = /\b(?:queued|enqueued|pending|processing|in progress)\b/i;
  const clip = (value) => outcomeWaitClean(typeof value === "string" ? value : JSON.stringify(value), 160);
  const list = (texts) => texts.slice(0, 3).map((text) => '"' + clip(text) + '"').join(", ");
  // A success field's value: true, false, or anything else, which leaves it unclear.
  const truth = (value) => {
    const text = typeof value === "string" ? value.trim().toLowerCase() : value;
    if (text === true || text === 1 || ["true", "1", "yes", "ok", "success"].includes(text)) return true;
    if (text === false || text === 0 || ["false", "0", "no"].includes(text) || saysError(value)) return false;
    return undefined;
  };
  // Whether an error field holds an error: not empty, zero, false or a word for none, at any depth.
  const filled = (value, depth = 0) => {
    if (value === null || value === undefined || value === false || value === 0) return false;
    if (typeof value === "string")
      return !/^\s*(?:0+|none|null|false|ok|success|n\/a|no errors?(?: found)?)?\s*\.?\s*$/i.test(value);
    if (typeof value !== "object" || depth > 3) return true;
    return (Array.isArray(value) ? value : Object.values(value)).some((each) => filled(each, depth + 1));
  };
  // Whether a field is an error field: up to two levels down, any named for errors, as in
  // { data: { save: { errors } } }; deeper, only error, errors and userErrors. A setting for what
  // to do on an error, such as notifyOnError, never is.
  const errorField = (name, depth) =>
    !/onerrors?$/.test(name) &&
    (depth <= 2 ? /errors?$|^error(?:message|msg|text|code)s?$/.test(name) : ["error", "errors", "usererrors"].includes(name));
  // Whether an error field holds an error; true does only under error, errors or hasError(s).
  const holdsError = (name, field) =>
    field === true ? ["error", "errors", "haserror", "haserrors"].includes(name) : filled(field);
  // What a JSON body says: the first sign the write failed, the first that leaves it unclear, and
  // the site's word for queued work. Error fields count up to four levels down (see errorField),
  // as in { data: { records: { save: { userErrors } } } }; success and ok fields up to two;
  // status and message words up to one. A string that holds JSON, as some frameworks wrap a body
  // in { d: "..." }, is read as one more level. It looks at 2,000 values at most.
  const judgeBody = (body) => {
    const found = {};
    let budget = 2000;
    const visit = (value, depth) => {
      if (depth > 4 || value === null || typeof value !== "object" || (budget -= 1) < 0) return;
      if (Array.isArray(value)) {
        for (const each of value.slice(0, 50)) visit(each, depth + 1);
        return;
      }
      for (const [key, field] of Object.entries(value)) {
        const name = key.toLowerCase().replace(/[_-]/g, "");
        const said = key + " is " + clip(field);
        if (depth <= 2 && /^(?:is)?succe(?:ss|ssful|eded)$/.test(name)) {
          const holds = truth(field);
          if (holds === false) found.failed ??= said;
          else if (holds === undefined) found.unclear ??= said + ", not true";
        } else if (depth <= 2 && name === "ok" && field === false) found.failed ??= said;
        else if (errorField(name, depth)) {
          if (holdsError(name, field)) found.failed ??= said;
        } else if (depth <= 1 && (name === "status" || name === "statuscode") && typeof field === "number" && field >= 400)
          found.failed ??= said;
        else if (depth <= 1 && /^(?:status|state|result|outcome|message|msg|statusmessage|detail)$/.test(name) && typeof field === "string") {
          if (saysError(field)) found.failed ??= said;
          else if (saysRefusal(field) || openWords.test(field)) found.unclear ??= said;
          else if ((name === "status" || name === "state") && queuedWords.test(words(field)))
            found.queued ??= outcomeWaitClean(field, 100);
        }
        if (typeof field === "string" && depth <= 1 && /^\s*[[{]/.test(field)) {
          try {
            visit(JSON.parse(field), depth + 1);
          } catch {}
        } else visit(field, depth + 1);
      }
    };
    visit(body, 0);
    return found;
  };
  // The body: JSON, HTML, none (empty, or a redirect's, which can't be read), or unclear when it
  // is something else or can't be read within 1 s.
  const readBody = async (response, status) => {
    const text = await waitBounded(Promise.resolve().then(() => response.text()).catch(() => null), 1000);
    if (text === undefined) return { unclear: "its body could not be read within 1 s" };
    if (text === null) return status >= 300 ? {} : { unclear: "its body could not be read" };
    if (text.trim() === "") return {};
    try {
      return { json: JSON.parse(text), size: text.length };
    } catch {}
    const type = String(response.headers()["content-type"] ?? "").toLowerCase();
    const wholePage = /^\s*(?:<!doctype html|<html[\s>])/i.test(text);
    if (type.includes("html") || wholePage) return { html: true, wholePage };
    return { unclear: "its body is neither JSON nor HTML" + (type === "" ? "" : " (" + clip(type) + ")") };
  };
  const fieldKey = (field) => field.field + "\u0000" + field.message;
  const fieldText = (field) => field.field + (field.message === "" ? " is marked invalid" : ": " + field.message);
  // Notes the page as it stands now, before the click: its address, how many messages show each
  // text, and its flagged fields. After, as many messages with a text as showed it then are stale,
  // whatever element or page shows them, as a page that draws its messages again or a redirect to
  // a page with the same banner; one more with that text is new.
  const read = (promise) => waitBounded(promise.catch(() => undefined), 1000);
  const postedFrom = page.url();
  const shownBefore = await read(page.locator(messages).evaluateAll(messagesInPage));
  const staleCounts = messageCounts(shownBefore ?? []);
  // A page unread because a native dialog is open may show an error from before the click later.
  const dialogOpened = shownBefore === undefined ? waitDialogOpen() : Promise.resolve(false);
  const flaggedBefore = await read(page.locator("body").evaluateAll(outcomeWaitInvalidInPage));
  const staleFields = new Set((flaggedBefore ?? []).map(fieldKey));
  const unreadBehindDialog = await waitBounded(dialogOpened, 0, false);
  // One look at the page: the new errors it shows, and what it shows that leaves the write open.
  const look = async (page) => {
    const fields = await page.locator("body").evaluateAll(outcomeWaitInvalidInPage);
    const shown = await page.locator(messages).evaluateAll(messagesInPage);
    const open = fields.filter((field) => staleFields.has(fieldKey(field))).map((field) => fieldText(field) + ", as before the click");
    const errors = [];
    // Behind a dialog, an error may be from before the click, which leaves the write open.
    const fresh = unreadBehindDialog ? open : errors;
    fresh.push(...fields.filter((field) => !staleFields.has(fieldKey(field))).map(fieldText));
    const said = judgeMessages(shown, staleCounts);
    fresh.push(...said.errors);
    open.push(...said.open);
    return { errors: [...new Set(errors)], open: [...new Set(open)] };
  };
  // Looks for the settle window, so an error the page draws just after the response counts, and
  // returns at the first look that shows one. Undefined when no look could read the page.
  const watch = async (page) => {
    const begun = Date.now();
    const capMs = 2000;
    let seen;
    while (true) {
      const each = await waitBounded(look(page).catch(() => undefined), Math.max(0, begun + capMs - Date.now()));
      if (each !== undefined) {
        seen = each;
        if (each.errors.length > 0) return each;
      }
      const elapsed = Date.now() - begun;
      if ((seen !== undefined && elapsed >= waitLimits.settle) || elapsed >= capMs) return seen;
      await waitSleep(100);
    }
  };
  // A redirect gives no body, so one back to the page that posted, or to an address whose query
  // names an error or failure, may carry a refusal the page check can't see: why, or undefined.
  const redirectedBack = (response) => {
    const location = String(response.headers()["location"] ?? "").trim();
    if (location === "") return undefined;
    try {
      const to = new URL(location, response.url());
      const from = new URL(postedFrom);
      let query = to.search + to.hash;
      try {
        query = decodeURIComponent(query);
      } catch {}
      if (/error|fail/i.test(query)) return "it redirected to " + clip(location) + ", whose query names an error";
      if (to.origin === from.origin && to.pathname === from.pathname)
        return "it redirected back to the page that posted, " + clip(to.pathname);
    } catch {}
    return undefined;
  };
  return async (outcome, page) => {
    // The response's JSON body, once read, is on every answer after it, not enumerable, so an
    // answer a call returns whole carries no more than before.
    let kept;
    const reply = (answer) => (kept === undefined ? answer : Object.defineProperty(answer, "body", { value: kept, writable: true, configurable: true }));
    const done = (reason, queued, label) =>
      reply({
        state: "done",
        status: queued ? "queued" : "completed",
        ...(label === undefined ? {} : { status_label: label }),
        reason,
      });
    const notDone = (reason) => reply({ state: "not_done", status: "failed", reason });
    const unclear = (reason) => reply({ state: "unclear", status: "unconfirmed", reason });
    // A native dialog that opened during the wait and says the write failed is the page's answer,
    // unless the response is a server error or proves a record (below). While one stays open the
    // page can't be read, and the look below finds it unclear.
    const dialog = outcome?.dialog;
    const dialogFailed =
      dialog !== undefined && dialog !== null && saysError(dialog.message())
        ? "a native " + dialog.type() + ' dialog said "' + clip(dialog.message()) + '"'
        : undefined;
    const response = outcome?.response;
    if (response === undefined || response === null) {
      if (dialogFailed !== undefined) return notDone(dialogFailed);
      const seen = await watch(page);
      const answered = outcome?.outcome === undefined ? "" : '; "' + outcome.outcome + '" answered the wait';
      if (seen !== undefined && seen.errors.length > 0)
        return notDone("no commit response" + answered + "; the page shows " + list(seen.errors));
      // A pending answer still showing when its wait ended is the site's own word that it took the
      // write and is still working on it, unless the page shows more than an alert beside it.
      if (outcome?.pending === true && seen !== undefined && seen.open.every((text) => text.endsWith(neutralAlert))) {
        const text = outcome.evidence?.text;
        return {
          state: "done",
          status: "pending",
          ...(typeof text === "string" && text !== "" ? { status_label: outcomeWaitClean(text, 100) } : {}),
          reason: '"' + outcome.outcome + '" was still pending when the wait ended, with no error on the page',
        };
      }
      return unclear("no commit response to confirm" + answered);
    }
    const status = response.status();
    const where = response.request().method() + " " + new URL(response.url()).pathname + " answered " + status;
    // A server can fail after it saved, so a 5xx never proves the write did not go through.
    if (status >= 500)
      return unclear(where + ", a server error, which can come after a save" + (dialogFailed === undefined ? "" : "; " + dialogFailed));
    const body = await readBody(response, status);
    if (body.json !== undefined && body.size <= 65536) kept = body.json;
    const location = String(response.headers()["location"] ?? "").trim();
    // A 201 with a Location names the record the commit created, so a dialog's words alone can't
    // make it not done.
    const created = status === 201 && location !== "" ? where + " with Location " + clip(location) : undefined;
    if (created !== undefined && dialogFailed !== undefined) return unclear(created + ", which proves a record, but " + dialogFailed);
    if (dialogFailed !== undefined) return notDone(dialogFailed);
    if (created !== undefined) return done(created, false);
    // A bot check's challenge, or a whole HTML page in answer to a request for JSON, such as a
    // challenge or a sign-in page, is not the site's answer to the write.
    const asked = response.request().headers();
    const accept = String(asked["accept"] ?? "");
    const askedJson = /json/i.test(accept + " " + String(asked["content-type"] ?? "")) && !/html/i.test(accept);
    const notTheSite =
      String(response.headers()["cf-mitigated"] ?? "").toLowerCase() === "challenge"
        ? "a bot check's challenge"
        : askedJson && body.wholePage === true
          ? "an HTML page to a request for JSON"
          : undefined;
    if (notTheSite !== undefined) return unclear(where + " with " + notTheSite + ", not the site's answer");
    if (status < 200 || status >= 400) return notDone(where);
    const found = body.json === undefined ? {} : judgeBody(body.json);
    if (found.failed !== undefined) return notDone(where + "; its body's " + found.failed);
    const seen = await watch(page);
    if (seen !== undefined && seen.errors.length > 0) return notDone(where + "; the page shows " + list(seen.errors));
    const back = status >= 300 ? redirectedBack(response) : undefined;
    if (back !== undefined) return unclear(where + "; " + back);
    if (body.unclear !== undefined) return unclear(where + "; " + body.unclear);
    if (found.unclear !== undefined) return unclear(where + "; its body's " + found.unclear);
    if (seen === undefined) return unclear(where + "; the page could not be read after it");
    if (seen.open.length > 0) return unclear(where + "; the page shows " + list(seen.open));
    return done(
      where + (body.json === undefined ? "" : "; its body shows no error") + "; the page shows no error",
      status === 202 || found.queued !== undefined,
      found.queued,
    );
  };
})();
`;
