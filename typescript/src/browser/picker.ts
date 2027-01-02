import { Schema } from "effect";
import { timeoutDefaults } from "../runtime/deadline.js";
import { operationErrors } from "../runtime/operation-failure.js";
import { foldChoiceText, rankByWords, spellingsOf, unitAmount } from "../runtime/text.js";
import { typeKeys, typingPauses } from "../runtime/typing-pace.js";
import { addressRequest } from "./picker-address.js";
import { cleanRanks, closestFirst, pickerRanks, rankChoices } from "./picker-rank.js";

/**
 * The page's state for one picker, read in the control's own frame: every `phase` runs this one
 * self-contained function, so it travels to the page through `evaluate` whole. It finds the
 * picker's popup (the listbox the control owns through `aria-controls`, `aria-owns` or
 * `aria-activedescendant`, else a list, menu, table or dialog that showed since the picker
 * started, else one beside the control), its options, its search box and any loading sign,
 * looking through open shadow roots. It marks what it found with `data-pomerado-pick*`
 * attributes so the page code can click them with real Playwright input.
 */
const pickerPageCode = String.raw`(element, args) => {
  const doc = element.ownerDocument;
  const win = doc.defaultView;
  const store = (win[Symbol.for("pomerado.picker")] ??= new Map());
  const state = store.get(args.token) ?? { before: new WeakSet(), signs: new WeakSet() };
  store.set(args.token, state);
  const token = args.token;
  if (args.phase === "cleanup") {
    store.delete(token);
    if (store.size === 0) delete win[Symbol.for("pomerado.picker")];
  }
  const roots = [doc];
  for (let index = 0; index < roots.length; index++)
    for (const host of roots[index].querySelectorAll("*")) if (host.shadowRoot) roots.push(host.shadowRoot);
  const up = (node) => node.parentNode || node.host || null;
  const holds = (outer, node) => {
    for (let at = node; at; at = up(at)) if (at === outer) return true;
    return false;
  };
  // Every match in the page, or within one element, through open shadow roots.
  const all = (selector, within) => {
    if (!within) return roots.flatMap((root) => [...root.querySelectorAll(selector)]);
    const home = within.getRootNode();
    const found = [...within.querySelectorAll(selector)];
    for (const root of roots) if (root !== doc && root !== home && holds(within, root.host)) found.push(...root.querySelectorAll(selector));
    return found;
  };
  const tagged = (name, value) => all("[" + name + "=" + JSON.stringify(value) + "]")[0] ?? null;
  const untag = () => {
    for (const name of ["data-pomerado-pick", "data-pomerado-pick-hit", "data-pomerado-pick-confirm"])
      for (const found of all("[" + name + "^=" + JSON.stringify(token) + "]")) found.removeAttribute(name);
  };
  if (args.phase === "cleanup") {
    untag();
    for (const name of ["data-pomerado-pick-popup", "data-pomerado-pick-search", "data-pomerado-pick-scroll", "data-pomerado-pick-go"])
      for (const found of all("[" + name + "=" + JSON.stringify(token) + "]")) found.removeAttribute(name);
    return null;
  }
  const clean = (text) => String(text ?? "").replace(/[\u200B\u2060\uFEFF\u00AD]/g, "").replace(/\s+/g, " ").trim();
  const style = (node) => win.getComputedStyle(node);
  // Shown: laid out bigger than a dot, not hidden by CSS, and not clipped to nothing by itself
  // or a wrapper (a screen-reader-only copy of a list, or a closed dropdown clipped away, is not
  // the list a person sees).
  const clippedAway = (css) =>
    /^rect\(\s*0(px)?,?\s+0(px)?,?\s+0(px)?,?\s+0(px)?\s*\)$/.test(css.clip) || /inset\(\s*(50|100)%/.test(css.clipPath);
  const shown = (node) => {
    if (!node || !node.isConnected || !(node instanceof win.Element)) return false;
    const box = node.getBoundingClientRect();
    if (box.width <= 2 || box.height <= 2) return false;
    if (node.checkVisibility && !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    if (clippedAway(style(node))) return false;
    for (let at = up(node), depth = 0; at && depth < 15; at = up(at), depth++) {
      if (!(at instanceof win.Element)) continue;
      const css = style(at);
      if (css.overflow === "visible" && css.clip === "auto" && css.clipPath === "none") continue;
      if (clippedAway(css)) return false;
      const outer = at.getBoundingClientRect();
      if (outer.width <= 2 || outer.height <= 2) return false;
    }
    return true;
  };
  const editable = (node) =>
    node instanceof win.HTMLTextAreaElement
      ? !node.readOnly && !node.disabled
      : node instanceof win.HTMLInputElement
        ? /^(|text|search|email|url|tel|number)$/i.test(node.getAttribute("type") ?? "") && !node.readOnly && !node.disabled
        : node instanceof win.HTMLElement && node.isContentEditable;
  const fieldText = (node) =>
    node instanceof win.HTMLInputElement || node instanceof win.HTMLTextAreaElement
      ? node.value
      : node instanceof win.HTMLSelectElement
        ? (node.selectedOptions[0]?.textContent ?? "") + " " + node.value
        : (node.innerText ?? node.textContent ?? "");
  const focused = () => {
    let active = doc.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    return active;
  };
  if (args.phase === "detect") {
    if (element instanceof win.HTMLSelectElement) return element.multiple ? "select-multiple" : "select";
    if (element instanceof win.HTMLInputElement && element.list instanceof win.HTMLDataListElement) return "datalist";
    if (element.getAttribute("aria-haspopup") === "dialog") return "dialog";
    if (editable(element)) return "typeahead";
    return "dropdown";
  }
  if (args.phase === "select-shown") return shown(element);
  if (args.phase === "focus-inside") {
    const active = focused();
    return Boolean(active && active !== doc.body && (active === element || holds(element, active)));
  }
  // The smallest wrapper around the control that holds no other field a person types into or
  // picks from: it shows the committed choice (a chip, a label beside the input, a read-only
  // copy), and never a neighbour's value.
  const otherField =
    'input:not([type=hidden]):not([readonly]):not([disabled]), textarea:not([readonly]), select, [contenteditable="true"], [role=combobox], [role=textbox], [role=searchbox]';
  const wrapper = () => {
    let best = element;
    for (let at = up(element), depth = 0; at && depth < 3 && at !== doc.body && at instanceof win.Element; at = up(at), depth++) {
      const others = all(otherField, at).filter((found) => found !== element && !holds(element, found) && shown(found));
      if (others.length > 0) break;
      best = at;
    }
    return best;
  };
  const popupRoles = "[role=listbox], [role=menu], [role=option], [role=menuitem], [role=tree], [role=grid], [role=dialog]";
  const visibleText = (root) => {
    const parts = [];
    const visit = (node) => {
      if (node.nodeType === 3) {
        parts.push(node.textContent);
        return;
      }
      if (!(node instanceof win.Element)) {
        for (const child of node.childNodes ?? []) visit(child);
        return;
      }
      if (node !== root && (node.matches(popupRoles) || node.hasAttribute("data-pomerado-pick-popup"))) return;
      if (node instanceof win.HTMLInputElement || node instanceof win.HTMLTextAreaElement) {
        if (node.type !== "hidden" && node.type !== "password") parts.push(" " + node.value + " ");
        return;
      }
      if (node instanceof win.HTMLSelectElement) {
        parts.push(" " + (node.selectedOptions[0]?.textContent ?? "") + " ");
        return;
      }
      if (node !== root && !node.checkVisibility?.({ checkVisibilityCSS: true })) return;
      if (node instanceof win.HTMLElement && /^(script|style|template)$/i.test(node.tagName)) return;
      parts.push(" ");
      for (const child of node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes) visit(child);
      parts.push(" ");
    };
    visit(root);
    return clean(parts.join(""));
  };
  if (args.phase === "readback") {
    const around = wrapper();
    return {
      own: clean(fieldText(element)),
      around: around === element ? "" : visibleText(around),
      hidden: all("input[type=hidden]", around).map((found) => found.value).filter((value) => value !== ""),
    };
  }
  const removeControl =
    '[aria-label*="remove" i], [aria-label*="delete" i], [aria-label*="clear" i], [title*="remove" i], [title*="delete" i], [class*="remove" i], [class*="delete" i], [class*="close" i]';
  if (args.phase === "chips") {
    untag();
    const around = args.within ?? wrapper();
    const selector = args.chips ??
      '[class*="chip" i], [class*="tag" i], [class*="token" i], [class*="pill" i], [class*="badge" i], [class*="multi-value" i], [class*="multivalue" i], [class*="selection__choice" i], [class*="search-choice" i], [class*="selection-item" i]';
    const chipClass = /chip|(^|[\s_-])tags?([\s_-]|$)|token|pill|badge|multi-?value|selection__choice|search-choice|selection-item/i;
    let found = all(selector, around).filter(
      (chip) => shown(chip) && (args.chips || chipClass.test(typeof chip.className === "string" ? chip.className : "")) && !chip.matches(removeControl) && !chip.querySelector("input, textarea") && !holds(chip, element) && !chip.closest("[data-pomerado-pick-popup]"),
    );
    // A chip is the outermost match, never a list that holds several.
    found = found.filter((chip) => !found.some((other) => other !== chip && holds(other, chip)));
    found = found.filter((chip) => all(selector, chip).filter((inner) => inner !== chip && !inner.matches(removeControl)).length < 2 || args.chips);
    return found.map((chip, index) => {
      const tag = token + "-chip-" + index;
      chip.setAttribute("data-pomerado-pick", tag);
      const remove = all(removeControl + ", button, [role=button]", chip).find((inner) => inner !== chip && shown(inner));
      if (remove) remove.setAttribute("data-pomerado-pick-hit", tag);
      const text = [...chip.childNodes].filter((node) => !(node instanceof win.Element && node === remove)).map((node) => node.textContent).join(" ");
      const label = clean(remove ? text.replace(clean(remove.textContent), "") : chip.innerText).replace(/^[\u00D7\u2715\u2716]\s*|\s*[\u00D7\u2715\u2716]$/gu, "");
      return {
        tag,
        removable: Boolean(remove),
        label: label || clean(chip.getAttribute("title")) || clean(chip.getAttribute("aria-label")),
        names: [label, clean(chip.getAttribute("title")), clean(chip.getAttribute("aria-label")), clean(chip.getAttribute("data-value"))].filter(Boolean),
        value: chip.getAttribute("data-value") ?? "",
      };
    });
  }

  // Popups, options and loading signs.
  const containers =
    '[role=listbox], [role=menu], [role=grid], [role=tree], [role=dialog], [role=alertdialog], dialog, [aria-modal="true"], ul, ol, table, [class*="menu" i], [class*="dropdown" i], [class*="popup" i], [class*="popover" i], [class*="popper" i], [class*="suggest" i], [class*="autocomplete" i], [class*="results" i], [class*="options" i], [class*="listbox" i], [class*="lookup" i], [class*="picker" i], [class*="overlay" i]';
  const loadingSigns =
    '[aria-busy="true"], [role=progressbar]:not([aria-valuenow]):not([aria-valuetext]), [class*="loading" i], [class*="spinner" i], [class*="searching" i], [class*="skeleton" i]';
  // Whole status lines, so an option such as "Loading Dock B" stays an option.
  const statusText =
    /^(no (results?|matches|options|items|records|data|suggestions)( found)?|nothing (found|matches)|loading( results| options)?|searching|please (enter|type) .{0,40}|(enter|type) (at least )?\d+ (or more )?(characters?|letters?)|type to search|start typing.{0,40}|\d+ results? (are |is )?available)[.!\u2026]*$/i;
  const loadingText = /^(loading|searching)( results| options)?[.!\u2026]*$/i;
  const excluded =
    /(^|[\s_-])(group|header|heading|separator|divider|no-?results?|no-?options|no-?matches|no-?data|empty|loading|searching|optgroup|placeholder|footer|message)([\s_-]|$)/i;
  const creation = (node, text) =>
    /^\+?\s*(add|create)\s+(new\b|["\u201C\u2018'])/i.test(text) || node.matches('[class*="create-option" i], [class*="option-create" i], [data-create]');
  const tiers = [
    "[role=option]",
    "[role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=treeitem]",
    "[role=row], tr",
    "li",
    '[data-value], [data-option], [data-id], [data-key], [data-code], [class*="option" i], [class*="item" i], [class*="result" i], [class*="suggestion" i]',
  ];
  const optionsOf = (popup, statuses) => {
    const candidates = args.option ? [args.option] : tiers;
    for (const selector of candidates) {
      let found = all(selector, popup).filter((node) => node !== popup && shown(node));
      found = found.filter((node) => {
        if (node.matches("[role=presentation], [role=none], [role=separator], [role=group], [role=heading], [role=status], [role=alert]")) return false;
        if (node.matches("tr, [role=row]") && node.querySelector("th, [role=columnheader]")) return false;
        if (node.querySelector("input:not([type=checkbox]):not([type=radio]):not([type=hidden]), textarea")) return false;
        const text = clean(node.innerText);
        const hasValue = node.hasAttribute("data-value") || node.hasAttribute("data-id") || node.hasAttribute("data-key");
        if (!args.option && ((typeof node.className === "string" && excluded.test(node.className)) || (!hasValue && statusText.test(text)))) {
          statuses.push(text);
          return false;
        }
        return text !== "" || node.hasAttribute("aria-label") || node.hasAttribute("title");
      });
      // Rows and list items: the innermost. Elements found by class: the outermost that is not a
      // list of several (an option's label span is part of the option).
      if (!args.option && (selector === tiers[2] || selector === tiers[3]))
        found = found.filter((node) => !found.some((other) => other !== node && holds(node, other)));
      if (!args.option && selector === tiers[4]) {
        found = found.filter((node) => found.filter((other) => other !== node && holds(node, other)).length < 2);
        found = found.filter((node) => !found.some((other) => other !== node && holds(other, node)));
      }
      if (found.length > 0) return found;
    }
    return [];
  };
  const before = (node) => state.before.has(node);
  const kindOf = (popup) =>
    popup.matches('[role=dialog], [role=alertdialog], dialog, [aria-modal="true"]') ? "dialog" : popup.matches("[role=listbox]") ? "listbox" : popup.matches("[role=menu]") ? "menu" : popup.matches("table, [role=grid]") ? "table" : "list";
  const rankOf = (popup) =>
    popup.matches("[role=listbox]") ? 0 : popup.matches("[role=menu], [role=grid], [role=tree]") ? 1 : popup.matches('[role=dialog], [role=alertdialog], dialog, [aria-modal="true"]') ? 2 : popup.matches("table") ? 3 : popup.matches("ul, ol") ? 4 : 5;
  const ids = (node) =>
    node
      ? ["aria-controls", "aria-owns"].flatMap((name) => (node.getAttribute(name) ?? "").split(/\s+/).filter(Boolean))
      : [];
  const byId = (id, near) => {
    const root = near.getRootNode();
    return (root.getElementById ? root.getElementById(id) : null) ?? doc.getElementById(id) ?? all("[id=" + JSON.stringify(id) + "]")[0] ?? null;
  };
  const owners = [element, element.closest("[role=combobox]"), tagged("data-pomerado-pick-search", token), focused()].filter(
    (node, index, list) => node instanceof win.Element && list.indexOf(node) === index,
  );
  const kept = tagged("data-pomerado-pick-popup", token);
  // How the popup was found: given, kept from an earlier look, owned through ARIA, fresh since
  // the picker started, an opened dialog, or beside the control.
  let via = null;
  const findPopup = () => {
    via = "given";
    if (args.popup) return shown(args.popup) ? args.popup : null;
    via = "kept";
    if (kept && shown(kept) && optionsOf(kept, []).length > 0) return kept;
    via = "owned";
    for (const owner of owners) {
      const owned = [...ids(owner).map((id) => byId(id, owner))];
      const activeId = owner.getAttribute("aria-activedescendant");
      if (activeId) owned.push(byId(activeId, owner)?.closest("[role=listbox], [role=menu], [role=grid], [role=tree]") ?? null);
      for (const target of owned) {
        if (!target || !shown(target)) continue;
        const inner = target.matches(popupRoles) ? target : all("[role=listbox], [role=menu], [role=grid], [role=tree]", target).find(shown);
        if (inner) return inner;
        if (optionsOf(target, []).length > 0) return target;
      }
    }
    const fresh = all(containers).filter(
      (node) => !before(node) && !holds(node, element) && shown(node) && optionsOf(node, []).length > 0,
    );
    // A dialog that opened holds the picker's search box and results, even while they are empty.
    const dialogs = all('[role=dialog], [role=alertdialog], dialog[open], [aria-modal="true"]').filter(
      (node) => !before(node) && !holds(node, element) && shown(node),
    );
    const pool = fresh.length > 0 ? fresh : dialogs;
    via = fresh.length > 0 ? "fresh" : "dialog";
    if (pool.length === 0) {
      via = "kept";
      if (kept && shown(kept)) return kept;
      via = "near";
      if (args.near) {
        const near = wrapper();
        const beside = all(containers, up(near) ?? near).filter((node) => !before(node) && !holds(node, element) && shown(node) && optionsOf(node, []).length > 0);
        if (beside.length > 0) return beside[0];
      }
      return null;
    }
    // A list read as it already shows, with no snapshot from before it opened: a popup by its role
    // first, then the list closest to the control.
    const reach = new Map();
    if (args.opened)
      for (const node of pool) {
        let steps = 0;
        for (let at = element; at && !holds(at, node); at = up(at)) steps++;
        reach.set(node, steps);
      }
    pool.sort((a, b) => {
      const closer = args.opened ? Math.min(rankOf(a), 3) - Math.min(rankOf(b), 3) || reach.get(a) - reach.get(b) : 0;
      if (closer !== 0) return closer;
      const order = rankOf(a) - rankOf(b);
      if (order !== 0) return order;
      if (kindOf(a) === "dialog" && kindOf(b) === "dialog") return holds(a, b) ? 1 : holds(b, a) ? -1 : 0;
      const counts = optionsOf(b, []).length - optionsOf(a, []).length;
      if (counts !== 0) return counts;
      return holds(a, b) ? 1 : holds(b, a) ? -1 : 0;
    });
    // A dialog's options often sit in a list or table inside it: the dialog is still the popup.
    const dialog = pool.find((node) => kindOf(node) === "dialog");
    if (dialog && pool.every((node) => node === dialog || holds(dialog, node))) return dialog;
    return pool[0];
  };
  const signsShown = () => all(loadingSigns).filter((node) => (shown(node) || node === element) && !(node instanceof win.HTMLInputElement && node !== element));
  if (args.phase === "snapshot") {
    untag();
    for (const node of all(containers)) if (shown(node) && optionsOf(node, []).length > 0) state.before.add(node);
    for (const node of all('[role=dialog], [role=alertdialog], dialog[open], [aria-modal="true"]')) if (shown(node)) state.before.add(node);
    for (const node of signsShown()) state.signs.add(node);
    state.focusedBefore = focused();
    state.focusedShown = shown(state.focusedBefore);
  }
  // The target's keyboard state: named by aria-activedescendant or focused (strong signs), or
  // marked selected or with an active class (weak signs, which page code counts only once they
  // appear after its own keys, since a saved choice is often marked selected).
  if (args.phase === "active") {
    const target = tagged("data-pomerado-pick", args.tag);
    if (!target) return null;
    const activeIds = owners.map((owner) => owner.getAttribute("aria-activedescendant")).filter(Boolean);
    const classes = typeof target.className === "string" ? target.className : "";
    const field = focused();
    return {
      strong: (target.id !== "" && activeIds.includes(target.id)) || field === target,
      selected: target.getAttribute("aria-selected") === "true",
      marked:
        Boolean(target.getAttribute("data-headlessui-state")?.split(" ").includes("active")) ||
        /(^|[\s_-])(active|focused|is-focused|highlighted|highlight)([\s_-]|$)/i.test(classes),
      inForm: Boolean(field && (field.form || field.closest?.("form"))),
    };
  }

  // A scan: the popup and its options, tagged for the page code.
  untag();
  const popup = findPopup();
  const statuses = [];
  let optionNodes = popup ? optionsOf(popup, statuses) : [];
  if (popup) {
    for (const found of all("[data-pomerado-pick-popup=" + JSON.stringify(token) + "]")) if (found !== popup) found.removeAttribute("data-pomerado-pick-popup");
    popup.setAttribute("data-pomerado-pick-popup", token);
  }
  // The popup's scroller: the popup or the nearest element around its options that scrolls.
  let scroller = null;
  if (popup) {
    const scrolls = (node) => node instanceof win.Element && node.scrollHeight > node.clientHeight + 2 && /(auto|scroll)/.test(style(node).overflowY);
    for (let at = optionNodes[0] ? up(optionNodes[0]) : popup; at; at = up(at)) {
      if (scrolls(at)) {
        scroller = at;
        break;
      }
      if (at === popup) break;
    }
    if (!scroller && scrolls(popup)) scroller = popup;
    for (const found of all("[data-pomerado-pick-scroll=" + JSON.stringify(token) + "]")) if (found !== scroller) found.removeAttribute("data-pomerado-pick-scroll");
    if (scroller) {
      // The next page starts at the last option rendered, so a list that renders beyond its view
      // is stepped through by what it rendered, and never skips an option.
      if (args.scroll === "next") {
        const last = optionNodes.at(-1);
        const lastTop = last ? last.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop : 0;
        scroller.scrollTop = Math.max(scroller.scrollTop + Math.max(scroller.clientHeight - 20, 10), lastTop - 4);
      }
      else if (typeof args.scroll === "number") scroller.scrollTop = args.scroll;
      scroller.setAttribute("data-pomerado-pick-scroll", token);
      if (args.scroll !== undefined && args.scroll !== null) optionNodes = optionsOf(popup, []);
    }
  }
  // The search box a popup brings: the one it holds, or the field that took focus as it opened.
  // A popup that opened to an empty list still brings the search box that took focus.
  let search = null;
  const active = focused();
  const newlyFocused = active !== state.focusedBefore || !state.focusedShown;
  const keptSearch = tagged("data-pomerado-pick-search", token);
  if (!popup && keptSearch && editable(keptSearch) && shown(keptSearch)) search = keptSearch;
  else if (!popup && active && active !== element && newlyFocused && !holds(element, active) && editable(active) && shown(active)) search = active;
  if (popup) {
    const candidates = [
      ...(active && active !== element && editable(active) && shown(active) ? [active] : []),
      ...all("input, textarea, [contenteditable=true]", popup).filter((node) => editable(node) && shown(node)),
      ...(up(popup) ? all("input, textarea", up(popup)).filter((node) => node !== element && !holds(node, element) && editable(node) && shown(node) && !holds(wrapper(), node)) : []),
    ];
    search = candidates.find((node) => node !== element) ?? null;
  }
  for (const found of all("[data-pomerado-pick-search=" + JSON.stringify(token) + "]")) if (found !== search) found.removeAttribute("data-pomerado-pick-search");
  if (search) search.setAttribute("data-pomerado-pick-search", token);
  const counts = new Map();
  const options = optionNodes.map((node, index) => {
    const tag = token + "-" + index;
    node.setAttribute("data-pomerado-pick", tag);
    const lines = (node.innerText ?? node.textContent ?? "").split("\n").map(clean).filter(Boolean);
    const text = clean(lines.join(" "));
    const cells = node.matches("tr, [role=row]")
      ? [...node.querySelectorAll("td, [role=gridcell], [role=cell]")].map((cell) => clean(cell.innerText)).filter(Boolean)
      : [];
    const names = [...new Set([lines[0] ?? "", text, clean(node.getAttribute("aria-label")), clean(node.getAttribute("title")), clean(node.getAttribute("label")), ...cells].filter(Boolean))];
    const value =
      [...(args.valueAttributes ?? []), "data-value", "value", "data-id", "data-key", "data-code", "data-option-value", "data-item-value"]
        .map((name) => node.getAttribute(name))
        .find((found) => found !== null && found.trim() !== "") ?? "";
    const classes = typeof node.className === "string" ? node.className : "";
    const disabled =
      node.getAttribute("aria-disabled") === "true" ||
      node.hasAttribute("disabled") ||
      Boolean(node.closest('[aria-disabled="true"], fieldset[disabled]') && holds(popup, node.closest('[aria-disabled="true"], fieldset[disabled]'))) ||
      /disabled/i.test(classes) ||
      node.getAttribute("data-disabled") === "true" || node.getAttribute("data-disabled") === "";
    // A row's one link or button is what selects it.
    if (node.matches("tr, [role=row]")) {
      const actions = [...node.querySelectorAll("a[href], button, [role=button], [role=link]")].filter(shown);
      if (actions.length === 1) actions[0].setAttribute("data-pomerado-pick-hit", tag);
    }
    // A category the site shows the row with, such as a venue type, as args.category finds it: the
    // row itself, or an element in it, whose own text is no part of the row's place.
    const badge = typeof args.category === "string" && args.category !== "" ? (node.matches(args.category) ? node : node.querySelector(args.category)) : null;
    const category = badge && badge !== node ? clean(badge.innerText ?? badge.textContent ?? "") : "";
    const base = names.join("\u0001") + "\u0000" + value;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return {
      tag,
      key: base + "\u0000" + seen,
      label: lines[0] || clean(node.getAttribute("aria-label")) || clean(node.getAttribute("title")) || value,
      text,
      lines,
      names,
      value,
      disabled,
      creation: creation(node, text),
      categorized: Boolean(badge),
      category,
      selected: node.getAttribute("aria-selected") === "true" || node.getAttribute("aria-checked") === "true",
      top: scroller ? scroller.scrollTop : 0,
    };
  });
  // Still loading: a loading sign new since the snapshot (in the popup, or anywhere not around
  // it), a "Loading" or "Searching" row, or a busy popup. why says which, as kinds and counts:
  // each sign's kind, tag (a custom element's is "custom") and place, never its text.
  const fresh = signsShown().filter((node) => !state.signs.has(node) && (!popup || holds(popup, node) || !holds(node, popup)));
  const loadingRows = statuses.filter((text) => loadingText.test(text)).length;
  const listBusy = Boolean(popup && popup.getAttribute("aria-busy") === "true");
  const loading = fresh.length > 0 || loadingRows > 0 || listBusy;
  const signKind = (node) =>
    node.getAttribute("aria-busy") === "true" ? "busy"
      : node.matches("[role=progressbar]:not([aria-valuenow]):not([aria-valuetext])") ? "progressbar"
      : (/loading|spinner|searching|skeleton/i.exec(node.getAttribute("class") ?? "")?.[0].toLowerCase() ?? "busy");
  const why = loading
    ? {
        signs: fresh.length,
        kinds: fresh.slice(0, 5).map((node) => ({
          sign: signKind(node),
          tag: /^[a-z][a-z0-9]*$/i.test(node.localName) ? node.localName.toLowerCase() : "custom",
          where: node === element ? "field" : !popup ? "page" : holds(popup, node) ? "list" : "outside_list",
        })),
        rows: loadingRows,
        listBusy,
      }
    : null;
  let confirm = null;
  if (popup && kindOf(popup) === "dialog") {
    const button = all("button, [role=button], input[type=button], input[type=submit]", popup).find(
      (node) => shown(node) && !node.disabled && node.getAttribute("aria-disabled") !== "true" &&
        /^(select|choose|ok|okay|done|confirm|use)( (selected|this|item|it))?$/i.test(clean(node.innerText || node.value)),
    );
    if (button) {
      button.setAttribute("data-pomerado-pick-confirm", token);
      confirm = true;
    }
  }
  // A popup's own search button, for a search box that searches only when asked.
  let go = false;
  for (const found of all("[data-pomerado-pick-go=" + JSON.stringify(token) + "]")) found.removeAttribute("data-pomerado-pick-go");
  if (popup && search) {
    const button = all("button, [role=button], input[type=button], input[type=submit]", popup).find(
      (node) => shown(node) && !node.disabled && /^(search|find|go|look ?up)$/i.test(clean(node.innerText || node.value || node.getAttribute("aria-label"))),
    );
    if (button) {
      button.setAttribute("data-pomerado-pick-go", token);
      go = true;
    }
  }
  const inForm = Boolean(search && (search.form || search.closest("form")));
  const expanded = owners.some((owner) => owner.getAttribute("aria-expanded") === "true");
  return {
    popup: Boolean(popup),
    kept: Boolean(popup && popup === kept),
    via: popup ? via : null,
    kind: popup ? kindOf(popup) : null,
    expanded,
    loading,
    why,
    search: Boolean(search),
    go,
    inForm,
    confirm,
    scroll: scroller ? { top: scroller.scrollTop, end: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2 } : null,
    options,
    statuses: statuses.slice(0, 5),
    signature: JSON.stringify([Boolean(popup), Boolean(search), loading, statuses.length, options.map((option) => [option.names[0], option.value, option.disabled])]),
  };
}`;

