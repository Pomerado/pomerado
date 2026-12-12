import { consentBanners } from "./consent-banners.js";

/**
 * The set of optional screens a call declares (`optionalScreens`), pasted inside `waitCode`: screens a
 * site shows only sometimes, at any point of a flow, such as a consent banner, a promotion, an offer
 * to add more items, an app prompt, a survey or a chat widget. Each has a recognizer (`screen`) and a
 * close or decline control (`close`). Wherever one shows, before an action or while a wait is held
 * back, the runtime closes it, in whatever order the screens come, through its own control only.
 *
 * What the runtime checks before it clicks, which is all it guarantees:
 * - the recognizer matches exactly one visible element, and the control is inside it;
 * - that element, or one around it, is a dialog, an alert dialog, a modal, a `<dialog>` or a fixed
 *   or sticky element;
 * - it holds none of the elements the running wait reads (its locators), nor the control the last
 *   `waitForReady` of the call waited for: it cannot see the target of a raw click or fill;
 * - none of its other visible controls reads as a decision: placing, paying, buying, booking,
 *   confirming, submitting, signing, sending a payment, transferring, removing or deleting, or
 *   cancelling an order or a subscription, in English, Spanish, French, German, Italian, Portuguese
 *   or Dutch;
 * - the control does not submit a form, and its accessible name is a close glyph, or starts with a
 *   word or phrase that closes or declines in those languages (close, no, not now, skip, reject,
 *   later, continue without and the like) and holds no word that accepts, buys, saves, cancels,
 *   removes, leaves or otherwise acts, unless it starts by continuing without. A control with no name
 *   is refused.
 * A consent platform's banner (`consentBanners`) is known by the platform's own ids: its reject
 * control is clicked unless its name reads as accepting, and the decision and name checks above do
 * not apply. A name check reads words, so a screen in another language, or a decision worded
 * another way, is not recognized as one: the recognizer must name the specific screen. The look
 * reads the page's own document (a mutation observer and its dialogs and fixed or sticky elements),
 * so a screen inside a shadow root may be missed.
 */
