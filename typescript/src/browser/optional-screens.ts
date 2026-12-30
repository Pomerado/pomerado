import { consentBanners } from "./consent-banners.js";

/**
 * The set of optional screens a call declares (`optionalScreens`), pasted inside `waitCode`: screens a
 * site shows only sometimes, at any point of a flow, such as a consent banner, a promotion, an offer
 * to add more items, an app prompt, a survey or a chat widget. Each has a recognizer (`screen`) and a
 * close or decline control (`close`). Wherever one shows, before an action, before a plain check
 * such as a locator's count() outside a wait, or while a wait is held back, the runtime closes it,
 * in whatever order the screens come, through its own control only.
 * Little else is clicked on its own: besides the screens a call declares, the runtime closes the
 * banners of consent platforms it knows by their platforms' own ids and selectors
 * (`consentBanners`), and gives one try to a dialog the look before an action keeps meeting (below).
 * Any other overlay stays, however it looks, until a call declares it.
 * A dialog, alert dialog, modal or `<dialog>` that keeps a step from ending, such as a site's tip
 * with only a "Got it" over what a wait waits for, gets one try: Playwright's look before each
 * action and each retry of a wait has met the same element, at most 1.5 s apart, for at least 10 s,
 * its text unchanged and nothing in it busy (aria-busy, a progress bar, a status or live region, a
 * spinner or loader), while that look closes nothing and no screen of the set is in it or holds it.
 * A tool that presses its own tip within 10 s of meeting it so keeps that press; one that waits on
 * something else longer while its tip stands finds the tip closed, and a step whose own timeout is
 * shorter than 10 s ends before the try. Its control is then clicked, once, when every visible
 * control in it is a close glyph or a whole name that only acknowledges or closes (got it, ok,
 * understood, close, dismiss, skip and the like), nothing the step reads or acts on is in it, and
 * the control would submit no form. A dialog that holds a form field or a widget to choose with (a radio, a checkbox,
 * an option, a tab and the like), a link away, a text that reads as a consent, privacy or terms
 * notice, or any other control is left, and its record says it is an overlay the runtime can't
 * close. Either way it gets no other try on that page, and a call tries at most two such dialogs.
 *
 * What the runtime checks before it clicks, which is all it guarantees:
 * - the recognizer matches exactly one visible element, and the control is inside it;
 * - that element, or one around it, is a dialog, an alert dialog, a modal, a `<dialog>` or a fixed
 *   or sticky element;
 * - it holds none of the elements the running wait reads (its locators), nor the control the last
 *   `waitForReady` of the call waited for, until a wait's action has run: it cannot see the target
 *   of a raw click or fill;
 * - none of the other visible controls in the dialog or overlay it is, or sits in, reads as a decision: placing, paying, buying, booking,
 *   confirming, submitting, signing, sending a payment, transferring, removing or deleting, or
 *   cancelling an order or a subscription, in English, Spanish, French, German, Italian, Portuguese
 *   or Dutch;
 * - a click on the control submits no form: none of it, what it holds, the element at its centre
 *   (in open shadow roots too), or what that click bubbles through is a submit button, by the type
 *   the browser gives it, or a label for one; and its label (what aria-labelledby names, else
 *   aria-label) and its visible text are each a close glyph, or start with a word or phrase that
 *   closes or declines in those languages (close, no, not now, skip, reject, later, continue without
 *   and the like), and hold no word that accepts, buys, saves, cancels, removes, leaves, decides or
 *   otherwise acts, past the one word a "continue without" names as what it goes without. A control
 *   with no name is refused.
 * The submit check reads the elements a click goes through, so it cannot see what the page's own
 * script does on that click, such as calling requestSubmit() or a form-associated custom element
 * submitting, nor a frame under the control, nor where a link navigates.
 * A consent platform's banner (`consentBanners`) is known by the platform's own ids and classes: its
 * reject control is clicked unless it submits a form or its name reads as accepting, acting or
 * deciding; the screen's other controls are not read. A name check reads words, so a screen in
 * another language, or a decision worded another way, is not recognized as one: the recognizer must
 * name the specific screen.
 *
 * What a look costs: the page's own look runs first and reads no element's style but those that may
 * be a screen. A look that closed nothing settles the page, kept and refused screens included, and
 * until something changes inside what may be a screen, a new one shows, the set grows or what the
 * step reads or acts on changes, the next looks end there. It reads dialogs and changes in the page's
 * own document, and the topmost element at points across the viewport through open shadow roots too,
 * as a click's hit test does: a screen inside a shadow root is seen where it covers one of those
 * points, and one that shows without the document changing, such as inside a shadow root, is seen
 * within two seconds. Before each action Playwright reads one XPath: dialogs anywhere, consent
 * banners by id, and by class within three levels under the body, so a banner known only by its
 * class and nested deeper is closed by the waits but not before an action.
 */