/**
 * Page code for a Kernel call body, where `page` is in scope: paste it once at the top of the
 * code string, beside `formControlsCode` or `waitCode` when the call needs them too (its names
 * all start with `picker` or `pick`), then call its functions with your verified locators.
 *
 * - `pickValue(control, wanted, options?)` chooses one value in any picker: a native select, an
 *   input with a datalist, an autocomplete or typeahead, an ARIA combobox, a dropdown built from
 *   divs, a dialog with a search box and a results table. `wanted` is the caller's value or a list
 *   of its spellings (`["CA", "California"]`).
 * - `pickValues(control, values, options?)` chooses several in a multi-select: a native
 *   `select[multiple]`, or chips and tags beside a typeahead or dropdown. `options.mode` is
 *   `"add"` (default: keep the chips already there) or `"replace"` (remove the others), and
 *   `options.create` types a value the list lacks and presses Enter to make a free-entry tag.
 * - `pickerOptions(control, options?)` opens the picker (typing `options.query` when given) and
 *   returns `{ kind, options: [{ label, text, value, disabled }] }` (`text` the option's whole text,
 *   every line of it), every option it lists, scrolled
 *   through when the list renders as it scrolls, then closes it: the page's live options for a
 *   caller question or an `available` list.
 * - `pickerTypeAddress(control, address, options?)` types the address into the field as
 *   `matchAddressRows` asks for it, its unit split off (`addressRequest`), key by key as `pickValue`
 *   types, and returns that text as `query`. It reads and picks nothing.
 * - `pickerAddressRows(control, options?)` reads the rows the field's list shows now (the list the
 *   field names, else an ARIA popup, else the list closest to the field, unless `listbox` names
 *   it), without typing, scrolling or opening more, and returns `{ rows: [{ text, categorized }],
 *   read }`: each row's whole text, its lines joined by commas, and whether it shows a category of
 *   its own, which `options.category` finds, a CSS selector matching the row or an element in it,
 *   such as a venue type a map pin lacks; that element's text is left out of the row's. `read` is
 *   the run's effect. Return it from the call and pass it to `matchAddressRows` from
 *   `pomerado/runtime` in the script, which matches with PlaceMatch there, never on the page.
 * - `pickerMatchAddress(control, match, options?)` takes `matchAddressRows`'s answer in the next call,
 *   with the options `pickerAddressRows` had: it finds the row it took in the list open now, at its
 *   place with its text, else the first with its text, and returns `{ picked: true, row, label, unit }`, `row` that row's element, for the
 *   tool to click in the same call, and `unit` for the site's own unit field; or the refusal as it
 *   is, or `option_missing` when the list no longer shows the row.
 *
 * The kind is detected from the control, or set as `options.kind`: `select`, `datalist`,
 * `typeahead` (an editable field: type, then choose a suggestion), `dropdown` (a button or div
 * that opens a list, typing into the search box the list brings when the options it read lack an
 * exact match or are only part of a longer list) or `dialog` (the same, for a launcher that opens a
 * dialog; it clicks the dialog's Select or OK button, or double-clicks the row, when a click alone
 * leaves the dialog open).
 *
 * Matching (see `rankChoices`): a name or value as written, then ignoring case and spacing, then
 * accents and punctuation, then a name whose text
 * before one of its commas (not one between digits) is the value, ignoring the same (rank
 * `leading`: York, UK for York, or Austin, TX, USA for Austin, TX), then an option whose first line
 * is the value's text before one of its commas and whose other lines' comma parts hold each of the
 * value's later parts, in their order, any of them left out (rank `place`: Example Square,
 * Exampleton, CA for a row Example Square above Main St, Exampleton, CA, US), then the same name
 * written another way, word for word, each word as written, a ZIP for its own ZIP+4, a singular or
 * plural, or an abbreviation of the other with no vowel either way, such as Sq for Square, or with
 * one as the first or last of its three letters or more before a unit's number, or, for a value
 * that is a number followed only by its unit, such as 2 lb, a name that is that number followed
 * only by the same unit in another usual spelling, spacing or case, such as 2lb, 2 lbs or 2 pounds
 * (`unitAmount`), while a value of 2 alone never names 2 lb, or, when no name matches so far, a
 * name that is the value read joined, as `rankChoices` reads names, such as Zorb150 for Zorb-150
 * (rank `alike`),
 * then a
 * name holding the value as whole words (New York for York), or, when none does, holding it read
 * joined from the start of one of its words to the end of one, then a
 * name made of the value's words, no more and no fewer, with the parts its or the value's commas or
 * spaced dashes separate in another order and the numbers in the value's order (rank `allWords`:
 * Harbor Street Station, Example City for Example City Harbor Street Station), then a name some of
 * whose whole parts, each keeping its words' order, hold the value's words one for one, each
 * equal or written short in the name, such as Plz for Plaza (rank `anyOrder`: Transit - Lakeside
 * Station, 12 Main St for Lakeside Transit Station), then, for a value with a Korean, Chinese,
 * Japanese or Thai word, a name holding each such word with no digit inside a compound, where a
 * Latin letter or number at its ends runs on into no other, its other words whole and its numbers
 * in order (rank `compound`: 손젤제거 for 젤 제거, never XL码 for L码; in a typeahead's results,
 * ties leave the pick to the first result when it is one of them), then, only with
 * `options.stem` set to true (`pickValues` takes it too), a name with
 * as many words as the value whose words each equal the value's in order or, for words of Latin
 * letters only, begin the value's or begin with them, the shorter of five or more letters, such as
 * Dentistry for Dentist (rank `stem`), then, only with `options.extraWords` set to true and a
 * value with no digit, a name holding every word of the value, in any order and among words the
 * value lacks, each as written or in its singular or plural form, such as Green Seedless Grapes
 * for green grape but not Lemonade for lemon (rank `extraWords`). An option's names are its text, first line, accessible name,
 * `title` and, for a table row, each cell, and its value is `data-value`, `value`, `data-id`,
 * `data-key` or `data-code` (put others first with `options.valueAttributes`). At each rank, once
 * the value as given matches no name there, its other written forms (`spellingsOf`: 5th and Fifth,
 * St and Street or Saint, Ave and Avenue, a state's code and name where a place ends the value
 * (as whole words, only after the value's other words and ending the name or one of its parts),
 * and the like) are tried against names, so Fifth Avenue for 5th Avenue outranks an option with
 * the same words in another order. In a typeahead's or search box's list, when no rank matches,
 * the site's first enabled result is the match when it shares a word with the value (rank
 * `searched`). A best match as written, ignoring case and spacing, ignoring accents and
 * punctuation (from here on a leading "the" makes no other name), at `leading`, at `place` or at
 * `alike` is clean (`cleanRanks`), unless, in a typeahead's results, it matched an option of
 * several lines by its first line alone and an enabled option listed before it holds the value's
 * text before its first comma as whole words in its first line and the value's later comma parts in
 * its text: a search lists the place it means first, so those options tie loosely. In a read, as the
 * runtime declares it for each call, the best match at any rank is picked; in a write, or in code
 * run without the runtime, only a clean one, and one at a looser rank is refused as
 * `option_unclear`, alone or tied. Two options at the best rank are ambiguous, unless they are
 * copies with one label, text and a value, such as a country listed twice, which are one option, so
 * the first enabled copy is picked; an "Add ..." or "Create ..." row is never matched.
 *
 * The query is typed key by key, as a person types it, never filled at once, after clearing any
 * text the field holds. Waits follow the page, never a fixed pause: after typing, the options count once no loading
 * sign shows (a busy region, an indeterminate progress bar, a loading or spinner class, a
 * "Loading" or "Searching" row), no request the picker's actions started is in flight, and they
 * have held still for `settleMs`; with no reaction at all, the field is typed again
 * (a popup's search box then gets its Search button, or Enter when it is in no form).
 * A list for a stale query that lacks the value is typed once more, its last key only once the
 * page's own requests go quiet, so that key's answer lands last. A list that ends empty, or
 * with no row `option` keeps, as on a page still starting up that dropped the typing, is typed
 * once more, once a call, after the page's own requests go quiet (2 s at most), when
 * more than a third of the budget is left; never with `create` or `type`. A list that renders or loads
 * as it scrolls is read to its end before matching, so a tie further down is never missed; a scroll
 * that shows no new option counts as its end only once no loading sign shows and the requests the
 * scroll caused have ended and held quiet for `settleMs`. A list with a search box is read up to 50
 * options instead: when it may hold more, the search box narrows it and the narrowed list is read to
 * its end, so options that tie show there, unless `tie: "first"` takes one of those 50 that matches
 * as written or ignoring case and spacing. A narrowed list that lacks the value, or matches it only
 * at a looser rank, leaves a match among the options first read, shown again once the search box is
 * emptied, so a tie the search box does not show can then be missed. A list without
 * a search box that is not read to its end within two thirds of the budget fails as
 * `options_loading`, never as `option_missing`.
 * Requests count only when the action caused them: a repeat of an earlier identical request, such
 * as a heartbeat or poller, never holds a wait open.
 * A native select's or datalist's list that lacks the value or holds it greyed out, or shows a
 * loading sign (the control disabled or `aria-busy`, a "Loading" or "Searching" option), as after
 * a field its options depend on was set, is read again until it holds the value with no sign, or
 * shows no sign once it and the page's own requests have held still for 2 s, within two thirds of
 * the budget; one still showing a sign then fails as `options_loading`. `pickerOptions` waits the
 * same way while a native list holds no option.
 *
 * The pick is clicked (a row's one link or button when it has one); `options.commit` set to
 * `"keyboard"` moves to it with ArrowDown and presses Enter. After it, focus left in the
 * control is blurred (`options.blur`: `"auto"`, `"tab"`, `"blur"` or `"none"`). Then the field must
 * show the choice (its own value or text, the wrapper around it that holds no other field, or a
 * hidden input's value; `options.committed`, a locator or a function of `{ label, value }`,
 * replaces that read) and keep showing it for `holdMs` after the page's requests end. Once the
 * choice has shown for `holdMs`, a request still open 2 s after it started whose method, path and,
 * for one that isn't a GET, GraphQL operation name also started apart from the picks, as a page's
 * own long-poll or beacon recurs, holds it no longer; a save the pick sent still does, for up to
 * 8 s. A save to an endpoint that tells actions apart only by a body with no operation name
 * (JSON-RPC, an anonymous operation), on a page that also sends that endpoint other requests, may
 * not hold it past 2 s. A click or Enter counts only once the
 * page shows it did something (the popup closed, the field's text
 * changed or the option became selected), since a field holding the typed text already shows a
 * label equal to it. A pick that did not hold, such as an editor a grid refresh resets, is picked
 * again up to `options.refills` times (2), leaving the field with Tab; a click that did nothing is
 * tried with the keyboard when `commit` is `"auto"`. The keyboard presses Enter only on an option
 * its own keys made active (named by `aria-activedescendant` or focused, or, outside a form, newly
 * marked selected or active), so it never submits a form with nothing chosen.
 *
 * Hooks for a site's quirks: `query` (text to type, when the site searches by something other
 * than the value), `more` (a typeahead's control that lists more results, clicked when it shows, or
 * a function that opens them: the list shown for the typed text is ranked first, and more is
 * opened only when that list has no clean match, after which both lists count, the shown one
 * first), `open()` (open the picker instead of clicking the control), `type(field,
 * query, step)` (type instead of the helper), `answered(popup, query)` (true once the popup shows
 * the answer to this query, such as a site's query marker), `listbox` (the popup's locator),
 * `option` (a CSS selector for its options), `search` (the search box's locator), `confirm` (the
 * dialog's confirm button), `chips` (a CSS selector for the chips of `pickValues`) and
 * `siteDomain` (the site's registrable domain, whose requests the waits follow). Budgets:
 * `timeout` (whole call, 10 s), `settleMs` (500), `holdMs` (500).
 *
 * A caller's value the picker lacks is not an error of the page: they return
 * `{ picked: false, reason, wanted, available, matches }`, where `reason` is `option_missing`,
 * `option_ambiguous` (`matches` lists the options that tie), `option_disabled` or
 * `option_unclear` (in a write, `matches` lists the options that match only loosely), and
 * `available` every enabled option it listed, up to 100, options with one label told apart as
 * `matches` tells them (one listed with its value in brackets, passed back as listed, is the
 * option its text names that holds that value) and an option listed twice once, for
 * `option_missing` and `option_unclear` those closest to the value first (`rankByWords`), and for
 * `option_unclear` each option by its whole text, its lines joined with commas, as `matches` lists
 * them. A typeahead value with no clean match whose text before its first comma, or its value in
 * brackets, is shorter, as such a text passed back is, is typed once, then as that text alone
 * while more than a third of the budget is
 * left, unless `query` is set, and that list ranked against the whole value, so the option is found
 * by its first line, where its text as listed matches as written; that second typing failing
 * leaves the first one's answer. Decode with `PickOutcome` and throw
 * `pickRefusal(outcome, field)` (`InvalidInput` with `field` and `available`, which for options
 * that tie is `matches`), or ask the caller to choose among `matches`. In a read that takes the
 * first of options that tie instead, pass `tie: "first"`, so the picker takes
 * the first of them in the site's order and returns the one it used, which the tool returns in
 * its output. Success is
 * `{ picked: true, kind, label, value, rank, refills }`, plus `tied`, the options that tied, when
 * `tie: "first"` took one, and `loose: true` when a read took a match looser than `cleanRanks`.
 * Everything else throws an Error named `PickerFailure` whose message is a fixed reason, never a
 * value: `wanted_missing`, `popup_missing` (the control opened nothing), `options_loading` (still
 * loading, or more list to read, at the timeout), `not_committed` (the field never kept the
 * choice) or `timeout` (the budget ran out mid-action, or the control never showed). An
 * `options_loading` failure's `loading`, and its stack's first line, which a host logs, say what
 * still showed the list loading, as kinds and counts, never page text: new loading signs, each
 * with its kind, tag and place (on the field, in the list, outside it, or on the page), loading
 * rows, a busy list, requests the picker started still in flight with their types and age,
 * `answered` not yet true, and the options read when the list was not read to its end.
 */