const optionalScreenRegExps = {
  // A close glyph alone.
  glyph: /^\s*[×✕✖✗✘╳⨯xX]\s*$/u,
  // The start of a name that closes or declines.
  decline:
    /^\s*(?:close|dismiss|no|not|skip|decline|reject|refuse|deny|later|maybe later|hide|minimi[sz]e|continue without|continue (?:on|in|to|with) (?:the )?(?:web|website|site|browser)|stay on (?:the )?(?:web|website|site|browser)|cerrar|ahora no|omitir|saltar|rechazar|denegar|m[aá]s tarde|ocultar|continuar sin|seguir sin|fermer|non|pas maintenant|ignorer|passer|refuser|plus tard|masquer|continuer sans|schlie(?:ß|ss)en|nein|nicht jetzt|überspringen|ablehnen|verweigern|später|ausblenden|weiter ohne|fortfahren ohne|chiudi|non ora|salta|ignora|rifiuta|nega|più tardi|nascondi|continua senza|fechar|n[aã]o|agora n[aã]o|pular|ignorar|recusar|rejeitar|negar|mais tarde|continuar sem|sluiten|sluit|nee|niet nu|overslaan|weigeren|afwijzen|verbergen|doorgaan zonder|ga verder zonder)(?![\p{L}\p{N}])/iu,
  // The start of a name that goes on without something, which may then name what it goes without.
  without:
    /^\s*(?:continue without|continuar sin|seguir sin|continuer sans|weiter ohne|fortfahren ohne|continua senza|continuar sem|doorgaan zonder|ga verder zonder)(?![\p{L}\p{N}])/iu,
  // A word anywhere in a name that does more than close or decline.
  acts: /(?<![\p{L}\p{N}])(?:accept|agree|allow|buy|purchase|pay|place|order|checkout|check out|submit|save|confirm|subscribe|sign up|add|remove|delete|cancel|book|reserve|discard|log ?out|sign out|leave|unsubscribe|opt out|empty|clear|reset|deactivate|akzeptieren|zustimmen|erlauben|kaufen|bezahlen|zahlen|bestellen|bestätigen|absenden|speichern|abonnieren|hinzufügen|entfernen|löschen|abbrechen|stornieren|kündigen|buchen|abmelden|verlassen|aceptar|permitir|comprar|pagar|pedir|confirmar|enviar|guardar|suscribirse|añadir|agregar|eliminar|borrar|cancelar|reservar|salir|accepter|autoriser|acheter|payer|commander|confirmer|envoyer|enregistrer|abonner|ajouter|supprimer|annuler|réserver|quitter|accetta|accetto|consenti|acquista|compra|paga|ordina|conferma|invia|salva|iscriviti|aggiungi|rimuovi|elimina|annulla|prenota|esci|aceitar|salvar|assinar|adicionar|remover|excluir|sair|accepteren|toestaan|kopen|betalen|bevestigen|verzenden|opslaan|abonneren|toevoegen|verwijderen|annuleren|boeken|reserveren|afmelden|verlaten)(?![\p{L}\p{N}])/iu,
  // A name of a consent platform's control that accepts.
  accepts:
    /(?<![\p{L}\p{N}])(?:accept|agree|allow|ok|okay|got it|save|akzeptieren|zustimmen|erlauben|einverstanden|aceptar|permitir|de acuerdo|accepter|autoriser|d'accord|accetta|accetto|consenti|aceitar|concordo|accepteren|toestaan|akkoord)(?![\p{L}\p{N}])/iu,
  // A control in a screen that decides something for the request.
  decides:
    /(?<![\p{L}\p{N}])(?:place|pay|buy|purchase|checkout|check out|confirm|delete|transfer|book|reserve|submit|remove|discard|sign(?! ?(?:up|in|on)(?![\p{L}\p{N}]))|cancel (?:(?:my|the|your) )?(?:order|subscription|membership|booking|reservation|plan|account)|send (?:the )?(?:payment|money|order|request|application|transfer)|accept (?:the )?(?:terms|conditions|agreement)|agree (?:to |with )?(?:the )?(?:terms|conditions)|i agree|leave (?:this )?(?:page|site)|save changes|close (?:my |the )?account|bestellen|bestellung aufgeben|kaufen|jetzt kaufen|kostenpflichtig|zahlungspflichtig|bezahlen|zahlen|bestätigen|buchen|reservieren|löschen|entfernen|überweisen|absenden|kündigen|stornieren|unterschreiben|unterzeichnen|comprar|pagar|confirmar|reservar|eliminar|borrar|transferir|realizar pedido|hacer pedido|finalizar compra|tramitar pedido|firmar|cancelar (?:el |la |mi |o |a )?(?:pedido|suscripción|reserva|assinatura)|acheter|payer|commander|confirmer|réserver|supprimer|valider (?:la |ma )?commande|passer (?:la )?commande|signer|annuler (?:la |ma |mon |l')?(?:commande|réservation|abonnement)|acquista|compra|paga|conferma|prenota|elimina|ordina|firma|annulla (?:l'|il |la )?(?:ordine|abbonamento|prenotazione)|excluir|fazer pedido|assinar|kopen|betalen|bevestigen|boeken|reserveren|verwijderen|afrekenen|ondertekenen|opzeggen)(?![\p{L}\p{N}])/iu,
};

// Each consent platform's banner as an XPath test of one element, by the id or the last class its
// selector names: a test that matches at least every element the selector does.
const bannerTest = (selector: string) => {
  const last = selector.trim().split(/\s+/).at(-1) ?? "";
  if (/^#[\w-]+$/.test(last)) return `@id='${last.slice(1)}'`;
  if (/^\.[\w-]+$/.test(last)) return `contains(@class, '${last.slice(1)}')`;
  throw new Error(`A consent banner selector must end in an id or a class: ${selector}`);
};

// Elements a dialog recognizer may match, and every consent platform's banner, as one XPath:
// Playwright's handler reads it before each action, and the browser evaluates an XPath natively.
const triggerXPath = (known: boolean) =>
  `xpath=//*[@role='dialog' or @role='alertdialog' or @aria-modal='true' or self::dialog${
    known ? consentBanners.map((banner) => ` or ${bannerTest(banner.banner)}`).join("") : ""
  }]`;

// A regular expression as JavaScript source, for page code that builds it again.
const regExpSource = (pattern: RegExp) => `new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)})`;

export const optionalScreensCode = String.raw`
// The call's declared screens, its budget of closing clicks, the handler it installed on each page,
// and when it ends: once the call's end has passed, or a later call pasted waitCode on the same
// browser context, the set does nothing more. A screen is closed only by the runtime, never twice at
// once: closing is set while a close runs, and while a wait clicks a dismiss control of its own.
const optionalScreenSet = {
  entries: [],
  budget: 20,
  used: 0,
  closing: false,
  focus: [],
  handlers: new Map(),
  listener: undefined,
  context: undefined,
  known: false,
  expired: false,
  ends: typeof __pomeradoCallEnds === "number" ? __pomeradoCallEnds : Infinity,
  releasing: undefined,
};
const optionalScreenKey = Symbol.for("pomerado.optionalScreens");
const optionalScreenPatterns = {
  glyph: ${regExpSource(optionalScreenRegExps.glyph)},
  decline: ${regExpSource(optionalScreenRegExps.decline)},
  without: ${regExpSource(optionalScreenRegExps.without)},
  acts: ${regExpSource(optionalScreenRegExps.acts)},
  accepts: ${regExpSource(optionalScreenRegExps.accepts)},
};
const optionalScreenDecides = { source: ${JSON.stringify(optionalScreenRegExps.decides.source)}, flags: ${JSON.stringify(optionalScreenRegExps.decides.flags)} };
const optionalScreenLive = (set = optionalScreenSet) => !set.expired && Date.now() <= set.ends;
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
// The consent platforms' banners as one CSS selector list, read in one pass of the page.
const optionalScreenKnownBanners = ${JSON.stringify(consentBanners.map((banner) => banner.banner).join(", "))};
// Elements a dialog recognizer may match, as one CSS selector list Playwright reads in one pass.
const optionalScreenDialogs = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog';
// Whether a recognizer is a dialog's or an alert dialog's by its role, so the CSS list above finds
// every element it may match.
const optionalScreenDialogLike = (locator) => /^getByRole\('(?:alert)?dialog'/.test(String(locator));
// One locator that matches every element any declared screen may show as, so Playwright's handler
// looks once before each action: dialogs, the consent platforms' banners, and each other recognizer.
const optionalScreenTrigger = (p) => {
  const others = optionalScreenSet.entries.filter((entry) => !entry.known)
    .map((entry) => optionalScreenOn(entry.screen, p))
    .filter((each) => each !== undefined && !optionalScreenDialogLike(each));
  const trigger = p.locator(optionalScreenSet.known ? ${JSON.stringify(triggerXPath(true))} : ${JSON.stringify(triggerXPath(false))});
  return others.reduce((any, each) => any.or(each), trigger);
};
// A cheap look in the page, before any recognizer is read: whether anything a screen may be shows,
// a dialog, a modal, an open dialog element or a fixed or sticky element, that the last look did not
// already find holding no declared screen and that nothing has changed in or around since. A mutation
// observer the first look installs notes what changed. It returns "none" or "check".
const optionalScreenGateInPage = ({ lastNone, dialogs }) => {
  const key = Symbol.for("pomerado.optionalScreens.gate");
  let state = globalThis[key];
  if (state === undefined || state.document !== document) {
    state = { document, targets: [], overflow: true, roots: [], clean: [] };
    globalThis[key] = state;
    new MutationObserver((records) => {
      for (const record of records) {
        if (state.targets.length >= 500) {
          state.overflow = true;
          break;
        }
        state.targets.push(record.target);
      }
    }).observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "role", "aria-modal", "aria-hidden"],
    });
  }
  state.clean = lastNone ? state.roots : [];
  const visible = (element) => {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return false;
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none";
  };
  const roots = [...document.querySelectorAll(dialogs)].filter(visible);
  for (const element of document.querySelectorAll("body *")) {
    const position = getComputedStyle(element).position;
    if ((position === "fixed" || position === "sticky") && !roots.includes(element) && visible(element)) roots.push(element);
  }
  const touched = state.overflow ||
    state.targets.some((target) => roots.some((root) => root === target || root.contains(target) || target.contains(root)));
  state.targets = [];
  state.overflow = false;
  state.roots = roots;
  return roots.length === 0 || (!touched && roots.every((root) => state.clean.includes(root))) ? "none" : "check";
};
// Whether the last full look on each page found no declared screen showing.
const optionalScreenNone = new WeakMap();
const optionalScreenGate = (p) =>
  p.evaluate(optionalScreenGateInPage, {
    lastNone: optionalScreenNone.get(p) === true,
    dialogs: optionalScreenDialogs + (optionalScreenSet.known ? ", " + optionalScreenKnownBanners : ""),
  })
    .catch((error) => {
      if (waitContextLost(error)) return "none";
      throw error;
    });
// Why a close control's name may not be clicked, if it may not: it must be a close glyph, or start by
// closing or declining and hold no word that acts, unless it starts by going on without something.
// A known consent platform's reject control only must not read as accepting.
const optionalScreenNameRefusal = (entry, name) => {
  if (entry.known) return optionalScreenPatterns.accepts.test(name) ? "accepts" : undefined;
  if (name === "") return "no_name";
  if (optionalScreenPatterns.glyph.test(name)) return undefined;
  if (!optionalScreenPatterns.decline.test(name)) return "not_a_decline";
  if (!optionalScreenPatterns.without.test(name) && optionalScreenPatterns.acts.test(name)) return "acts";
  return undefined;
};
// For each visible match of the close control: whether it sits inside the screen, whether a click at
// its centre would reach it (another screen may lie over this one), its name, whether it submits a
// form, whether the screen is a dialog, a modal or a fixed overlay, and the names of the screen's
// other controls that read as a decision.
const optionalScreenInPage = (controls, { screen, decides }) => {
  const decision = new RegExp(decides.source, decides.flags);
  const named = (element) => {
    const label = element.getAttribute("aria-label");
    if (label !== null && label.trim() !== "") return label;
    const by = element.getAttribute("aria-labelledby");
    if (by !== null) {
      const root = element.getRootNode();
      const text = by.split(/\s+/).map((id) => (root.getElementById?.(id) ?? element.ownerDocument.getElementById(id))?.textContent ?? "").join(" ");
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
  for (let element = screen; element !== null && element !== undefined && !shaped;
    element = element.parentElement ?? element.getRootNode()?.host ?? null) {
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
    // A control in a shadow root is hit-tested in that root, which reports its own elements.
    const box = control.getBoundingClientRect();
    const root = control.getRootNode();
    const at = typeof root.elementFromPoint === "function" ? root : control.ownerDocument;
    const hit = at.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const reached = hit !== null && (control === hit || control.contains(hit));
    return { inside: screen.contains(control), reached, name: clean(named(control)), submits, shaped, decisions };
  });
};
const optionalScreenFailure = (reason, message, details) =>
  Object.assign(new Error(reason + message), { name: "OptionalScreenFailure", reason, ...details });
// One record per screen and outcome, in waitReport(): each close, and the first time a screen was
// kept or refused for each reason at each place.
const optionalScreenNote = (entry, outcome, where, reason, why) => {
  const key = outcome + ":" + where + ":" + reason;
  if (outcome !== "closed" && outcome !== "tried" && entry.noted.has(key)) return;
  entry.noted.add(key);
  waitRecord({
    wait: "optionalScreens",
    outcome,
    ...(reason === undefined ? {} : { reason }),
    screen: entry.name,
    where,
    elapsedMs: 0,
    looks: 0,
    progress: "",
    summary: "optionalScreens: " + outcome + ' "' + entry.name + '" ' + where + (why === "" ? "" : ": " + why),
  });
};
const optionalScreenWhy = {
  ambiguous: (count) => "its recognizer matches " + count + " visible elements",
  holds: () => "it holds what the step reads or acts on",
  outside: () => "its close control does not show inside it",
  not_overlay: () => "it is no dialog, modal or fixed overlay",
  decision: (names) => "it asks for a decision (" + names.map((name) => '"' + name + '"').join(", ") + ")",
  submits: (name) => 'its close control "' + name + '" submits a form',
  no_name: () => "its close control has no name",
  not_a_decline: (name) => 'its close control "' + name + '" does not read as closing or declining',
  acts: (name) => 'its close control "' + name + '" does more than close or decline',
  accepts: (name) => 'its reject control "' + name + '" reads as accepting',
};
// Closes entry's screen when it shows on page p, through its own close control, unless a check above
// refuses it. A screen that shows again once its limit or the call's budget is spent throws
// optional_screen_loop where loud, else is left.
const optionalScreenClose = async (entry, p, count, holds, until, where, loud) => {
  const screens = optionalScreenOn(entry.screen, p);
  const controls = optionalScreenOn(entry.close, p);
  if (screens === undefined || controls === undefined || count === 0) return false;
  const shown = screens.filter({ visible: true });
  const left = () => Math.max(1, until - Date.now());
  if (count > 1) {
    optionalScreenNote(entry, "refused", where, "ambiguous", optionalScreenWhy.ambiguous(count));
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
        optionalScreenNote(entry, "kept", where, "holds", optionalScreenWhy.holds());
        return false;
      }
    }
    if (entry.closed >= entry.limit || optionalScreenSet.used >= optionalScreenSet.budget) {
      const reason = entry.closed >= entry.limit ? "limit" : "budget";
      const why = reason === "limit"
        ? "showed again after " + entry.closed + (entry.closed === 1 ? " close" : " closes") + ", its limit"
        : "showed again once the call's budget of " + optionalScreenSet.budget + " closes was spent";
      optionalScreenNote(entry, "loop", where, reason, why);
      if (loud) throw optionalScreenFailure("optional_screen_loop", ': "' + entry.name + '" ' + why, { screen: entry.name });
      return false;
    }
    const read = await controls.filter({ visible: true }).evaluateAll(optionalScreenInPage, { screen: handle, decides: optionalScreenDecides });
    const index = read.findIndex((each) => each.inside);
    if (index < 0) {
      optionalScreenNote(entry, "kept", where, "outside", optionalScreenWhy.outside());
      return false;
    }
    const control = read[index];
    const reason = !control.shaped ? "not_overlay"
      : !entry.known && control.decisions.length > 0 ? "decision"
      : !entry.known && control.submits ? "submits"
      : optionalScreenNameRefusal(entry, control.name);
    if (reason !== undefined) {
      optionalScreenNote(entry, "refused", where, reason,
        optionalScreenWhy[reason](reason === "decision" ? control.decisions : control.name));
      return false;
    }
    // Another screen over this one is closed first: this one waits for a later pass.
    if (!control.reached) return false;
    entry.closed += 1;
    optionalScreenSet.used += 1;
    await controls.filter({ visible: true }).nth(index).click({ timeout: Math.min(waitLimits.action, left()) }).catch(() => undefined);
    const gone = await shown.first().waitFor({ state: "hidden", timeout: Math.min(1000, left()) }).then(() => true, () => false);
    optionalScreenNote(entry, gone ? "closed" : "tried", where, undefined, control.name === "" ? "" : 'through "' + control.name + '"');
    return true;
  } finally {
    await handle.dispose().catch(() => undefined);
  }
};
// How many visible elements each declared screen's recognizer matches on page p, all read at once.
// A consent platform's banner is looked for by itself only when one of them shows.
const optionalScreenCounts = async (p) => {
  const count = (entry) => {
    const screens = optionalScreenOn(entry.screen, p);
    return screens === undefined ? 0 : screens.filter({ visible: true }).count();
  };
  const known = optionalScreenSet.known ? p.locator(optionalScreenKnownBanners).filter({ visible: true }).count() : 0;
  const declared = await Promise.all(optionalScreenSet.entries.map((entry) => (entry.known ? 0 : count(entry))));
  const anyKnown = (await known) > 0;
  return Promise.all(optionalScreenSet.entries.map((entry, index) => (!entry.known ? declared[index] : anyKnown ? count(entry) : 0)));
};
// Closes every declared screen that shows on page p, top first, in any order, and returns how many it
// closed.
const optionalScreensPass = async (p, holds, until, where, loud, first) => {
  let closed = 0;
  for (let pass = 0; pass < optionalScreenSet.entries.length; pass += 1) {
    let closedNow = 0;
    const counts = pass === 0 ? first : await optionalScreenCounts(p);
    for (const [index, entry] of optionalScreenSet.entries.entries()) {
      if (Date.now() >= until) break;
      if (await optionalScreenClose(entry, p, counts[index], holds, until, where, loud)) closedNow += 1;
    }
    closed += closedNow;
    if (closedNow === 0) break;
  }
  return closed;
};
// The waits call it while what they read or act on is held back, and the handler before an action;
// holds are the locators of what the step reads or acts on. The page's own cheap look comes first,
// then every recognizer at once, and either ends it when no declared screen shows.
const optionalScreensClear = async (p, holds, until, where, loud = true) => {
  if (optionalScreenSet.entries.length === 0 || optionalScreenSet.closing || !optionalScreenLive()) return 0;
  if ((await optionalScreenGate(p)) === "none") return 0;
  optionalScreenSet.closing = true;
  try {
    const counts = await optionalScreenCounts(p);
    optionalScreenNone.set(p, counts.every((count) => count === 0));
    if (counts.every((count) => count === 0)) return 0;
    return await optionalScreensPass(p, holds, until, where, loud, counts);
  } finally {
    optionalScreenSet.closing = false;
  }
};
// Runs click, a wait's click of a dismiss control of its own, with the set's handlers held off.
const optionalScreensHeld = async (click) => {
  const before = optionalScreenSet.closing;
  optionalScreenSet.closing = true;
  try {
    return await click();
  } finally {
    optionalScreenSet.closing = before;
  }
};
// Before each action on page p, such as a click, a fill or a press, Playwright looks once for any
// declared screen there and runs the handler when one shows, which closes it as a wait would. The
// last waitForReady's control is what the action acts on. A later optionalScreens of the same call
// installs the handler again with the grown set.
const optionalScreenWatch = async (p) => {
  if (typeof p.addLocatorHandler !== "function") return;
  const before = optionalScreenSet.handlers.get(p);
  if (before !== undefined) await p.removeLocatorHandler(before).catch(() => undefined);
  optionalScreenSet.handlers.delete(p);
  // Playwright reads a handler's locator strictly: its first visible match stands for all of them.
  const any = optionalScreenTrigger(p).filter({ visible: true }).first();
  await p.addLocatorHandler(any, async () => {
    try {
      await optionalScreensClear(p, optionalScreenSet.focus, Date.now() + waitLimits.action, "before an action", false);
    } catch (error) {
      if (!waitContextLost(error)) throw error;
    }
  }, { noWaitAfter: true });
  optionalScreenSet.handlers.set(p, any);
};
// The consent platforms' banners (consentBanners), each closed through its reject control.
const optionalScreenKnown = ${JSON.stringify(consentBanners)}.map((banner) => ({
  name: "consent banner (" + banner.provider + ")",
  screen: (p) => p.locator(banner.banner),
  close: (p) => p.locator(banner.reject),
  limit: 2,
  known: true,
}));
const optionalScreenRelease = async (set) => {
  set.expired = true;
  for (const [p, locator] of [...set.handlers]) await p.removeLocatorHandler(locator).catch(() => undefined);
  set.handlers.clear();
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
  await optionalScreenSet.releasing;
  optionalScreenSet.expired = false;
  const added = list.map((entry) => ({ name: entry.name, screen: entry.screen, close: entry.close, limit: entry.limit ?? 3, known: false }));
  if (options.known !== false && !optionalScreenSet.known) {
    optionalScreenSet.known = true;
    added.push(...optionalScreenKnown);
  }
  for (const entry of added) optionalScreenSet.entries.push({ ...entry, closed: 0, noted: new Set() });
  const context = page.context();
  context[optionalScreenKey] = optionalScreenSet;
  optionalScreenSet.context = context;
  for (const each of context.pages()) await optionalScreenWatch(each);
  if (optionalScreenSet.listener === undefined) {
    optionalScreenSet.listener = (opened) => {
      if (optionalScreenLive()) optionalScreenWatch(opened).catch(() => undefined);
    };
    context.on("page", optionalScreenSet.listener);
  }
  return {
    release: () => optionalScreenRelease(optionalScreenSet),
    closed: () => optionalScreenSet.entries.reduce((counts, entry) =>
      (entry.closed > 0 ? { ...counts, [entry.name]: (counts[entry.name] ?? 0) + entry.closed } : counts), {}),
  };
};
// A set an earlier call declared on this browser context stops as this call's code starts: its
// handlers do nothing more and are removed.
(() => {
  if (typeof page === "undefined" || page === null || typeof page.context !== "function") return;
  let context;
  try {
    context = page.context();
  } catch {
    return;
  }
  const earlier = context[optionalScreenKey];
  if (earlier === undefined || earlier === optionalScreenSet) return;
  earlier.expired = true;
  context[optionalScreenKey] = undefined;
  optionalScreenSet.releasing = optionalScreenRelease(earlier).catch(() => undefined);
})();
`;