export const optionalScreenRegExps = {
  // A close glyph alone.
  glyph: /^\s*[×✕✖✗✘╳⨯xX]\s*$/u,
  // The start of a name that closes or declines.
  decline:
    /^\s*(?:close|dismiss|no|not|skip|decline|reject|refuse|deny|later|maybe later|hide|minimi[sz]e|continue without|continue (?:on|in|to|with) (?:the )?(?:web|website|site|browser)|stay on (?:the )?(?:web|website|site|browser)|cerrar|ahora no|omitir|saltar|rechazar|denegar|m[aá]s tarde|ocultar|continuar sin|seguir sin|fermer|non|pas maintenant|ignorer|passer|refuser|plus tard|masquer|continuer sans|schlie(?:ß|ss)en|nein|nicht jetzt|überspringen|ablehnen|verweigern|später|ausblenden|weiter ohne|fortfahren ohne|chiudi|non ora|salta|ignora|rifiuta|nega|più tardi|nascondi|continua senza|fechar|n[aã]o|agora n[aã]o|pular|ignorar|recusar|rejeitar|negar|mais tarde|continuar sem|sluiten|sluit|nee|niet nu|overslaan|weigeren|afwijzen|verbergen|doorgaan zonder|ga verder zonder)(?![\p{L}\p{N}])/iu,
  // The start of a name that goes on without something, and the one word naming what it goes
  // without, which the name checks then skip: "Continue without accepting" declines, while
  // "Continue without protection and pay" still pays.
  without:
    /^\s*(?:continue without|continuar sin|seguir sin|continuer sans|weiter ohne|fortfahren ohne|continua senza|continuar sem|doorgaan zonder|ga verder zonder)(?![\p{L}\p{N}])(?:\s+[\p{L}\p{N}'’-]+)?/iu,
  // A word anywhere in a name that does more than close or decline.
  acts: /(?<![\p{L}\p{N}])(?:accept|agree|allow|buy|purchase|pay|place|order|checkout|check out|submit|save|confirm|subscribe|sign up|add|remove|delete|cancel|book|reserve|discard|log ?out|sign out|leave|unsubscribe|opt out|empty|clear|reset|deactivate|akzeptieren|zustimmen|erlauben|kaufen|bezahlen|zahlen|bestellen|bestätigen|absenden|speichern|abonnieren|hinzufügen|entfernen|löschen|abbrechen|stornieren|kündigen|buchen|abmelden|verlassen|aceptar|permitir|comprar|pagar|pedir|confirmar|enviar|guardar|suscribirse|añadir|agregar|eliminar|borrar|cancelar|reservar|salir|accepter|autoriser|acheter|payer|commander|confirmer|envoyer|enregistrer|abonner|ajouter|supprimer|annuler|réserver|quitter|accetta|accetto|consenti|acquista|compra|paga|ordina|conferma|invia|salva|iscriviti|aggiungi|rimuovi|elimina|annulla|prenota|esci|aceitar|salvar|assinar|adicionar|remover|excluir|sair|accepteren|toestaan|kopen|betalen|bevestigen|verzenden|opslaan|abonneren|toevoegen|verwijderen|annuleren|boeken|reserveren|afmelden|verlaten)(?![\p{L}\p{N}])/iu,
  // A whole name that only acknowledges or closes a notice, such as "Got it", "OK, thanks" or "Close
  // tip", which a dialog no screen names may be closed through once it keeps a step from ending.
  acknowledges:
    /^\s*(?:got it|ok|okay|understood|i understand|thanks|thank you|entendido|entendi|compris|j'ai compris|verstanden|capito|ho capito|begrepen|(?:close|dismiss|skip|hide|cerrar|omitir|fermer|passer|schlie(?:ß|ss)en|überspringen|chiudi|salta|fechar|pular|sluiten|overslaan)(?:\s+(?:this|the))?(?:\s+(?:dialog|modal|pop-?up|window|tip|tour|banner|message|notification|notice|overlay))?)(?:[\s,.!:;–—-]+(?:got it|ok|okay|understood|thanks|thank you))*[\s.!]*$/iu,
  // Words in an overlay's text that make it a consent, privacy or terms notice, which no
  // acknowledgement closes.
  consent:
    /(?<![\p{L}\p{N}])(?:cookies?|consent|gdpr|privacy|tracking|terms|conditions|agree|agreement|partners|personal data|data protection|personali[sz]e|personali[sz]ed|advertising|datenschutz|einwilligung|nutzungsbedingungen|agb|privacidad|consentimiento|términos|condiciones|confidentialité|consentement|conditions générales|riservatezza|consenso|termini|privacidade|consentimento|termos|toestemming|voorwaarden)(?![\p{L}\p{N}])/iu,
  // A name of a consent platform's control that accepts.
  accepts:
    /(?<![\p{L}\p{N}])(?:accept|agree|allow|ok|okay|got it|save|akzeptieren|zustimmen|erlauben|einverstanden|aceptar|permitir|de acuerdo|accepter|autoriser|d'accord|accetta|accetto|consenti|aceitar|concordo|accepteren|toestaan|akkoord)(?![\p{L}\p{N}])/iu,
  // A control in a screen that decides something for the request.
  decides:
    /(?<![\p{L}\p{N}])(?:place|pay|buy|purchase|checkout|check out|confirm|delete|transfer|book|reserve|submit|remove|discard|sign(?! ?(?:up|in|on)(?![\p{L}\p{N}]))|cancel (?:(?:my|the|your) )?(?:order|subscription|membership|booking|reservation|plan|account)|send (?:the )?(?:payment|money|order|request|application|transfer)|accept (?:the )?(?:terms|conditions|agreement)|agree (?:to |with )?(?:the )?(?:terms|conditions)|i agree|leave (?:this )?(?:page|site)|save changes|close (?:my |the )?account|bestellen|bestellung aufgeben|kaufen|jetzt kaufen|kostenpflichtig|zahlungspflichtig|bezahlen|zahlen|bestätigen|buchen|reservieren|löschen|entfernen|überweisen|absenden|kündigen|stornieren|unterschreiben|unterzeichnen|comprar|pagar|confirmar|reservar|eliminar|borrar|transferir|realizar pedido|hacer pedido|finalizar compra|tramitar pedido|firmar|cancelar (?:el |la |mi |o |a )?(?:pedido|suscripción|reserva|assinatura)|acheter|payer|commander|confirmer|réserver|supprimer|valider (?:la |ma )?commande|passer (?:la )?commande|signer|annuler (?:la |ma |mon |l')?(?:commande|réservation|abonnement)|acquista|compra|paga|conferma|prenota|elimina|ordina|firma|annulla (?:l'|il |la )?(?:ordine|abbonamento|prenotazione)|excluir|fazer pedido|assinar|kopen|betalen|bevestigen|boeken|reserveren|verwijderen|afrekenen|ondertekenen|opzeggen)(?![\p{L}\p{N}])/iu,
};

// The id or the last class each consent platform's banner selector names.
const bannerKey = (selector: string) => {
  const last = selector.trim().split(/\s+/).at(-1) ?? "";
  if (/^#[\w-]+$/.test(last)) return { id: last.slice(1) };
  if (/^\.[\w-]+$/.test(last)) return { className: last.slice(1) };
  throw new Error(`A consent banner selector must end in an id or a class: ${selector}`);
};
const bannerIds = consentBanners.flatMap((banner) => bannerKey(banner.banner).id ?? []);
const bannerClasses = consentBanners.flatMap((banner) => bannerKey(banner.banner).className ?? []);

// Elements a dialog recognizer may match, and every consent platform's banner, as one XPath that
// Playwright's handler reads before each action. The browser's XPath reads every element only for
// what is cheap to test: a role, aria-modal or a dialog element. A banner is found by its id, or by
// its class among the first three levels under the body, where the platforms add their banners.
const triggerXPath = (known: boolean) => {
  const dialogs = "//*[@role][@role='dialog' or @role='alertdialog'] | //*[@aria-modal][@aria-modal='true'] | //dialog";
  if (!known) return `xpath=${dialogs}`;
  const classes = `[@class][${bannerClasses.map((name) => `contains(@class, '${name}')`).join(" or ")}]`;
  const shallow = [1, 2, 3].map((depth) => `/html/body${"/*".repeat(depth)}${classes}`).join(" | ");
  return `xpath=${dialogs} | id('${bannerIds.join(" ")}') | ${shallow}`;
};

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
  // Dialogs no screen names that the call tried to close (optionalScreenStuck).
  unnamed: 0,
  closing: false,
  focus: [],
  handlers: new Map(),
  listener: undefined,
  context: undefined,
  known: false,
  // Grows each time the set does, so a look that found no declared screen is not trusted after.
  version: 0,
  unsettled: false,
  // Whether the running look kept a screen for holding what the step reads or acts on.
  held: false,
  expired: false,
  ends: typeof __pomeradoCallEnds === "number" ? __pomeradoCallEnds : Infinity,
  releasing: undefined,
  // Puts Playwright's own plain checks back (optionalScreenChecks).
  checks: undefined,
};
const optionalScreenKey = Symbol.for("pomerado.optionalScreens");
const optionalScreenPatterns = {
  glyph: ${regExpSource(optionalScreenRegExps.glyph)},
  decline: ${regExpSource(optionalScreenRegExps.decline)},
  without: ${regExpSource(optionalScreenRegExps.without)},
  acts: ${regExpSource(optionalScreenRegExps.acts)},
  accepts: ${regExpSource(optionalScreenRegExps.accepts)},
  decides: ${regExpSource(optionalScreenRegExps.decides)},
  acknowledges: ${regExpSource(optionalScreenRegExps.acknowledges)},
};
const optionalScreenConsent = { source: ${JSON.stringify(optionalScreenRegExps.consent.source)}, flags: ${JSON.stringify(optionalScreenRegExps.consent.flags)} };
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
// A recognizer by an id alone joins the XPath, as id('...'), which the browser looks up at once.
const optionalScreenTrigger = (p) => {
  const others = optionalScreenSet.entries.filter((entry) => !entry.known)
    .map((entry) => optionalScreenOn(entry.screen, p))
    .filter((each) => each !== undefined && !optionalScreenDialogLike(each));
  const byId = (locator) => /^locator\('#([A-Za-z][\w-]*)'\)$/.exec(String(locator))?.[1];
  const ids = others.flatMap((each) => byId(each) ?? []);
  const xpath = (optionalScreenSet.known ? ${JSON.stringify(triggerXPath(true))} : ${JSON.stringify(triggerXPath(false))}) +
    (ids.length === 0 ? "" : " | id('" + ids.join(" ") + "')");
  return others.filter((each) => byId(each) === undefined).reduce((any, each) => any.or(each), p.locator(xpath));
};
// A cheap look in the page, before any recognizer is read: whether anything a screen may be shows, a
// dialog, a modal, an open dialog element, a consent platform's banner or a fixed or sticky element,
// that the last look did not already settle: one that found no declared screen, or only screens it
// kept or refused. A mutation observer the first look installs notes what changed since. Nothing
// changed answers at once. Otherwise the look finds what may be a screen without reading every
// element's style: dialogs by selector, the elements added or changed since, and the topmost element
// at points across the viewport, in open shadow roots too, each with its fixed or sticky ancestor.
// A change counts only inside such an element: a page appending scripts, pixels or rows to its body
// does not. Such an element going away counts too, since it may have covered a screen or matched
// beside one. It returns "none" or "check".
const optionalScreenGateInPage = ({ settled, dialogs }) => {
  const key = Symbol.for("pomerado.optionalScreens.gate");
  let state = globalThis[key];
  if (state === undefined || state.document !== document) {
    state = { document, dirty: true, overflow: true, targets: new Set(), added: [], candidates: new Set(), roots: [], at: 0 };
    globalThis[key] = state;
    new MutationObserver((records) => {
      state.dirty = true;
      for (const record of records) {
        if (state.targets.size >= 1000 || state.added.length >= 1000) {
          state.overflow = true;
          break;
        }
        state.targets.add(record.target);
        for (const node of record.addedNodes) if (node.nodeType === 1) state.added.push(node);
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  // A page can show a screen without changing its document, such as through an animation, so a look
  // reads the page again at least every two seconds.
  if (settled && !state.dirty && Date.now() - state.at < 2000) return "none";
  const page = new Set([document.documentElement, document.body]);
  const styles = new Map();
  const position = (element) => {
    if (!styles.has(element)) styles.set(element, getComputedStyle(element).position);
    return styles.get(element);
  };
  const rootLike = (element) =>
    !page.has(element) && (element.matches(dialogs) || position(element) === "fixed" || position(element) === "sticky");
  const visible = (element) => {
    if (!element.isConnected) return false;
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return false;
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none";
  };
  const candidates = state.candidates;
  // Each added element and up to a few hundred elements inside it, and each changed element.
  let budget = 400;
  for (const node of state.added) {
    if (budget <= 0) break;
    if (!node.isConnected) continue;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    for (let element = node; element !== null && budget > 0; element = walker.nextNode(), budget -= 1)
      if (rootLike(element)) candidates.add(element);
  }
  for (const target of state.targets) {
    if (budget <= 0) break;
    budget -= 1;
    if (target.nodeType === 1 && target.isConnected && rootLike(target)) candidates.add(target);
  }
  for (const element of document.querySelectorAll(dialogs)) if (!page.has(element)) candidates.add(element);
  // The topmost element at points across the viewport, near its edges and corners too, found
  // through open shadow roots as a click's hit test is, and its nearest fixed or sticky ancestor,
  // the shadow hosts it sits in included.
  const width = innerWidth;
  const height = innerHeight;
  for (const x of [0.03, 0.25, 0.5, 0.75, 0.96])
    for (const y of [0.03, 0.25, 0.5, 0.75, 0.96]) {
      let hit = document.elementFromPoint(x * width, y * height);
      for (let depth = 0; hit?.shadowRoot && depth < 8; depth += 1) {
        const inner = hit.shadowRoot.elementFromPoint(x * width, y * height);
        if (inner === null || inner === hit) break;
        hit = inner;
      }
      for (let element = hit; element !== null && !page.has(element);
        element = element.parentElement ?? element.getRootNode()?.host ?? null)
        if (rootLike(element)) {
          candidates.add(element);
          break;
        }
    }
  for (const element of [...candidates]) if (!element.isConnected) candidates.delete(element);
  const roots = [...candidates].filter(visible);
  const touched = [...state.targets].some((target) =>
    roots.some((root) => root === target || root.contains(target)));
  const known = settled && !state.overflow && !touched && roots.every((root) => state.roots.includes(root)) &&
    state.roots.every((root) => roots.includes(root));
  state.targets = new Set();
  state.added = [];
  state.overflow = false;
  state.dirty = false;
  state.roots = roots;
  state.at = Date.now();
  return roots.length === 0 || known ? "none" : "check";
};
// For each page, the key of the last full look that settled it: it found no declared screen, or only
// screens it kept or refused. The key names the set's version and, when the look kept a screen for
// holding what the step reads or acts on, what that is, so a grown set, or a step that reads or acts
// on something else, looks again. A look that kept none for that settles the page for every step.
const optionalScreenSettled = new WeakMap();
const optionalScreenSettleKey = (holds) =>
  optionalScreenSet.version + "\n" + holds.map((held) => String(held)).join("\n");
const optionalScreenGate = (p, holds) =>
  p.evaluate(optionalScreenGateInPage, {
    settled: [optionalScreenSettleKey(holds), String(optionalScreenSet.version)].includes(optionalScreenSettled.get(p)),
    dialogs: optionalScreenDialogs + (optionalScreenSet.known ? ", " + optionalScreenKnownBanners : ""),
  })
    .catch((error) => {
      if (waitContextLost(error)) return "none";
      throw error;
    });
// Why a close control's name may not be clicked, if it may not. In every case its name must not
// act or decide, past what a "continue without" names as what it goes without. A declared screen's
// control must then be a close glyph or start by closing or declining; a known consent platform's
// reject control, which its platform names, must not read as accepting. A control's label and its
// visible text are each such a name, and both must pass.
const optionalScreenNameRefusal = (entry, names) => {
  if (names.length === 0) return "no_name";
  for (const name of names) {
    const rest = name.replace(optionalScreenPatterns.without, "");
    if (entry.known) {
      if (optionalScreenPatterns.accepts.test(rest)) return "accepts";
    } else if (!optionalScreenPatterns.glyph.test(name)) {
      if (!optionalScreenPatterns.decline.test(name)) return "not_a_decline";
    }
    if (!optionalScreenPatterns.glyph.test(name) &&
      (optionalScreenPatterns.acts.test(rest) || optionalScreenPatterns.decides.test(rest))) return "acts";
  }
  return undefined;
};
// For each visible match of the close control: whether it sits inside the screen, whether a click at
// its centre would reach it (another screen may lie over this one), its names, whether a click there
// would submit a form, whether the screen is a dialog, a modal or a fixed overlay, and the decision
// words of the controls other than it in the dialog or overlay the screen sits in.
const optionalScreenInPage = (screen, { controls, decides }) => {
  const decision = new RegExp(decides.source, decides.flags);
  // A name as the checks read it, whole up to a length no control's name reaches.
  const clean = (text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 2000);
  // An element's label (what aria-labelledby names, else aria-label, as an accessible name is
  // computed) and its visible text, each once.
  const names = (element) => {
    let label = "";
    const by = element.getAttribute("aria-labelledby");
    if (by !== null) {
      const root = element.getRootNode();
      label = by.split(/\s+/).map((id) => (root.getElementById?.(id) ?? element.ownerDocument.getElementById(id))?.textContent ?? "").join(" ");
    }
    if (label.trim() === "") label = element.getAttribute("aria-label") ?? "";
    let text = element.localName === "input" ? element.value || element.getAttribute("title") || ""
      : element.innerText ?? element.textContent ?? "";
    if (clean(text) === "" && clean(label) === "")
      text = element.getAttribute("title") ?? element.querySelector("img[alt]")?.getAttribute("alt") ?? "";
    return [...new Set([clean(label), clean(text)].filter((name) => name !== ""))];
  };
  const visible = (element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const up = (element) => element.parentElement ?? element.getRootNode()?.host ?? null;
  // The dialog, modal or fixed or sticky element the screen is, or sits in.
  let shape = null;
  for (let element = screen; element !== null && element !== undefined && shape === null; element = up(element)) {
    const role = element.getAttribute("role");
    const position = getComputedStyle(element).position;
    if (role === "dialog" || role === "alertdialog" || element.getAttribute("aria-modal") === "true" ||
      element.localName === "dialog" || position === "fixed" || position === "sticky") shape = element;
  }
  const clickable = 'button, a[href], input[type="submit"], input[type="button"], [role="button"], [role="link"]';
  const deciding = [...new Set([...screen.querySelectorAll(clickable), ...(shape?.querySelectorAll(clickable) ?? [])])]
    .filter((element) => visible(element))
    .flatMap((element) => {
      const word = names(element).map((name) => decision.exec(name)?.[0]).find((each) => each !== undefined);
      return word === undefined ? [] : [{ element, word: word.toLowerCase() }];
    });
  // A click on an element submits a form when it is a submit button, by the type the browser gives
  // it (one with no type, or a type a button doesn't take, is one), or a label of one.
  const submitter = (element) => {
    if (element === null || element === undefined || element.nodeType !== 1) return false;
    if (element.localName === "input") return element.type === "submit" || element.type === "image";
    if (element.localName === "button") return element.type === "submit" && element.form !== null;
    return false;
  };
  const submits = (element) => submitter(element) || (element.localName === "label" && submitter(element.control));
  // The kind of control a record names: a widget role, else its element's own name.
  const kinds = ["button", "link", "menuitem", "tab", "option", "checkbox", "switch", "radio"];
  const kind = (element) => {
    const role = element.getAttribute("role");
    return kinds.includes(role) ? role : /^[a-z][a-z0-9-]{0,30}$/.test(element.localName) ? element.localName : "element";
  };
  return controls.map((control) => {
    const decisions = [...new Set(deciding.filter(({ element }) => element !== control).map(({ word }) => word))].slice(0, 3);
    // A control in a shadow root is hit-tested in that root, which reports its own elements.
    const box = control.getBoundingClientRect();
    const root = control.getRootNode();
    const at = typeof root.elementFromPoint === "function" ? root : control.ownerDocument;
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    let hit = at.elementFromPoint(x, y);
    // Into the open shadow roots under the point, to the element a click there lands on.
    for (let depth = 0; hit?.shadowRoot && depth < 8; depth += 1) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    const within = (element) => element !== null && (control === element || control.contains(element) ||
      (element.getRootNode() !== root && control.contains(element.getRootNode().host)));
    const reached = within(hit);
    // What a click there reaches: the element hit and every element it bubbles through, the
    // control's own ancestors included; what the control holds; and the labels among them.
    const path = [];
    for (let element = reached ? hit : control; element !== null && element !== undefined; element = up(element)) path.push(element);
    const wouldSubmit = [...path, ...control.querySelectorAll("*")].some(submits);
    return {
      inside: screen.contains(control),
      reached,
      names: names(control),
      role: kind(control),
      submits: wouldSubmit,
      shaped: shape !== null,
      decisions,
    };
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
// Why a screen was kept or refused, value-free: the kind of thing found, never the page's own text.
const optionalScreenWhy = {
  ambiguous: (count) => "its recognizer matches " + count + " visible elements",
  holds: () => "it holds what the step reads or acts on",
  outside: () => "its close control does not show inside it",
  not_overlay: () => "it is no dialog, modal or fixed overlay",
  decision: (words) => "it asks for a decision (" + words.join(", ") + ")",
  submits: (role) => "its close control (" + role + ") would submit a form",
  no_name: (role) => "its close control (" + role + ") has no name",
  not_a_decline: (role) => "its close control's (" + role + ") name does not read as closing or declining",
  acts: (role) => "its close control's (" + role + ") name does more than close or decline",
  accepts: (role) => "its reject control's (" + role + ") name reads as accepting",
  form: () => "it holds a form field",
  consent: () => "it reads as a consent, privacy or terms notice",
  choice: () => "it offers more than an acknowledgement or a close",
  covered: () => "its acknowledgement does not show uncovered",
  tries: () => "the call already tried two such overlays",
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
        optionalScreenSet.held = true;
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
      // A wait still fails on it: the page is not settled.
      optionalScreenSet.unsettled = true;
      return false;
    }
    // The elements checked are the ones clicked: handles, so a control the page swaps in between is
    // never clicked unchecked.
    const handles = await controls.filter({ visible: true }).elementHandles().catch(() => []);
    try {
      return await optionalScreenCloseThrough(entry, handle, handles, shown, left, where);
    } finally {
      await Promise.all(handles.map((each) => each.dispose().catch(() => undefined)));
    }
  } finally {
    await handle.dispose().catch(() => undefined);
  }
};
// Checks each of the close control's elements in the screen, and clicks the first inside it unless a
// check refuses it.
const optionalScreenCloseThrough = async (entry, handle, handles, shown, left, where) => {
  if (handles.length === 0) {
    optionalScreenNote(entry, "kept", where, "outside", optionalScreenWhy.outside());
    return false;
  }
  let read;
  try {
    read = await handle.evaluate(optionalScreenInPage, { controls: handles, decides: optionalScreenDecides });
  } catch (error) {
    if (waitContextLost(error)) return false;
    // A control in another frame than the screen is not inside it.
    read = handles.map(() => ({ inside: false }));
  }
  const index = read.findIndex((each) => each.inside);
  if (index < 0) {
    optionalScreenNote(entry, "kept", where, "outside", optionalScreenWhy.outside());
    return false;
  }
  const control = read[index];
  const reason = !control.shaped ? "not_overlay"
    : !entry.known && control.decisions.length > 0 ? "decision"
    : control.submits ? "submits"
    : optionalScreenNameRefusal(entry, control.names);
  if (reason !== undefined) {
    optionalScreenNote(entry, "refused", where, reason,
      optionalScreenWhy[reason](reason === "decision" ? control.decisions : control.role));
    return false;
  }
  // Another screen over this one is closed first: this one waits for a later pass.
  if (!control.reached) return false;
  entry.closed += 1;
  optionalScreenSet.used += 1;
  await handles[index].click({ timeout: Math.min(waitLimits.action, left()) }).catch(() => undefined);
  const gone = await shown.first().waitFor({ state: "hidden", timeout: Math.min(1000, left()) }).then(() => true, () => false);
  optionalScreenNote(entry, gone ? "closed" : "tried", where, undefined, "through its close control (" + control.role + ")");
  return true;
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
      if (Date.now() >= until) {
        optionalScreenSet.unsettled = true;
        break;
      }
      if (await optionalScreenClose(entry, p, counts[index], holds, until, where, loud)) closedNow += 1;
    }
    closed += closedNow;
    if (closedNow === 0) break;
  }
  return closed;
};
// The waits call it while what they read or act on is held back, and the handler before an action;
// holds are the locators of what the step reads or acts on. The page's own cheap look comes first,
// then every recognizer at once, and either ends it when no declared screen shows. A look that
// closes nothing settles the page: until something changes in or around what may be a screen, or
// the set or what the step reads or acts on changes, the cheap look ends the next ones. A look that
// another began closing meanwhile, such as the handler before an action, leaves the page to it.
const optionalScreensClear = async (p, holds, until, where, loud = true) => {
  if (optionalScreenSet.entries.length === 0 || optionalScreenSet.closing || !optionalScreenLive()) return 0;
  if ((await optionalScreenGate(p, holds)) === "none" || optionalScreenSet.closing) return 0;
  const key = optionalScreenSettleKey(holds);
  optionalScreenSettled.delete(p);
  optionalScreenSet.closing = true;
  optionalScreenSet.unsettled = false;
  optionalScreenSet.held = false;
  try {
    const counts = await optionalScreenCounts(p);
    const closed = counts.every((count) => count === 0) ? 0 : await optionalScreensPass(p, holds, until, where, loud, counts);
    if (closed === 0 && !optionalScreenSet.unsettled)
      optionalScreenSettled.set(p, optionalScreenSet.held ? key : String(optionalScreenSet.version));
    return closed;
  } finally {
    optionalScreenSet.closing = false;
  }
};
// Runs a wait's action with what the wait reads added to what the step acts on, so the look before
// the action's own click keeps a screen holding either; once the action ran, nothing a waitForReady
// waited for before is what the next action acts on.
const optionalScreensActing = async (holds, action) => {
  optionalScreenSet.focus = [...optionalScreenSet.focus, ...holds];
  try {
    return await action();
  } finally {
    optionalScreenSet.focus = [];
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
// The handler's look at the dialog it met (matched), kept in the page for its document: since when
// the same dialog has stood through looks at most gap ms apart, its text unchanged and nothing in it
// busy, how many looks met it, and the dialogs already tried. Once it has stood for looks looks and
// stand ms and was not tried, it answers "try", or why one acknowledgement can't close it: it holds
// a form field or a widget to choose with, a link away, or a text that reads as a consent, privacy
// or terms notice. Any other look answers null. Given no looks, it answers whether matched is the
// dialog the last look met.
const optionalScreenStuckInPage = (matched, { looks, stand, gap, consent }) => {
  const key = Symbol.for("pomerado.optionalScreens.stuck");
  const state = (globalThis[key] ??= { last: null, tried: new WeakSet() });
  if (looks === undefined) return state.last === matched;
  const now = Date.now();
  const text = matched.innerText ?? "";
  const busy = matched.matches('[aria-busy="true"]') || matched.querySelector(
    '[aria-busy="true"], [role="progressbar"], [role="status"], [aria-live="polite"], [aria-live="assertive"], [class*="spinner" i], [class*="loader" i], [class*="loading" i]') !== null;
  if (state.last !== matched || state.text !== text || busy || now - state.at > gap)
    Object.assign(state, { last: matched, text, since: now, looks: 0 });
  state.at = now;
  state.looks += 1;
  if (busy || state.looks < looks || now - state.since < stand || state.tried.has(matched)) return null;
  if (!["dialog", "alertdialog"].includes(matched.getAttribute("role")) && matched.getAttribute("aria-modal") !== "true" &&
    matched.localName !== "dialog") return null;
  state.tried.add(matched);
  const shown = (element) => element.getClientRects().length > 0;
  const fields = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]), ' +
    'select, textarea, [contenteditable]:not([contenteditable="false"]), [role="radio"], [role="checkbox"], [role="option"], [role="switch"], ' +
    '[role="combobox"], [role="listbox"], [role="textbox"], [role="searchbox"], [role="spinbutton"], [role="slider"], [role="tab"], [role^="menuitem"]';
  if ([...matched.querySelectorAll(fields)].some(shown)) return "form";
  if ([...matched.querySelectorAll("a[href]")].some((link) => shown(link) && !/^\s*(?:#|javascript:)/i.test(link.getAttribute("href")))) return "choice";
  if (new RegExp(consent.source, consent.flags).test(text)) return "consent";
  return "try";
};
// A dialog the handler before an action keeps meeting on page p while closing nothing (any, its
// first visible match), and that no screen of the set is in or holds: its one try, as the comment
// at the top of this file says, with one record either way. A look that tries nothing costs one
// read of the page.
const optionalScreenStuck = async (p, any) => {
  const verdict = await any.evaluate(optionalScreenStuckInPage, { looks: 3, stand: 10000, gap: 1500, consent: optionalScreenConsent }, { timeout: 1000 })
    .catch(() => null);
  if (verdict === null) return;
  const unnamed = { name: "unnamed overlay", noted: new Set() };
  const cannot = (reason, role) =>
    optionalScreenNote(unnamed, "refused", "before an action", reason, "an overlay the runtime can't close: " + optionalScreenWhy[reason](role));
  const overlay = await any.elementHandle({ timeout: 1000 }).catch(() => null);
  if (overlay === null) return;
  const handles = [overlay];
  try {
    // The dialog checked is the one tried: the page may have swapped its first match meanwhile.
    if (!(await overlay.evaluate(optionalScreenStuckInPage, {}).catch(() => false))) return;
    // A screen of the set, a consent platform's banner among them, keeps what its own checks decided,
    // and so does a dialog that holds what the step reads or acts on.
    const near = (elements, dialog) => elements.some((element) => element.contains(dialog) || dialog.contains(element));
    const kept = [...optionalScreenSet.entries.map((entry) => optionalScreenOn(entry.screen, p)), ...optionalScreenSet.focus]
      .filter((each) => each !== undefined && each.page() === p);
    const holds = await Promise.all(kept.map((each) => each.filter({ visible: true }).evaluateAll(near, overlay).catch(() => true)));
    if (holds.some(Boolean)) return;
    if (verdict !== "try") return cannot(verdict);
    const controls = [];
    for (const each of await overlay.$$('button, a[href], input[type="submit"], input[type="button"], [role="button"], [role="link"]')) {
      handles.push(each);
      if (await each.isVisible().catch(() => false)) controls.push(each);
    }
    const reads = controls.length === 0 ? [] : await overlay.evaluate(optionalScreenInPage, { controls, decides: optionalScreenDecides });
    const lone = (name) => optionalScreenPatterns.glyph.test(name) || optionalScreenPatterns.acknowledges.test(name);
    if (reads.length === 0 || !reads.every((each) => each.names.length > 0 && each.names.every(lone))) return cannot("choice");
    const index = reads.findIndex((each) => each.inside && each.reached && !each.submits);
    const submitting = reads.find((each) => each.submits);
    if (index < 0) return cannot(submitting === undefined ? "covered" : "submits", submitting?.role);
    if (optionalScreenSet.unnamed >= 2) return cannot("tries");
    optionalScreenSet.unnamed += 1;
    await controls[index].click({ timeout: waitLimits.action }).catch(() => undefined);
    const gone = await overlay.waitForElementState("hidden", { timeout: 1000 }).then(() => true, () => false);
    const name = reads[index].names[0];
    const said = optionalScreenPatterns.glyph.test(name) ? "×" : name.trim().toLowerCase();
    optionalScreenNote(unnamed, gone ? "closed" : "tried", "before an action", undefined,
      "through its acknowledgement or close control (" + reads[index].role + ' "' + said + '")');
  } finally {
    await Promise.all(handles.map((each) => each.dispose().catch(() => undefined)));
  }
};
// Before each action on page p, such as a click, a fill or a press, Playwright looks once for any
// declared screen there and runs the handler when one shows, which closes it as a wait would. The
// last waitForReady's control is what the action acts on. A later optionalScreens of the same call
// installs the handler again with the grown set. A dialog it keeps meeting while closing nothing gets
// one try (optionalScreenStuck).
const optionalScreenWatch = async (p) => {
  if (typeof p.addLocatorHandler !== "function") return;
  const before = optionalScreenSet.handlers.get(p);
  if (before !== undefined) await p.removeLocatorHandler(before).catch(() => undefined);
  optionalScreenSet.handlers.delete(p);
  // Playwright reads a handler's locator strictly: its first visible match stands for all of them.
  const any = optionalScreenTrigger(p).filter({ visible: true }).first();
  await p.addLocatorHandler(any, async () => {
    // A best effort: the action goes on whatever happens here, such as the page closing midway.
    const closed = await optionalScreensClear(p, optionalScreenSet.focus, Date.now() + waitLimits.action, "before an action", false)
      .catch(() => undefined);
    if (closed === 0 && !optionalScreenSet.closing && optionalScreenLive())
      await optionalScreensHeld(() => optionalScreenStuck(p, any)).catch(() => undefined);
  }, { noWaitAfter: true });
  optionalScreenSet.handlers.set(p, any);
};
// Playwright takes no look before a plain check of the page: a locator's count(), isVisible() or
// isHidden(). While the set lives it wraps them, so one made outside a wait and outside a close also
// takes the look an action takes (optionalScreenWatch), keeping what it checks as a wait keeps what it
// reads, and a screen that opened after the last look is closed before the check's answer is given.
// The check goes out at once, beside the look's first read, and goes out again only when the look
// closed something. Checks made while a look runs on their page share it, and it keeps what each
// checks. Each wrapper holds Playwright's own check, which the next set wraps instead of a wrapper a
// set left behind, and which core's own helpers call, so only a tool's own checks take the look.
const optionalScreenOwnCheck = Symbol.for("pomerado.optionalScreens.ownCheck");
const optionalScreenCheck = (locator, name) => (locator[name][optionalScreenOwnCheck] ?? locator[name]).call(locator);
const optionalScreenLooking = new WeakMap();
const optionalScreenChecks = () => {
  if (typeof page?.locator !== "function") return undefined;
  const prototype = Object.getPrototypeOf(page.locator(":root"));
  const own = (name) => prototype[name]?.[optionalScreenOwnCheck] ?? prototype[name];
  const visible = own("isVisible");
  // How many screens the look before locator's check closed, or undefined when it takes none.
  const look = (locator) => {
    if (waitsRunning > 0 || optionalScreenSet.closing || !optionalScreenLive() || typeof locator?.page !== "function") return undefined;
    const p = locator.page();
    const any = optionalScreenSet.handlers.get(p);
    if (any === undefined) return undefined;
    if (!optionalScreenLooking.has(p)) {
      const holds = [...optionalScreenSet.focus];
      const closed = visible.call(any)
        .then((shown) => (shown ? optionalScreensClear(p, holds, Date.now() + waitLimits.action, "before a page check", false) : 0))
        .catch(() => 0)
        .finally(() => optionalScreenLooking.delete(p));
      optionalScreenLooking.set(p, { holds, closed });
    }
    const running = optionalScreenLooking.get(p);
    running.holds.push(locator);
    return running.closed;
  };
  const restores = ["count", "isVisible", "isHidden"].filter((name) => typeof prototype[name] === "function").map((name) => {
    const check = own(name);
    const looked = function (...args) {
      const closed = look(this);
      const first = check.apply(this, args);
      if (closed === undefined) return first;
      // Its failure reaches the caller through the promise returned, and is never left unheard meanwhile.
      first.catch(() => undefined);
      return closed.then((count) => (count === 0 ? first : check.apply(this, args)));
    };
    looked[optionalScreenOwnCheck] = check;
    prototype[name] = looked;
    return () => {
      if (prototype[name] === looked) prototype[name] = check;
    };
  });
  return () => restores.forEach((restore) => restore());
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
  set.checks?.();
  set.checks = undefined;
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
  optionalScreenSet.version += 1;
  const context = page.context();
  context[optionalScreenKey] = optionalScreenSet;
  optionalScreenSet.context = context;
  for (const each of context.pages()) await optionalScreenWatch(each);
  optionalScreenSet.checks ??= optionalScreenChecks();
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