export const pickerCode = String.raw`
const pickerFailure = (reason) => Object.assign(new Error(reason), { name: "PickerFailure" });
// Playwright's own check of a locator, such as count(), past the look a call's optional screens take
// before a tool's own (optionalScreens in waitCode).
const pickerCheck = (locator, name) => (locator[name][Symbol.for("pomerado.optionalScreens.ownCheck")] ?? locator[name]).call(locator);
const pickerFold = ${String(foldChoiceText)};
const pickerRankChoices = ${String(rankChoices)};
const pickerSpellings = ${String(spellingsOf)};
const pickerUnits = ${String(unitAmount)};
const pickerRankByWords = ${String(rankByWords)};
const pickerClosestFirst = ${String(closestFirst)};
// A typeahead lists its results by how well they match, so a place it lists first is the one it means.
// searched says the list is the site's answer to typed text. A value no option cleanly names that
// is an option as a refusal lists it, its text and then its value in brackets (pickerMatches),
// names the options that text cleanly names that hold that value.
const pickerRank = (s, list, wanted, listedFirst = s.kind === "typeahead", searched = false) => {
  const rank = (spellings) =>
    pickerRankChoices(list, spellings, pickerFold, { leading: true, stem: s.options.stem === true, extraWords: s.options.extraWords === true, listedFirst, searched, spellings: pickerSpellings, units: pickerUnits });
  const ranking = rank(wanted);
  const [, text, value] = (!pickerCleanly(ranking) && /^(.+) \[(.+)\]$/u.exec(wanted[0])) || [];
  if (!text) return ranking;
  const named = rank([text]);
  const indexes = (pickerCleanly(named) ? (named.indexes ?? [named.index]) : []).filter((index) => list[index].value === value);
  if (indexes.length === 0) return ranking;
  if (indexes.length > 1) return { status: "ambiguous", indexes, rank: named.rank };
  return { status: list[indexes[0]].disabled ? "disabled" : "picked", index: indexes[0], rank: named.rank };
};
// The run's effect, which the runtime declares around each call: a read takes its best match at
// any rank; a write, or code run without the runtime, only a clean one.
const pickerReads = () => typeof __pomeradoEffect === "string" && __pomeradoEffect === "read";
const pickerPage = ${pickerPageCode};
const pickerLimits = Object.freeze(${JSON.stringify({
  timeout: 10_000,
  action: timeoutDefaults.action,
  settle: timeoutDefaults.settle,
  inflight: timeoutDefaults.answer,
  quiet: 2_000,
  longOpen: 2_000,
  beforeSearch: 50,
  gone: 300,
})});
// A Playwright action that ran out of the call's budget fails as the fixed reason "timeout".
const pickerTimedOut = (error, s) =>
  error?.name === "TimeoutError" || (error?.name !== "PickerFailure" && s && Date.now() >= s.until) ? pickerFailure("timeout") : error;
const pickerSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pickerPauses = ${String(typingPauses)};
const pickerTypeKeys = ${String(typeKeys)};
const pickerWanted = (wanted) => {
  const spellings = (Array.isArray(wanted) ? wanted : [wanted]).map((item) => String(item ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
  if (spellings.length === 0) throw pickerFailure("wanted_missing");
  return [...new Set(spellings)];
};
// The site's own requests a picker's action caused: xhr, fetch and documents to the page's site
// (any host when the page has none) that started from the action to causedMs after the picker's
// latest mark, such as the end of its typing, counted until
// they end or for the inflight budget. A poll, one request (same method, URL and body) started
// four times at a steady interval outside every window the picker's own actions opened, such as
// a heartbeat, is the page's own and never counts. A request starting right after one of the
// picker's actions, such as a save sent again on each refill or a query typed again, never
// counts toward a poll. The site is siteDomain when given (the host computes it), else a
// conservative guess from the page's host.
const pickerNetwork = (page, causedMs, siteDomain) => {
  const entries = [];
  const starts = new Map();
  const polls = new Set();
  const marks = [];
  const picks = [];
  const routes = new Map();
  const siteOf = (host) => {
    const labels = host.split(".");
    if (labels.length <= 2 || /^\d+$/.test(labels.at(-1))) return host;
    const shared = labels.at(-1).length === 2 && /^(?:ac|co|com|edu|gov|ne|net|or|org)$/.test(labels.at(-2));
    return labels.slice(shared ? -3 : -2).join(".");
  };
  const firstParty = (url) => {
    try {
      const pageUrl = new URL(page.url());
      if (!/^https?:$/.test(pageUrl.protocol) || pageUrl.hostname === "") return true;
      const site = siteDomain ?? siteOf(pageUrl.hostname);
      const host = new URL(url).hostname;
      return host === site || host.endsWith("." + site);
    } catch {
      return true;
    }
  };
  const byRequest = new Map();
  const own = (request) => ["xhr", "fetch", "document"].includes(request.resourceType()) && firstParty(request.url());
  const keyOf = (request) => request.method() + " " + request.url() + " " + String(request.postData() ?? "").slice(0, 2048);
  // When a request of the page's own, polls aside, last started or ended, counting the end of one
  // that started before this listener, which entries never hold.
  let lastSeen = 0;
  const onRequest = (request) => {
    if (!own(request)) return;
    const key = keyOf(request);
    const at = Date.now();
    const ours = marks.some((mark) => at >= mark && at <= mark + causedMs);
    const times = ours ? (starts.get(key) ?? []) : [...(starts.get(key) ?? []), at].slice(-4);
    starts.set(key, times);
    if (!ours && times.length === 4) {
      const gaps = [times[1] - times[0], times[2] - times[1], times[3] - times[2]];
      if (Math.min(...gaps) >= 50 && Math.max(...gaps) - Math.min(...gaps) <= Math.max(...gaps) / 2) polls.add(key);
    }
    // A request that isn't a GET may name its GraphQL operation, in its body or its address, which
    // tells a save apart from a search or a poll sent to the same address.
    const op = request.method() === "GET" ? "" : (/"operationName"\s*:\s*"([^"]*)"/.exec(String(request.postData() ?? "").slice(0, 2048))?.[1] ?? new URL(request.url()).searchParams.get("operationName") ?? "");
    const route = request.method() + " " + request.url().split(/[?#]/)[0] + " " + op;
    const entry = { at, endAt: null, key, route, type: request.resourceType() };
    entries.push(entry);
    if (!routes.has(route)) routes.set(route, []);
    routes.get(route).push(entry);
    byRequest.set(request, entry);
    if (!polls.has(key)) lastSeen = at;
  };
  const onDone = (request) => {
    const entry = byRequest.get(request);
    if (entry) entry.endAt = Date.now();
    byRequest.delete(request);
    if (entry ? !polls.has(entry.key) : own(request) && !polls.has(keyOf(request))) lastSeen = Date.now();
  };
  page.on("request", onRequest);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);
  const caused = (since) => entries.filter((entry) => !polls.has(entry.key) && entry.at >= since && entry.at <= Math.max(since, marks.at(-1) ?? since) + causedMs);
  const pending = (since) => caused(since).filter((entry) => entry.endAt === null && Date.now() - entry.at < pickerLimits.inflight);
  // Whether a request's method, path and GraphQL operation name also started apart from the picks,
  // outside every pick's own window, as a page's own long-poll or beacon recurs. A save a pick
  // sent, again on each refill, never does, unless its endpoint tells actions apart only by a body
  // with no operation name (JSON-RPC, an anonymous operation) and the page also sends it others.
  const recurs = (entry) =>
    routes.get(entry.route).some((other) => other !== entry && !picks.some((pick) => other.at >= pick && other.at <= pick + causedMs));
  return {
    mark: (at) => marks.push(at),
    pick: (at) => picks.push(at),
    inflight: (since) => pending(since).length,
    // The requests in flight that may still answer a pick: one open longOpen or more that recurs
    // is set aside.
    answering: (since) => pending(since).filter((entry) => Date.now() - entry.at < pickerLimits.longOpen || !recurs(entry)).length,
    pending,
    // When the action's last caused request started or ended, or 0.
    lastAt: (since) => Math.max(0, ...caused(since).map((entry) => entry.endAt ?? entry.at)),
    // Whether the page's own requests, whatever started them, polls aside, went quiet for quietMs
    // since a time: none seen starting still in flight (for less than the inflight budget), and
    // none seen starting or ending in that time. A request in flight before this listener shows
    // only by its end, so the quiet counts from that time, never from before.
    quiet: (since, quietMs) => {
      const now = Date.now();
      if (now - Math.max(since, lastSeen) < quietMs) return false;
      return !entries.some((entry) => !polls.has(entry.key) && entry.endAt === null && now - entry.at < pickerLimits.inflight);
    },
    stop: () => {
      page.off("request", onRequest);
      page.off("requestfinished", onDone);
      page.off("requestfailed", onDone);
    },
  };
};
const pickerSession = async (control, options) => {
  const timeout = options.timeout ?? pickerLimits.timeout;
  const until = Date.now() + timeout;
  const left = () => Math.max(1, until - Date.now());
  const handle = await control.elementHandle({ timeout: left() });
  const frame = (handle && (await handle.ownerFrame())) ?? control.page().mainFrame();
  await handle?.dispose();
  const settleMs = options.settleMs ?? pickerLimits.settle;
  return {
    control,
    options,
    until,
    started: Date.now(),
    left,
    act: () => ({ timeout: Math.min(left(), pickerLimits.action) }),
    frame,
    token: "pk" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    net: pickerNetwork(control.page(), Math.max(settleMs * 2, 1000), options.siteDomain),
    settleMs,
    idleMs: Math.max(settleMs * 2, 600),
    holdMs: options.holdMs ?? settleMs,
    refills: options.refills ?? 2,
  };
};
// The page function is installed once per document, through Playwright rather than the page's
// own eval (so a strict content security policy allows it), and removed by the cleanup phase.
const pickerInstall = "globalThis[Symbol.for(\"pomerado.picker.page\")] = " + String(pickerPage);
const pickerRun = (element, args) => {
  if (!element.isConnected) return { installed: true, detached: true };
  const run = element.ownerDocument.defaultView[Symbol.for("pomerado.picker.page")];
  if (typeof run !== "function") return { installed: false };
  const value = run(element, args);
  if (args.phase === "cleanup") delete element.ownerDocument.defaultView[Symbol.for("pomerado.picker.page")];
  return { installed: true, value };
};
// The given listbox is waited for in the reads that find or act on its options once the picker
// opened it or typed into it, while the page may still be adding them. The other reads
// (waitListbox false), before the open and around the pick or close, and cleanup look for it
// once, its one match or none: the page may add it only once open and remove it once closed.
const pickerListbox = async (s, waitListbox) => {
  if (waitListbox) return s.options.listbox.elementHandle({ timeout: s.act().timeout }).catch(() => null);
  const found = await s.options.listbox.elementHandles().catch(() => []);
  if (found.length === 1) return found[0];
  await Promise.all(found.map((handle) => handle.dispose()));
  return null;
};
const pickerEval = async (s, phase, extra = {}, waitListbox = true) => {
  const popup = s.options.listbox ? await pickerListbox(s, waitListbox && phase !== "cleanup") : null;
  const args = {
    token: s.token,
    phase,
    popup,
    option: s.options.option ?? null,
    category: s.options.category ?? null,
    valueAttributes: s.options.valueAttributes ?? [],
    ...extra,
  };
  // The control's element is kept between reads and found again once the page replaced it. After
  // a pick (s.url, the frame's address before it), a control that went with a page that navigated,
  // or is not back within one short read, means the page moved on with the pick, as a suggestion
  // that opens its own page does: the pick is done (s.moved), and every later read ends at once.
  const wait = phase === "cleanup" ? 500 : s.act().timeout;
  const run = async () => {
    if (s.moved) throw pickerFailure("timeout");
    s.handle ??= await s.control.elementHandle({ timeout: wait });
    const answer = await s.handle.evaluate(pickerRun, args).catch((error) => {
      if (/not attached|detached|context was destroyed|Target closed/i.test(String(error?.message))) return { installed: true, detached: true };
      throw error;
    });
    if (!answer.detached) return answer;
    await s.handle.dispose().catch(() => undefined);
    s.handle = null;
    const picked = s.url !== undefined;
    s.moved = picked && (s.frame.isDetached() || s.frame.url() !== s.url);
    if (!s.moved) s.handle = await s.control.elementHandle({ timeout: picked ? Math.min(wait, pickerLimits.gone) : wait }).catch((error) => {
      if (!picked) throw error;
      s.moved = true;
      return null;
    });
    if (s.moved) throw pickerFailure("timeout");
    return s.handle.evaluate(pickerRun, args);
  };
  try {
    let answer = await run();
    if (!answer.installed && phase !== "cleanup") {
      await s.frame.evaluate(pickerInstall);
      answer = await run();
    }
    return answer.installed ? answer.value : phase === "cleanup" ? null : s.control.evaluate(pickerPage, args, { timeout: s.act().timeout });
  } finally {
    await popup?.dispose();
  }
};
// Notes the start of one of the picker's own actions, for the network's poll check.
const pickerMark = (s) => {
  const at = Date.now();
  s.net.mark(at);
  s.markedAt = at;
  return at;
};
// The options_loading failure, its message the fixed reason. Its loading, and its stack's first
// line, which a host logs, say what still showed the list loading at the last look, as kinds and
// counts, never page text: new loading signs (see why), loading rows, a busy list, requests the
// action at since started still in flight, answered() not yet true, and how many options were
// read when the list was not read to its end (listRead).
const pickerLoadingText = (loading) => {
  const plural = (count, word) => count + " " + word + (count === 1 ? "" : "s");
  const signs = { busy: "busy region", progressbar: "progress bar", loading: "loading class", spinner: "spinner class", searching: "searching class", skeleton: "skeleton class", disabled: "disabled control" };
  const places = { field: "on the field", page: "on the page", list: "in the list", outside_list: "outside the list" };
  const parts = [];
  if (loading.signs > 0)
    parts.push(
      plural(loading.signs, "new loading sign") + ": " +
        loading.kinds.map((kind) => signs[kind.sign] + " (" + kind.tag + ") " + places[kind.where]).join(", ") +
        (loading.signs > loading.kinds.length ? " and " + (loading.signs - loading.kinds.length) + " more" : ""),
    );
  if (loading.rows > 0) parts.push(plural(loading.rows, "loading row") + " in the list");
  if (loading.listBusy) parts.push("the list marked busy");
  if (loading.requests > 0)
    parts.push(
      plural(loading.requests, "request") + " it started in flight (" + loading.requestTypes.join(", ") + ", " +
        (loading.requests === 1 ? "" : "the oldest ") + (loading.oldestRequestMs / 1000).toFixed(1) + " s)",
    );
  if (loading.answered === false) parts.push("answered() not true");
  if (loading.listRead !== undefined) parts.push("the list not read to its end (" + plural(loading.listRead, "option") + " read)");
  return parts.length === 0 ? "nothing still showed loading" : parts.join("; ");
};
const pickerLoadingFailure = (s, scan, since, answered, listRead) => {
  const requests = since === undefined ? [] : s.net.pending(since);
  const loading = {
    signs: scan?.why?.signs ?? 0,
    kinds: scan?.why?.kinds ?? [],
    rows: scan?.why?.rows ?? 0,
    listBusy: scan?.why?.listBusy ?? false,
    requests: requests.length,
    requestTypes: [...new Set(requests.map((entry) => entry.type))],
    oldestRequestMs: requests.length === 0 ? 0 : Date.now() - Math.min(...requests.map((entry) => entry.at)),
    answered: s.options.answered && typeof answered === "boolean" ? answered : null,
    ...(listRead === undefined ? {} : { listRead }),
  };
  const failure = Object.assign(pickerFailure("options_loading"), { loading });
  const stack = String(failure.stack ?? "");
  failure.stack = "PickerFailure: options_loading (" + pickerLoadingText(loading) + ")" + (stack.includes("\n") ? stack.slice(stack.indexOf("\n")) : "");
  return failure;
};
const pickerTag = (s, name, value) => s.frame.locator("[" + name + "=" + JSON.stringify(value) + "]");
const pickerChoices = (options) => options.map((option) => ({ names: option.names, value: option.value, disabled: option.disabled, key: option.key, lines: option.lines }));
// Waits for the picker's options to answer an action: no loading sign, no request the action
// started in flight, the author's answered() true, and the list unchanged for settleMs (or for
// idleMs when nothing reacted at all), counted from the action's end, so typing a long query
// uses none of it. Returns the last scan and whether anything reacted. answered() looks after
// each scan, so an answer that lands between the two makes it true for options read before the
// answer: a scan counts only when answered() was already true at the look before it.
const pickerSettle = async (s, since, before, query) => {
  let last = null;
  let changedAt = Date.now();
  let reacted = false;
  let looks = 0;
  let answeredBefore = !s.options.answered;
  while (true) {
    const scan = await pickerEval(s, "scan", { near: s.kind === "dropdown" });
    looks++;
    const now = Date.now();
    if (scan.signature !== last) {
      if (last !== null || scan.signature !== before) changedAt = now;
      last = scan.signature;
    }
    if (scan.signature !== before || s.net.lastAt(since) > 0) reacted = true;
    const busy = scan.loading || s.net.inflight(since) > 0;
    const quiet = now - Math.max(changedAt, s.net.lastAt(since));
    const answered = s.options.answered ? scan.popup && Boolean(await s.options.answered(pickerTag(s, "data-pomerado-pick-popup", s.token), query)) : true;
    const scannedAnswered = answered && answeredBefore;
    answeredBefore = answered;
    // No reaction needs a few looks across the idle window, so one slow read cannot end it.
    if (!busy && scannedAnswered && quiet >= (reacted ? s.settleMs : s.idleMs) && (reacted || looks >= 3)) return { scan, reacted };
    if (now >= s.until) {
      if (busy || !answered) throw pickerLoadingFailure(s, scan, since, answered);
      return { scan, reacted };
    }
    await pickerSleep(40);
  }
};
// Every option the list holds, up to cap: a list that renders or loads as it scrolls is scrolled a
// page at a time to its end, remembering where each option showed, so a tie further down is never
// missed. complete says the whole list was read; scrolling stops at cap, or with a third of the
// budget left, for the pick itself. searched says the list is the site's answer to typed text.
const pickerCollect = async (s, scan, wanted, cap = Infinity, searched = false) => {
  const seen = new Map();
  const add = (found) => {
    for (const option of found.options) if (!seen.has(option.key)) seen.set(option.key, option);
  };
  add(scan);
  const reserve = s.until - (s.until - s.started) / 3;
  let latest = scan;
  let stuck = 0;
  let complete = !scan.scroll || scan.scroll.end;
  while (!complete && Date.now() < reserve && seen.size < cap) {
    const size = seen.size;
    const at = latest.scroll.top;
    const scrolledAt = pickerMark(s);
    latest = await pickerEval(s, "scan", { scroll: "next" });
    // Options the scroll asked for can take a moment, or a request, to arrive.
    for (let look = 0; look < 25 && Date.now() < reserve; look++) {
      await pickerSleep(30);
      latest = await pickerEval(s, "scan");
      if (latest.loading || s.net.inflight(scrolledAt) > 0) continue;
      if (latest.options.some((option) => !seen.has(option.key)) || look >= 3) break;
    }
    // With none new, the site may still be asked for more a moment late: as pickerSettle waits,
    // the scroll counts as the end only once no loading sign shows, no request it caused is in
    // flight, and none has started or ended for settleMs.
    const settled = () => !latest.loading && s.net.inflight(scrolledAt) === 0 && Date.now() - Math.max(scrolledAt, s.net.lastAt(scrolledAt)) >= s.settleMs;
    while (!latest.options.some((option) => !seen.has(option.key)) && !settled() && Date.now() < reserve) {
      await pickerSleep(40);
      latest = await pickerEval(s, "scan");
    }
    add(latest);
    if (latest.scroll === null) complete = true;
    else if (seen.size > size) stuck = 0;
    else if (latest.scroll.end || latest.scroll.top === at || ++stuck >= 3) complete = settled();
  }
  const list = [...seen.values()].filter((option) => !option.creation);
  const ranking = wanted ? pickerRank(s, pickerChoices(list), wanted, undefined, searched) : { status: "missing" };
  return { list, ranking, scan: latest, complete };
};
// The enabled options as shown, never a native select's empty-valued prompt such as "Choose...",
// copies (one label, names and value) once and options that share a name told apart as
// pickerMatches tells them. For a value it lacks (wanted given), those closest to it first, so
// they survive the cap.
const pickerClosest = (labels, wanted) => pickerClosestFirst([...new Set(labels)], wanted?.[0] ?? "", pickerRankByWords).slice(0, 100);
const pickerAvailable = (list, wanted, name = (option) => option.label) => {
  const shown = list.filter((option) => !option.disabled && !(option.native && option.value === "") && name(option));
  const kept = [...new Map(shown.map((option) => [JSON.stringify([option.label, option.names, option.value]), option])).values()];
  return pickerClosest(pickerMatches(kept, name), wanted);
};
// An option's whole text, every line of it.
const pickerText = (option) => option.text || option.label;
// An option as a refusal lists it: its whole text with its lines joined by commas, so a caller who
// passes it back matches it and its first line is its first comma part.
const pickerCandidate = (option) =>
  option.lines?.length > 1 ? option.lines.map((line) => line.replace(/[\s,;]+$/u, "")).join(", ") : pickerText(option);
// Ranks that match the value itself, written another way at most. A write picks no looser match.
const pickerClean = ${JSON.stringify(cleanRanks)};
// Every rank, the closest first.
const pickerRankOrder = ${JSON.stringify(pickerRanks)};
const pickerCleanly = (ranking) => ranking.status !== "missing" && pickerClean.includes(ranking.rank);
// Options that tie, each as the caller can tell it apart: its label (or name), else its whole text
// (its lines joined with commas) or other name, else that and its value.
const pickerMatches = (options, name = (option) => option.label) => {
  const labels = options.map(name);
  const texts = options.map((option, index) => (labels.indexOf(labels[index]) === labels.lastIndexOf(labels[index]) ? labels[index] : option.lines?.length > 1 ? pickerCandidate(option) : option.names?.[1] ?? labels[index]));
  return texts.map((text, index) => (texts.indexOf(text) === texts.lastIndexOf(text) || !options[index].value ? text : text + " [" + options[index].value + "]"));
};
// With tie "first", options that tie give the first enabled one in the list's order, kept by its
// position (its key or index), never found again by a label another option may share; every
// tied option greyed out is a value the site does not offer now. Options that tie as copies, with
// one label, text and value, such as a country listed twice, are one option, taken the same way
// without tie "first". Options with no value are never copies: what holds them, such as a group,
// can tell them apart. A best match at a looser rank than pickerClean's is picked only in a read,
// marked loose; in a write it is refused as option_unclear, alone or tied, with those options as
// matches and every enabled option, closest first, as available, each by its whole text. Options
// that tie are refused as option_ambiguous with the enabled ones as matches, each told apart from
// every option it ties with, and as option_disabled when none is enabled.
const pickerOutcome = (found, wanted, tie = false, reads = false) => {
  const { ranking, list } = found;
  const loose = ranking.status !== "missing" && !pickerClean.includes(ranking.rank) ? { loose: true } : {};
  if (loose.loose && !reads) {
    const loose = ranking.status === "ambiguous" ? ranking.indexes.map((index) => list[index]) : [list[ranking.index]];
    return {
      status: "refused",
      refusal: { picked: false, reason: "option_unclear", wanted: wanted[0], available: pickerAvailable(list, wanted, pickerCandidate), matches: [...new Set(loose.filter((option) => !option.disabled).map(pickerCandidate))] },
    };
  }
  if (ranking.status === "picked") return { status: "picked", option: list[ranking.index], rank: ranking.rank, ...loose };
  const tied = ranking.status === "ambiguous" ? ranking.indexes.map((index) => list[index]) : [];
  const copies = new Set(tied.map((option) => JSON.stringify([option.label, option.names, option.value]))).size === 1 && tied[0].value !== "";
  const first = tie || copies ? tied.find((option) => !option.disabled) : undefined;
  if (first) return { status: "picked", option: first, rank: ranking.rank, ...(tie ? { tied: pickerMatches(tied) } : {}), ...loose };
  const labels = pickerMatches(tied);
  const enabled = labels.filter((_, index) => !tied[index].disabled);
  const reason = ranking.status === "ambiguous" ? (enabled.length === 0 ? "option_disabled" : "option_ambiguous") : ranking.status === "disabled" ? "option_disabled" : "option_missing";
  return {
    status: "refused",
    refusal: {
      picked: false,
      reason,
      wanted: wanted[0],
      available: pickerAvailable(list, reason === "option_missing" ? wanted : undefined),
      matches: ranking.status === "ambiguous" ? (enabled.length === 0 ? labels : enabled) : ranking.status === "disabled" ? [list[ranking.index].label] : [],
    },
  };
};
// The success a pick returns, naming the options that tied when tie "first" took one of them.
const pickerPicked = (kind, found, refills) => ({
  picked: true,
  kind,
  label: found.option.label,
  value: found.option.value,
  rank: found.rank,
  refills,
  ...(found.tied ? { tied: found.tied } : {}),
  ...(found.loose ? { loose: true } : {}),
});
const pickerFieldValue = (field, s) =>
  field.evaluate((node) => (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement ? node.value : node.textContent ?? ""), undefined, s.act());
// Clears the field when it holds text and types a query key by key, as a person does, never
// filled at once, so a page that listens only to keys still answers; a line break or tab in it is
// typed as a space, so it never presses Enter or Tab. The keys come at a person's varied pace
// (typingPauses), sped up so the pauses take at most a third of the call's time left. It marks the
// typing's end, so a request a page sends after its own pause, such as a debounce, still counts.
// On the second try, a popup's search box is then run with the popup's Search button, or with
// Enter when the box is in no form (Enter in a form can submit it).
const pickerType = async (s, field, query, step, scan) => {
  if (s.options.type) return s.options.type(field, query, step);
  if ((await pickerFieldValue(field, s).catch(() => null)) !== "") await field.fill("", s.act());
  const text = query.replace(/\s+/g, " ");
  // The keys' own pauses add to the time one action may take, so a long value typed at a person's
  // pace never times out for its length.
  const pauses = pickerPauses(text, s.left() / 3);
  await pickerTypeKeys(field, text, pauses, { timeout: Math.min(s.left(), pickerLimits.action + pauses.reduce((sum, pause) => sum + pause, 0)) });
  s.net.mark(Date.now());
  if (step === 1 && field !== s.control && scan?.go) return pickerTag(s, "data-pomerado-pick-go", s.token).click(s.act());
  if (step === 1 && field !== s.control && scan && !scan.inForm) return field.press("Enter", s.act());
};
// Waits, up to maxMs, for the page's own requests to go quiet for settleMs from now (see quiet).
const pickerPageQuiet = async (s, maxMs) => {
  const since = Date.now();
  const until = Math.min(s.until, since + maxMs);
  while (Date.now() < until && !s.net.quiet(since, s.settleMs)) await pickerSleep(40);
};
// Types each query in turn into the field and reads what the list answers. A field that shows
// no reaction is typed again; a list that reacted but lacks the value may hold the answer to an
// older query that landed last, so the value is typed once more, its last key only once the
// page's own requests go quiet. A list left empty, or with
// no row the author's option selector keeps, after the last query may come from a page still
// starting up, which dropped the typing: once a call, with more than a third of its time left,
// the field is typed once more key by key once the page's own requests go quiet (up to the quiet
// limit), never with the Enter or Search button of step 1. Never for a free-entry field or the
// author's own typing. Typing again that fails, such as out of time, refuses as the empty list did.
// Typed once, a query is never typed again, as when another typing follows it.
const pickerQuery = async (s, field, wanted, seenAvailable = [], typing = undefined, once = false) => {
  const queries = typing ?? (s.options.query ? [String(s.options.query)] : wanted);
  let lastFound = null;
  const available = [...seenAvailable];
  for (const [index, query] of queries.entries()) {
    let retyped = false;
    let again = false;
    for (let step = 0; step < 3; step++) {
      let scan, reacted, found;
      try {
        const snapshot = await pickerEval(s, "snapshot", { near: s.kind === "dropdown" }, false);
        const before = snapshot.signature;
        let since = pickerMark(s);
        if (retyped && !again && step === 0 && query.length > 1) {
          // Typed key by key, an older, slower answer can land last again: all but the last key,
          // then, once the page's own requests go quiet, the last key alone, so its answer lands last.
          await pickerType(s, field, query.slice(0, -1), step, snapshot);
          await pickerPageQuiet(s, Math.min(pickerLimits.quiet, s.left() / 2));
          since = pickerMark(s);
          await field.pressSequentially(query.slice(-1).replace(/\s/, " "), s.act());
        } else await pickerType(s, field, query, step, snapshot);
        ({ scan, reacted } = await pickerSettle(s, since, before, query));
        found = await pickerCollect(s, scan, wanted, Infinity, true);
        if (!found.complete) throw pickerLoadingFailure(s, found.scan, s.markedAt, undefined, found.list.length);
      } catch (error) {
        if (again) break;
        throw error;
      }
      lastFound = found;
      // The site's first result alone may be a stale list's, so it is typed again first.
      if (found.ranking.status !== "missing" && found.ranking.rank !== "searched") return { found, field };
      available.push(...pickerAvailable(found.list, wanted));
      if (once) break;
      // A tag input that may create values and shows nothing for the text is a free-entry field.
      if (!reacted && s.options.create) break;
      if (!reacted && step < 1) continue;
      if (!retyped && scan.options.length > 0 && !s.options.type) {
        retyped = true;
        step = -1;
        continue;
      }
      const empty = scan.options.length === 0 && found.list.length === 0;
      const spare = s.left() - (s.until - s.started) / 3;
      if (!retyped && empty && !s.options.type && !s.options.create && index === queries.length - 1 && !s.typedAgain && spare > 0) {
        retyped = true;
        again = true;
        s.typedAgain = true;
        await pickerPageQuiet(s, Math.min(pickerLimits.quiet, spare));
        step = 1;
        continue;
      }
      break;
    }
  }
  const found = lastFound ?? { ranking: { status: "missing" }, list: [] };
  return { found, field, available: pickerClosest(available, wanted) };
};
const pickerOpen = async (s) => {
  await pickerEval(s, "snapshot", {}, false);
  const first = await pickerEval(s, "scan", { near: false }, false);
  if (first.popup && first.options.length > 0 && (first.expanded || ["given", "kept", "owned"].includes(first.via))) return first;
  const before = first.signature;
  const since = pickerMark(s);
  if (s.options.open) await s.options.open();
  else await s.control.click(s.act());
  const { scan } = await pickerSettle(s, since, before, "");
  if (!scan.popup && !scan.search) throw pickerFailure("popup_missing");
  return scan;
};
// With options.more, a list shown for the typed text that has no clean match is followed by the
// site's further results, which more opens (a locator it clicks when visible, or a function), and
// the two lists are ranked as one, the shown list first.
const pickerMore = async (s, typed, wanted, query) => {
  const more = s.options.more;
  if (!more || pickerCleanly(typed.found.ranking)) return typed;
  if (typeof more !== "function" && !(await pickerCheck(more, "isVisible").catch(() => false))) return typed;
  const before = (await pickerEval(s, "snapshot", { near: false })).signature;
  const since = pickerMark(s);
  if (typeof more === "function") await more();
  else await more.click(s.act());
  const { scan } = await pickerSettle(s, since, before, query);
  const further = await pickerCollect(s, scan, wanted);
  if (!further.complete) throw pickerLoadingFailure(s, further.scan, s.markedAt, undefined, further.list.length);
  const list = [...typed.found.list, ...further.list];
  return { ...typed, found: { list, ranking: pickerRank(s, pickerChoices(list), wanted, undefined, true), scan: further.scan, complete: true } };
};
// Types the value, then, with no clean match for it and more than a third of the budget left, its
// first comma part alone, without a value in brackets a refusal listed it with, as an option's
// first line that a refusal's candidate begins with, ranking
// that list against the whole value; with no clean match then either, both lists are the
// candidates. Each is typed once, the second typing standing for typing the value again, and the
// second never fails the call: when it does, the first typing's answer stands. After the first list
// withdrew a clean match, as an option listed before it names the place, only both lists ranked
// together, the first list first, decide, since the site may list its results for the shorter text
// in another order.
const pickerTypeahead = async (s, wanted) => {
  const value = String(wanted[0] ?? "").trim();
  const head = value.replace(/ \[.+\]$/u, "").split(/(?<!\p{N}),|,(?!\p{N})/u)[0].trim();
  const retry = !s.options.query && head !== "" && head !== value;
  const typed = await pickerMore(s, await pickerQuery(s, s.control, wanted, [], undefined, retry), wanted, String(s.options.query ?? value));
  if (!retry || pickerCleanly(typed.found.ranking) || s.left() <= (s.until - s.started) / 3) return typed;
  const withdrew = pickerCleanly(pickerRank(s, pickerChoices(typed.found.list), wanted, false));
  let again;
  try {
    again = await pickerMore(s, await pickerQuery(s, s.control, wanted, [], [head], true), wanted, head);
  } catch (error) {
    if (pickerTimedOut(error, s)?.name === "PickerFailure") return typed;
    throw error;
  }
  if (!withdrew && pickerCleanly(again.found.ranking)) return again;
  const list = [...typed.found.list, ...again.found.list];
  return { ...again, found: { ...again.found, list, ranking: pickerRank(s, pickerChoices(list), wanted, undefined, true) }, available: [...(typed.available ?? []), ...(again.available ?? [])] };
};
// Opens or types, then ranks: { status: "picked", option, rank, field } or { status: "refused" }.
const pickerFind = async (s, wanted) => {
  if (s.kind === "typeahead") {
    const { found, field, available } = await pickerTypeahead(s, wanted);
    const outcome = pickerOutcome(found, wanted, s.tie, pickerReads());
    if (outcome.status === "refused" && available && outcome.refusal.reason === "option_missing")
      outcome.refusal.available = pickerClosest([...outcome.refusal.available, ...available], wanted);
    return { ...outcome, field, scan: found.scan };
  }
  const scan = await pickerOpen(s);
  // A list with a search box is read up to its first 50 options; one that may hold more is narrowed
  // with the search box, where options that tie show, unless tie "first" takes one of those 50 that
  // matches as written or ignoring case and spacing.
  const found = await pickerCollect(s, scan, wanted, s.options.search || scan.search ? pickerLimits.beforeSearch : Infinity);
  const strong =
    (found.complete || (s.tie && found.ranking.status === "picked")) && found.ranking.status !== "missing" && ["exact", "normalized"].includes(found.ranking.rank);
  const search = s.options.search ?? (found.scan.search || scan.search ? pickerTag(s, "data-pomerado-pick-search", s.token) : null);
  // A list too long to read whole is narrowed with its search box, or not judged at all.
  if (!found.complete && search === null) throw pickerLoadingFailure(s, found.scan, s.markedAt, undefined, found.list.length);
  if (strong || search === null) return { ...pickerOutcome(found, wanted, s.tie, pickerReads()), field: s.control, scan: found.scan, popupKind: scan.kind };
  const queried = await pickerQuery(s, search, wanted, pickerAvailable(found.list, wanted));
  // A search that finds nothing, or only a looser match, such as a first result sharing a word,
  // leaves the match the list's first read held, shown again once the search box is emptied.
  const order = (ranking) => (ranking.status === "missing" ? Infinity : pickerRankOrder.indexOf(ranking.rank));
  let chosen = queried.found;
  if (order(found.ranking) < order(queried.found.ranking)) {
    const emptied = await pickerQuery(s, search, wanted, [], [""], true).catch(() => null);
    chosen = emptied && order(emptied.found.ranking) <= order(found.ranking) ? emptied.found : found;
  }
  const outcome = pickerOutcome(chosen, wanted, s.tie, pickerReads());
  if (outcome.status === "refused" && queried.available && outcome.refusal.reason === "option_missing")
    outcome.refusal.available = pickerClosest([...outcome.refusal.available, ...queried.available], wanted);
  return { ...outcome, field: search, scan: chosen.scan ?? queried.found.scan ?? found.scan, popupKind: scan.kind };
};
// Brings the chosen option into the rendered list (a list that renders as it scrolls may have
// dropped it) and returns its current tag.
const pickerLocate = async (s, option) => {
  for (let look = 0; look < 20 && Date.now() < s.until; look++) {
    const scan = await pickerEval(s, "scan", look === 0 ? { scroll: option.top } : {});
    const now = scan.options.find((candidate) => candidate.key === option.key);
    if (now) return now.tag;
    await pickerSleep(40);
  }
  return null;
};
const pickerClick = async (s, tag, double = false) => {
  const hit = pickerTag(s, "data-pomerado-pick-hit", tag);
  const target = (await pickerCheck(hit, "count")) > 0 ? hit : pickerTag(s, "data-pomerado-pick", tag);
  await target.scrollIntoViewIfNeeded({ timeout: Math.min(2000, s.left()) });
  if (double) await target.dblclick({ timeout: Math.min(2000, s.left()) });
  else await target.click({ timeout: Math.min(2000, s.left()) });
};
// Moves to the option with ArrowDown until the page marks it active, then presses Enter. Only a
// mark the keys made counts: aria-activedescendant or focus on it, or, outside a form, a selected
// state or active class it lacked before the first key. Enter with nothing active can submit a form.
const pickerKeys = async (s, field, option, count) => {
  await field.focus(s.act());
  let baseline = null;
  for (let press = 0; press <= count + 1 && Date.now() < s.until; press++) {
    const tag = await pickerLocate(s, option);
    if (tag === null) return false;
    const state = await pickerEval(s, "active", { tag });
    if (state === null) return false;
    baseline ??= state;
    const weak = press > 0 && ((state.selected && !baseline.selected) || (state.marked && !baseline.marked));
    if (state.strong || (weak && !state.inForm)) {
      await field.press("Enter", s.act());
      return true;
    }
    await field.press("ArrowDown", s.act());
    await pickerSleep(30);
  }
  return false;
};
const pickerCommit = async (s, found, method) => {
  const tag = await pickerLocate(s, found.option);
  if (tag === null) return false;
  if (method === "keyboard") {
    if (!(await pickerKeys(s, found.field, found.option, found.scan?.options.length ?? 20))) return false;
  } else {
    try {
      await pickerClick(s, tag);
    } catch (error) {
      if (!/Timeout|detached|not attached|intercept/i.test(String(error?.message))) throw error;
      return false;
    }
  }
  // A dialog a click leaves open wants its Select or OK button, or a double click on the row. A
  // page that moved on with the pick (s.moved) shows no dialog.
  if (found.popupKind === "dialog") {
    const look = () => pickerEval(s, "scan", {}, false).catch((error) => (s.moved ? {} : Promise.reject(error)));
    const until = Math.min(s.until, Date.now() + s.settleMs * 2);
    while (Date.now() < until) {
      const scan = await look();
      if (!scan.popup || scan.kind !== "dialog") return true;
      await pickerSleep(40);
    }
    const scan = await look();
    if (!scan.popup) return true;
    if (s.options.confirm) await s.options.confirm.click(s.act());
    else if (scan.confirm) await pickerTag(s, "data-pomerado-pick-confirm", s.token).click(s.act());
    else {
      const again = await pickerLocate(s, found.option);
      if (again) await pickerClick(s, again, true);
    }
  }
  return true;
};
const pickerBlur = async (s, mode, field) => {
  if (mode === "none" || s.moved) return;
  if (mode === "tab") {
    await (field ?? s.control).press("Tab", s.act()).catch(() => undefined);
    return;
  }
  if (mode === "blur" || (await pickerEval(s, "focus-inside", {}, false).catch(() => false)))
    await s.control.blur(s.act()).catch(() => undefined);
};
const pickerPhrase = (text) => " " + pickerFold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ") + " ";
const pickerHas = (text, names) => {
  const shown = pickerPhrase(text);
  return names.some((name) => pickerPhrase(name).trim() !== "" && shown.includes(pickerPhrase(name)));
};
// Whether the field shows the choice now.
const pickerShows = async (s, option) => {
  const names = [option.label, ...(option.names ?? []).slice(0, 2)].filter(Boolean);
  const committed = s.options.committed;
  if (typeof committed === "function") return Boolean(await committed({ label: option.label, value: option.value }));
  if (committed) {
    const text = await committed
      .evaluate((node) =>
        node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
          ? node.value
          : node instanceof HTMLSelectElement
            ? (node.selectedOptions[0]?.textContent ?? "") + " " + node.value
            : node.innerText ?? node.textContent ?? "", undefined, { timeout: Math.min(1000, s.left()) })
      .catch(() => null);
    return text !== null && (pickerHas(text, names) || (option.value !== "" && text.trim() === option.value));
  }
  const read = await pickerEval(s, "readback", {}, false).catch(() => null);
  if (read === null) return false;
  return pickerHas(read.own + " " + read.around, names) || (option.value !== "" && read.hidden.includes(option.value));
};
// The page's state around the field: its read-back, and whether the popup is open.
const pickerState = async (s) => {
  const read = s.options.committed ? null : await pickerEval(s, "readback", {}, false).catch(() => null);
  const scan = await pickerEval(s, "scan", {}, false).catch(() => null);
  return { text: JSON.stringify(read), popup: Boolean(scan?.popup), expanded: Boolean(scan?.expanded), options: scan?.options ?? [] };
};
// Whether a click or Enter did anything: the popup closed or collapsed, the field's read-back
// changed, or the option became selected. A field holding the typed text already shows the
// choice when the text is its label, so showing it alone proves nothing.
const pickerEvidence = async (s, pre, option) => {
  const until = Math.min(s.until, Date.now() + Math.max(s.holdMs * 2, 1000));
  const wasSelected = pre.options.find((candidate) => candidate.key === option.key)?.selected ?? false;
  while (true) {
    const now = await pickerState(s);
    const did =
      !now.popup || (pre.expanded && !now.expanded) || now.text !== pre.text ||
      (!wasSelected && Boolean(now.options.find((candidate) => candidate.key === option.key)?.selected));
    if (did) return true;
    if (Date.now() >= until) return false;
    await pickerSleep(40);
  }
};
// Confirms the choice holds: shown, then still shown holdMs after the page's last request.
// Once it has shown for holdMs, a request open for longOpen (2 s) or more whose method, path and
// GraphQL operation name also started apart from the picks, such as a long-poll or a beacon of
// the page's own that started just after the pick, is not the pick's answer and holds it no longer.
// Returns "kept", "reverted" (shown, then lost) or "absent" (never shown in time).
const pickerConfirm = async (s, option, since, shows = () => pickerShows(s, option)) => {
  s.net.pick(since);
  let okSince = null;
  let firstUntil = Date.now() + Math.max(s.holdMs * 2, 1000);
  while (true) {
    if (s.moved) return "kept";
    const ok = await shows();
    const now = Date.now();
    const busy = s.net.inflight(since) > 0;
    if (ok) {
      okSince ??= now;
      const lastRequest = s.net.lastAt(since);
      if (now - okSince >= s.holdMs && s.net.answering(since) === 0 && now - lastRequest >= s.holdMs) return "kept";
    } else {
      if (okSince !== null) return "reverted";
      if (busy) firstUntil = Math.max(firstUntil, now + s.holdMs);
      if (now >= firstUntil) return "absent";
    }
    if (now >= s.until) return ok ? "kept" : "absent";
    await pickerSleep(40);
  }
};
// How a pick commits on each try: a click and a blur first. A try whose commit did nothing on the
// page switches between click and keyboard (ArrowDown, then Enter); a try that did something but
// did not hold, such as an editor a refresh reset, commits the same way. Every refill leaves the
// field with Tab rather than a blur, for editors that save on Tab.
const pickerTry = (options, attempt, switches) => {
  const commit = options.commit ?? "auto";
  const method = commit === "auto" ? (switches % 2 === 1 ? "keyboard" : "click") : commit;
  const blur = options.blur ?? "auto";
  return { method, blur: blur === "auto" && attempt > 0 ? "tab" : blur };
};
const pickerDetect = async (s) => s.options.kind ?? (await pickerEval(s, "detect", {}, false));
// A native select's or datalist's options, and its loading signs: the control disabled,
// aria-busy on it or the three elements around it, and "Loading" or "Searching" options.
const pickerNativeState = (control, s) =>
  control.evaluate((select) => {
    const list = select instanceof HTMLSelectElement ? [...select.options] : [...(select.list?.options ?? [])];
    const options = list.map((option, index) => ({
      index,
      label: (option.label || option.textContent || option.value || "").replace(/\s+/g, " ").trim(),
      names: [option.label, option.textContent, option.title].map((name) => String(name ?? "").replace(/\s+/g, " ").trim()).filter(Boolean),
      value: option.value,
      disabled: option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled),
      key: String(index),
      native: true,
    }));
    let busy = false;
    for (let node = select, depth = 0; node instanceof Element && depth < 4; node = node.parentElement, depth++)
      if (node.getAttribute("aria-busy") === "true") busy = true;
    const rows = options.filter((option) => /^(loading|searching)( results| options)?[.!…]*$/i.test(option.label)).length;
    return { options, disabled: select.disabled === true, busy, rows, tag: select.tagName.toLowerCase() };
  }, undefined, s.act());
const pickerNativeSign = (state) => state.disabled || state.busy || state.rows > 0;
// A native list the page fills after a field its options depend on was set, such as times after a
// date, can still hold the old options, or show a loading sign, when the call starts. It is read
// again while it shows a sign or lacks(options) is true, until it holds what the call needs with
// no sign, or shows no sign once it and the page's own requests have held still for the quiet
// limit, within two thirds of the budget; one still showing a sign then fails as options_loading.
// A request already in flight when the call starts shows only by its end, so a list with no sign
// that answers later than the quiet limit after the page went still is still refused. A list that
// already holds the value with no sign is read once.
const pickerNativeRead = async (s, lacks) => {
  const since = Date.now();
  const reserve = s.until - (s.until - s.started) / 3;
  let state = await pickerNativeState(s.control, s);
  let signature = JSON.stringify(state.options.map((option) => [option.label, option.value, option.disabled]));
  let changedAt = since;
  while (pickerNativeSign(state) || lacks(state.options)) {
    const now = Date.now();
    if (!pickerNativeSign(state) && now - changedAt >= pickerLimits.quiet && s.net.quiet(since, pickerLimits.quiet)) break;
    if (now >= reserve) {
      if (!pickerNativeSign(state)) break;
      const signs = state.disabled ? [{ sign: "disabled", tag: state.tag, where: "field" }] : [];
      throw pickerLoadingFailure(s, { why: { signs: signs.length, kinds: signs, rows: state.rows, listBusy: state.busy } }, since);
    }
    await pickerSleep(40);
    state = await pickerNativeState(s.control, s);
    const next = JSON.stringify(state.options.map((option) => [option.label, option.value, option.disabled]));
    if (next !== signature) {
      signature = next;
      changedAt = Date.now();
    }
  }
  return state.options;
};
// A list lacks the value when it does not hold it, or holds it greyed out, as an old date's full
// slot that the new date offers; options that tie are a choice, never a lack.
const pickerLacks = (s, wanted) => (list) => ["missing", "disabled"].includes(pickerRank(s, list, wanted).status);
const pickerNative = async (s, wanted) => {
  const list = await pickerNativeRead(s, pickerLacks(s, wanted));
  const outcome = pickerOutcome({ ranking: pickerRank(s, list, wanted), list }, wanted, s.tie, pickerReads());
  if (outcome.status === "refused") return outcome.refusal;
  const option = outcome.option;
  const force = !(await pickerEval(s, "select-shown"));
  for (let attempt = 0; attempt <= s.refills; attempt++) {
    const since = pickerMark(s);
    await s.control.selectOption({ index: option.index }, { ...s.act(), force });
    const kept = await pickerConfirm(s, option, since, () =>
      s.control.evaluate((select, index) => select.selectedIndex === index, option.index, { timeout: Math.min(1000, s.left()) }).catch(() => false),
    );
    if (kept === "kept") return pickerPicked("select", outcome, attempt);
    if (Date.now() >= s.until) break;
  }
  throw pickerFailure("not_committed");
};
const pickerDatalist = async (s, wanted) => {
  const list = await pickerNativeRead(s, pickerLacks(s, wanted));
  const outcome = pickerOutcome({ ranking: pickerRank(s, list, wanted), list }, wanted, s.tie, pickerReads());
  if (outcome.status === "refused") return outcome.refusal;
  const option = outcome.option;
  for (let attempt = 0; attempt <= s.refills; attempt++) {
    const since = pickerMark(s);
    await s.control.fill(option.value, s.act());
    await pickerBlur(s, pickerTry(s.options, attempt, 0).blur, s.control);
    const kept = await pickerConfirm(s, option, since, async () => (await pickerFieldValue(s.control, s).catch(() => null)) === option.value);
    if (kept === "kept") return pickerPicked("datalist", outcome, attempt);
  }
  throw pickerFailure("not_committed");
};
// Closes a popup a refused pick left open: Escape, then for a dropdown that ignores it, its control.
const pickerClose = async (s, field) => {
  const open = async () => (await pickerEval(s, "scan", {}, false).catch(() => null))?.popup;
  if (!(await open())) return;
  await (field ?? s.control).press("Escape", s.act()).catch(() => undefined);
  if (s.kind === "dropdown" && (await open())) await s.control.click(s.act()).catch(() => undefined);
};
const pickerStart = (control, options) => pickerSession(control, options).catch((error) => { throw pickerTimedOut(error); });
const pickValue = async (control, wanted, options = {}) => {
  const spellings = pickerWanted(wanted);
  const s = await pickerStart(control, options);
  try {
    s.tie = options.tie === "first";
    s.kind = await pickerDetect(s);
    if (s.kind === "select" || s.kind === "select-multiple") return await pickerNative(s, spellings);
    if (s.kind === "datalist") return await pickerDatalist(s, spellings);
    let switches = 0;
    let acted = false;
    for (let attempt = 0; ; attempt++) {
      const { method, blur } = pickerTry(options, attempt, switches);
      s.url = undefined;
      const found = await pickerFind(s, spellings);
      if (found.status === "refused") {
        await pickerClose(s, found.field);
        return found.refusal;
      }
      const pre = await pickerState(s);
      const since = pickerMark(s);
      s.url = s.frame.url();
      const committed = await pickerCommit(s, found, method);
      acted ||= committed;
      const did = committed && (await pickerEvidence(s, pre, found.option));
      if (did) {
        await pickerBlur(s, blur, found.field === s.control ? s.control : null);
        if ((await pickerConfirm(s, found.option, since)) === "kept")
          return pickerPicked(s.kind, found, attempt);
      } else switches++;
      if (Date.now() >= s.until && !acted) throw pickerFailure("timeout");
      if (attempt >= s.refills || Date.now() >= s.until) throw pickerFailure("not_committed");
    }
  } catch (error) {
    throw pickerTimedOut(error, s);
  } finally {
    s.net.stop();
    await pickerEval(s, "cleanup").catch(() => undefined);
    await s.handle?.dispose().catch(() => undefined);
  }
};
const pickerChips = (s) => pickerEval(s, "chips", { chips: s.options.chips ?? null }, false);
// A chip is the value only by its whole name (as written, or ignoring case, spacing, accents and
// punctuation, or written another way), never because its name holds the value as a word or
// shares its stem: "Blue Grey" is not "Blue".
const pickerChipIs = (chips, wanted) => {
  const ranking = pickerRankChoices(chips, wanted, pickerFold, { spellings: pickerSpellings, units: pickerUnits });
  return ranking.status === "picked" && ["exact", "normalized", "folded", "alike"].includes(ranking.rank) ? ranking : null;
};
const pickValues = async (control, values, options = {}) => {
  const list = (Array.isArray(values) ? values : [values]).map(pickerWanted);
  const s = await pickerStart(control, options);
  const mode = options.mode ?? "add";
  try {
    s.kind = await pickerDetect(s);
    if (s.kind === "select" || s.kind === "select-multiple") {
      const all = await pickerNativeRead(s, (options) => list.some((wanted) => pickerLacks(s, wanted)(options)));
      const picked = [];
      for (const wanted of list) {
        const outcome = pickerOutcome({ ranking: pickerRank(s, all, wanted), list: all }, wanted, false, pickerReads());
        if (outcome.status === "refused") return { ...outcome.refusal, values: [] };
        picked.push({ ...outcome.option, loose: outcome.loose });
      }
      const current = await s.control.evaluate((select) => [...select.selectedOptions].map((option) => option.index), undefined, s.act());
      const indexes = [...new Set([...(mode === "replace" ? [] : current), ...picked.map((option) => option.index)])];
      const force = !(await pickerEval(s, "select-shown"));
      const since = pickerMark(s);
      await s.control.selectOption(indexes.map((index) => ({ index })), { ...s.act(), force });
      const kept = await pickerConfirm(s, picked[0], since, () =>
        s.control.evaluate((select, wantedIndexes) => {
          const chosen = [...select.selectedOptions].map((option) => option.index).sort();
          return JSON.stringify(chosen) === JSON.stringify([...wantedIndexes].sort());
        }, indexes, { timeout: Math.min(1000, s.left()) }).catch(() => false),
      );
      if (kept !== "kept") throw pickerFailure("not_committed");
      return {
        picked: true,
        kind: "select",
        values: picked.map((option) => ({ label: option.label, value: option.value, added: !current.includes(option.index), ...(option.loose ? { loose: true } : {}) })),
        removed: mode === "replace" ? all.filter((option) => current.includes(option.index) && !indexes.includes(option.index)).map((option) => option.label) : [],
      };
    }
    const results = [];
    const chipNames = (chip) => ({ names: chip.names.length > 0 ? chip.names : [chip.label], value: chip.value, disabled: false, key: chip.tag });
    for (const wanted of list) {
      const chips = await pickerChips(s);
      const present = pickerChipIs(chips.map(chipNames), wanted);
      if (present) {
        results.push({ label: chips[present.index].label, value: chips[present.index].value, added: false });
        continue;
      }
      let done = false;
      for (let attempt = 0; attempt <= s.refills && !done; attempt++) {
        const { method } = pickerTry(options, attempt, attempt);
        let found = await pickerFind(s, wanted);
        // A free-entry value is created rather than replaced by a suggestion that names it any
        // other way than as written, ignoring case, spacing, accents and punctuation.
        if (options.create && (found.status === "refused" ? found.refusal.reason === "option_unclear" : !["exact", "normalized", "folded"].includes(found.rank)))
          found = { status: "refused", field: found.field, refusal: { picked: false, reason: "option_missing", wanted: wanted[0], available: [], matches: [] } };
        const since = pickerMark(s);
        const showsChip = (label) => async () => {
          const now = await pickerChips(s).catch(() => []);
          return pickerChipIs(now.map(chipNames), [label]) !== null;
        };
        if (found.status === "refused") {
          // A read's site that stops suggesting a chosen option no longer lists a chip an earlier
          // call picked loosely, so the chips are ranked as the options were.
          if (!options.create && found.refusal.reason === "option_missing" && pickerReads()) {
            const chips = await pickerChips(s);
            const chosen = pickerRank(s, chips.map(chipNames), wanted);
            if (chosen.status === "picked") {
              await pickerClose(s, found.field);
              results.push({ label: chips[chosen.index].label, value: chips[chosen.index].value, added: false, ...(pickerClean.includes(chosen.rank) ? {} : { loose: true }) });
              done = true;
              continue;
            }
          }
          if (!(options.create && found.refusal.reason === "option_missing")) {
            await pickerClose(s, found.field);
            return { ...found.refusal, values: results };
          }
          await found.field.fill(wanted[0], s.act());
          await found.field.press("Enter", s.act());
          if ((await pickerConfirm(s, { label: wanted[0], value: "" }, since, showsChip(wanted[0]))) === "kept") {
            results.push({ label: wanted[0], value: "", added: true });
            done = true;
          }
          continue;
        }
        if (await pickerCommit(s, found, method)) {
          if ((await pickerConfirm(s, found.option, since, showsChip(found.option.label))) === "kept") {
            results.push({ label: found.option.label, value: found.option.value, added: true, ...(found.loose ? { loose: true } : {}) });
            done = true;
          }
        }
      }
      if (!done) throw pickerFailure("not_committed");
    }
    const removed = [];
    if (mode === "replace") {
      for (let round = 0; round < 50 && Date.now() < s.until; round++) {
        const chips = await pickerChips(s);
        // A chip this call chose stays, found by its value or by the label of the option it chose.
        const chosen = [...list, ...results.map((result) => [result.label])];
        const extra = chips.find((chip) => !chosen.some((wanted) => pickerChipIs([chipNames(chip)], wanted)));
        if (!extra) break;
        if (!extra.removable) throw pickerFailure("not_committed");
        const since = pickerMark(s);
        await pickerTag(s, "data-pomerado-pick-hit", extra.tag).click(s.act());
        const gone = await pickerConfirm(s, extra, since, async () => {
          const now = await pickerChips(s).catch(() => []);
          return !now.some((chip) => chip.label === extra.label);
        });
        if (gone !== "kept") throw pickerFailure("not_committed");
        removed.push(extra.label);
      }
    }
    await pickerClose(s, null);
    return { picked: true, kind: s.kind, values: results, removed };
  } catch (error) {
    throw pickerTimedOut(error, s);
  } finally {
    s.net.stop();
    await pickerEval(s, "cleanup").catch(() => undefined);
    await s.handle?.dispose().catch(() => undefined);
  }
};
// The options a picker lists, each with its lines, for pickerOptions.
const pickerList = async (control, options = {}) => {
  const s = await pickerStart(control, options);
  try {
    s.kind = await pickerDetect(s);
    if (["select", "select-multiple", "datalist"].includes(s.kind)) {
      const list = await pickerNativeRead(s, (options) => pickerAvailable(options).length === 0);
      return { kind: s.kind, list: list.map((option) => ({ label: option.label, text: option.label, value: option.value, disabled: option.disabled })) };
    }
    let scan;
    let field = s.control;
    if (s.kind === "typeahead") {
      if (!options.query) throw pickerFailure("wanted_missing");
      await pickerEval(s, "snapshot", {}, false);
      const before = (await pickerEval(s, "scan", {}, false)).signature;
      const since = pickerMark(s);
      await pickerType(s, s.control, String(options.query), 0);
      scan = (await pickerSettle(s, since, before, String(options.query))).scan;
    } else {
      scan = await pickerOpen(s);
      if (options.query && scan.search) {
        field = s.options.search ?? pickerTag(s, "data-pomerado-pick-search", s.token);
        const before = scan.signature;
        const since = pickerMark(s);
        await pickerType(s, field, String(options.query), 0);
        scan = (await pickerSettle(s, since, before, String(options.query))).scan;
      }
    }
    const found = await pickerCollect(s, scan, null);
    if (!found.complete) throw pickerLoadingFailure(s, found.scan, s.markedAt, undefined, found.list.length);
    await pickerClose(s, field);
    return { kind: s.kind, list: found.list };
  } catch (error) {
    throw pickerTimedOut(error, s);
  } finally {
    s.net.stop();
    await pickerEval(s, "cleanup").catch(() => undefined);
    await s.handle?.dispose().catch(() => undefined);
  }
};
const pickerOptions = async (control, options = {}) => {
  const { kind, list } = await pickerList(control, options);
  return { kind, options: list.map((option) => ({ label: option.label, text: pickerText(option), value: option.value, disabled: option.disabled })) };
};
const pickerAddressRequest = ${String(addressRequest)};
// Types the text matchAddressRows asks the site for first: the address with its unit split off.
const pickerTypeAddress = async (control, address, options = {}) => {
  const { query } = pickerAddressRequest(String(address ?? ""), pickerFold);
  const s = await pickerStart(control, options);
  try {
    await pickerType(s, s.control, query, 0);
    return { query };
  } catch (error) {
    throw pickerTimedOut(error, s);
  } finally {
    s.net.stop();
  }
};
// An address row as matchAddressRows reads it: its lines as comma parts, so a place's name on the line
// above its address stays out of its street, without the category the site shows it with.
const pickerAddressRow = (option) => {
  const lines = option.category ? (option.lines ?? []).filter((line) => line !== option.category) : option.lines;
  const text = pickerCandidate({ ...option, lines, text: lines?.length === 1 ? lines[0] : option.text }).replace(/\s+/g, " ").trim();
  return { text, categorized: option.categorized === true };
};
// The usable rows of the list open now, read once as it shows, in the site's order.
const pickerAddressScan = async (s) =>
  (await pickerEval(s, "scan", { opened: true })).options.filter((option) => !option.disabled && !option.creation);
// The rows the field's list shows now, for matchAddressRows in the script, with the run's effect.
const pickerAddressRows = async (control, options = {}) => {
  const s = await pickerStart(control, options);
  try {
    const rows = (await pickerAddressScan(s)).map(pickerAddressRow);
    return { rows, read: pickerReads() };
  } catch (error) {
    throw pickerTimedOut(error, s);
  } finally {
    s.net.stop();
    await pickerEval(s, "cleanup").catch(() => undefined);
    await s.handle?.dispose().catch(() => undefined);
  }
};
// The element of the row matchAddressRows took, found again in the list open now at its place with its
// text (else the first with its text), for the tool to click in the same call; its refusal as it is.
const pickerMatchAddress = async (control, match, options = {}) => {
  if (match === null || typeof match !== "object" || typeof match.picked !== "boolean" || (match.picked && typeof match.wanted !== "string"))
    throw new TypeError("pickerMatchAddress takes matchAddressRows's answer: read the list with pickerAddressRows in one call, match it with matchAddressRows in the script, then pass its answer here in the next call");
  if (!match.picked) return match;
  const s = await pickerStart(control, options);
  try {
    const rows = await pickerAddressScan(s);
    const texts = rows.map((option) => pickerAddressRow(option).text);
    const at = texts[match.index] === match.label ? match.index : texts.indexOf(match.label);
    // The row is gone: the refusal quotes the caller's address, never the site's row.
    if (at < 0)
      return { picked: false, reason: "option_missing", wanted: match.wanted, available: [...new Set(texts)].slice(0, 100), matches: [], unit: match.unit };
    const tag = rows[at].tag;
    const hit = pickerTag(s, "data-pomerado-pick-hit", tag);
    const row = await ((await pickerCheck(hit, "count")) > 0 ? hit : pickerTag(s, "data-pomerado-pick", tag)).elementHandle(s.act());
    // Marked as every core pick is (pickedOptionMark), with no token, so cleanup leaves it for the
    // script's click.
    await row.evaluate((element) => element.setAttribute("data-pomerado-pick", ""));
    return { picked: true, row, label: match.label, unit: match.unit };
  } catch (error) {
    throw pickerTimedOut(error, s);
  } finally {
    s.net.stop();
    await pickerEval(s, "cleanup").catch(() => undefined);
    await s.handle?.dispose().catch(() => undefined);
  }
};
`;

const NotPicked = Schema.Struct({
  picked: Schema.Literal(false),
  reason: Schema.Literal("option_missing", "option_ambiguous", "option_disabled", "option_unclear"),
  wanted: Schema.String,
  available: Schema.Array(Schema.String),
  matches: Schema.Array(Schema.String),
});

const PickedValue = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  added: Schema.Boolean,
  // Only when a read took a match looser than `cleanRanks`.
  loose: Schema.optional(Schema.Literal(true)),
});

/**
 * What `pickValue` returns, for decoding a call's result: the option it
 * committed, or why the caller's value is not among the options (`pickRefusal` turns that into
 * `InvalidInput`).
 */
export const PickOutcome = Schema.Union(
  Schema.Struct({
    picked: Schema.Literal(true),
    kind: Schema.String,
    label: Schema.String,
    value: Schema.String,
    rank: Schema.Literal(...pickerRanks),
    refills: Schema.Number,
    // Only after `tie: "first"` took the first of several: the options that tied, as `matches` lists them.
    tied: Schema.optional(Schema.Array(Schema.String)),
    // Only when a read took a match looser than `cleanRanks`: the option is not the value itself.
    loose: Schema.optional(Schema.Literal(true)),
  }),
  NotPicked,
);
export type PickOutcome = typeof PickOutcome.Type;

/**
 * What `pickValues` returns: each value and whether it was added or already chosen, and the
 * chips `"replace"` removed; or why one value is not among the options, with the values it had
 * added before it in `values`.
 */
export const PickManyOutcome = Schema.Union(
  Schema.Struct({
    picked: Schema.Literal(true),
    kind: Schema.String,
    values: Schema.Array(PickedValue),
    removed: Schema.Array(Schema.String),
  }),
  Schema.extend(NotPicked, Schema.Struct({ values: Schema.Array(PickedValue) })),
);
export type PickManyOutcome = typeof PickManyOutcome.Type;

/**
 * The options of a choice question that asks the caller which of the site's options a write's
 * loose match means: the refusal's `matches` first, then the rest of `available`, each by the
 * site's text, which `pickValue` matches as written when the answer is passed back, at most 50.
 * Ask it with `ask` or `askOne` (caller-input skill): `askOne("pickup", pickChoices(outcome))`.
 */
export const pickChoices = (outcome: Pick<typeof NotPicked.Type, "available" | "matches">) => ({
  options: [...new Set([...outcome.matches, ...outcome.available])]
    .filter((text) => text.trim() !== "")
    .slice(0, 50)
    .map((text) => ({ value: text, label: text })),
});

/**
 * The `InvalidInput` for a value a picker does not offer, naming the input `field` and listing
 * what the picker offered as `available` (for an ambiguous value, the options that tie), with the
 * reason as its `kind`. Throw it: `throw pickRefusal(outcome, "store")`.
 */
export const pickRefusal = (
  outcome: { readonly reason: typeof NotPicked.Type.reason; readonly wanted: string } & Partial<
    Pick<typeof NotPicked.Type, "available" | "matches">
  >,
  field: string,
) => {
  const quoted = JSON.stringify(outcome.wanted);
  const message =
    outcome.reason === "option_ambiguous"
      ? `Several ${field} options match ${quoted}; choose one of: ${(outcome.matches ?? []).join("; ")}`
      : outcome.reason === "option_disabled"
        ? `The site lists ${field} ${quoted} but does not offer it now`
        : outcome.reason === "option_unclear"
          ? `The site offers no ${field} that clearly matches ${quoted}`
          : `The site offers no ${field} matching ${quoted}`;
  const available =
    outcome.reason === "option_ambiguous" ? (outcome.matches ?? []) : (outcome.available ?? []);
  return new operationErrors.InvalidInput(message, { field, available, kind: outcome.reason });
};
