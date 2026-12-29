import { Effect, Schema } from "effect";
import { pageCode, primaryPageCode } from "../runtime/host-execute.js";
import { hostOnSiteSource, siteDomain } from "../runtime/same-site.js";
import { workspaceHost } from "../runtime/workspace-origin.js";
import { codeWords } from "../runtime/autofill-unrecorded-code.js";
import { type AutofillPopup, digitNames } from "./autofill-contracts.js";
import { choicesCode, codeRowCode, openPopupsCode } from "./autofill-page-code.js";
import type { AutofillPage } from "./autofill-step.js";
import {
  blankFingerprint,
  BoxKind,
  BoxTakes,
  fingerprintOf,
  heldOpener,
  observedScreenKind,
  type ObservedState,
  type SignInStates,
  type StateBox,
  withOpenerLook,
} from "./sign-in-states.js";

export { type ObservedBox, type ObservedState, stateAfter } from "./sign-in-states.js";

// The page as a sign-in state: one host call reads each visible box on a sign-in origin, by its
// frame's origin and the kind of value its own attributes say it takes, never its value, a code
// box by its role and its labels too, and an identifier box by whether it takes an email, a phone
// or either. A page with no empty box is told by text: its main message and its buttons,
// normalized on the host so no name, address or number is kept, as a code box's labels are, save
// a lone number of one or two digits, a box's place. A page with boxes keeps its instruction and
// the ways it offers, normalized alike, which only order states of one look.

/**
 * A text as a state holds it, normalized here, never in the page, whose own code may change what
 * its string functions return: a run of digits becomes "#", of stars or dots "*", a word with an
 * address or a starred one "@", and each word a name or a login may be "~": one with a capital,
 * with "_" or "." or a digit between its letters, a star beside a letter, in a script with no
 * capitals, or holding one of the sign-in's own `logins` of three characters or more as a whole
 * part between other characters, in any case. Lowercase, at most `limit` characters.
 */
const normalized = (text: string, limit: number, logins: readonly string[]) =>
  text
    .slice(0, 4_000)
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[*\u2022\u25cf\u00b7\u2219]+/gu, "*")
    .replace(/\p{Nd}+/gu, "#")
    .split(" ")
    .map((word) => {
      let cut = word.length;
      while (cut > 0 && ".,;:!?)".includes(word[cut - 1] ?? "")) cut -= 1;
      const end = word.slice(cut);
      if (word.includes("@")) return `@${end}`;
      const bare = word.replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase();
      const parts = bare.split(/[^\p{L}\p{N}]+/u);
      return /[\p{Lu}\p{Lt}\p{Lo}]|[\p{L}#][._][\p{L}#]|\p{L}#|#\p{L}|\p{L}\*|\*\p{L}/u.test(word) ||
        logins.some((login) => (/^[\p{L}\p{N}]+$/u.test(login) ? parts.includes(login) : bare.includes(login)))
        ? `~${end}`
        : word;
    })
    .join(" ")
    .toLowerCase()
    .slice(0, limit);

/**
 * Page code, run in each frame: the visible boxes that take typing, with their kinds, whether each
 * holds a value, and whether a submit sits in its form; a row of one-character boxes is one code
 * box with its count. A code box also gives its role, its own or else its type's, and the labels
 * of its boxes (`labels`): each one's `aria-label`, else its label elements' text, else its
 * placeholder. An identifier box gives what it takes (`takes`): an email, a phone, either, or
 * neither said, by its type, input mode and autocomplete and the words of its labels and
 * placeholder, never its name or id, which a page may give for its layout. A box with no hint of
 * its kind counts as an identifier only when required or in a form that has a submit or another
 * counted box; a search box never counts. With no empty box, the first visible h1, else h2,
 * heading, h3 or paragraph, and up to eight buttons, and those of the modal dialog it shows
 * (`dialog`), as a covering notice's are read (`coveringCode` in autofill-page-code.ts); with one,
 * that same text as its instruction and up to twelve buttons and links as its ways; these and
 * every visible text outside a control (`texts`) as they stand, which the host normalizes.
 *
 * A code's row is also one by the rule a fill reads a code's boxes by (`codeRowCode`), where the
 * one-parent rule above finds none: four to twelve one-character boxes of one form, or of the
 * document or shadow root outside one, as boxes split three and three or set apart by a separator
 * are; or as many boxes the page's script holds to one character each, side by side on one line;
 * or such a row whose first box alone takes typing, the page switching each later one on in turn.
 * Each is read so only where the rule before it read each of its boxes alike, as code boxes, or as
 * identifier boxes taking one kind, counted as they were, or read its first box alone as a code
 * box and the rest as boxes taking one kind; a code box read where the rule before read other boxes
 * says what they took (`takes`), so a look read before compares with it (`sameFingerprint`).
 *
 * A picture code box, a site's own picture CAPTCHA on a sign-in form, which a gate fills and no
 * step ever names, reads as the rule before read it with role `captcha`, so a look that shows it
 * pairs with one that doesn't (`sameFingerprint`). A frame with no box that takes typing reads a
 * code picked from four or more named checkboxes in one container, as a code step's choices are
 * read (`choicesCode`), as a code box with role `checkbox`, empty while none is ticked, and tells
 * itself as a page with no box too: only where each is named by one digit or letter, or the frame's
 * heading names a code by a word a code box's name may hold (`codeWords`), so a list of topics or
 * of ways to be reached is no code, whatever else the page says. A page with no box reads apart
 * from each notice, a dialog, region or aside, that holds one of the `dismissed` controls, as it
 * reads apart from a modal dialog (`dialog`).
 *
 * With `deep`, it reads each open shadow root too, as inspect and fill walk them, page order
 * first; without, a frame that shows nothing says whether it holds one (`shadowed`).
 */
const scanFrame = `({ deep, dismissed }) => {
  const shows = (element) => {
    if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width >= 2 && box.height >= 2;
  };
  const attribute = (element, name) => (element.getAttribute(name) ?? "").toLowerCase();
  const named = (element, words) => {
    const own = attribute(element, "name") + " " + attribute(element, "id");
    return words.some((word) => own.includes(word));
  };
  const loginWords = ["email", "user", "login", "phone", "mobile"];
  const oneTimeCodeWords = ["otp", "totp", "2fa", "mfa"];
  // A one-time code's word in a box's name or id names a code box, unless it sits inside a word, split
  // at a character other than a letter or digit, with a login's word after it in that word, as a box
  // named xotploginId holds "otp". So mobileotpcode, smsOtp and otpLogin still name code boxes.
  const namesCodeWord = (element) => (attribute(element, "name") + " " + attribute(element, "id"))
    .split(/[^a-z0-9]+/)
    .some((part) => oneTimeCodeWords.some((word) => {
      const at = part.indexOf(word);
      return at === 0 || (at > 0 && !loginWords.some((login) => part.includes(login, at + word.length)));
    }));
  const formOf = (element) => element.form ?? element.closest("form");
  const roots = [document];
  if (deep)
    for (const root of roots)
      for (const element of root.querySelectorAll("*")) if (element.shadowRoot !== null) roots.push(element.shadowRoot);
  const all = (selector) => roots.flatMap((root) => [...root.querySelectorAll(selector)]);
  // A search box: in a search landmark, named for a search or the usual q, or in a form that
  // sends to a search.
  const searching = (element) => {
    const form = formOf(element);
    return element.closest('search, [role="search" i]') !== null || named(element, ["search", "query"]) ||
      attribute(element, "name") === "q" || (form !== null && /(^|[^a-z])search/.test(attribute(form, "action")));
  };
  const notTyped = ["hidden", "submit", "button", "checkbox", "radio", "file", "image", "reset", "range", "color", "search"];
  const boxes = all("input, textarea").filter((element) =>
    !notTyped.includes(attribute(element, "type")) && !element.disabled && !element.readOnly &&
    !searching(element) && shows(element));
  // A picture code box, a site's own picture CAPTCHA on a sign-in form, as a gate that fills one
  // reads it: a text box named for a captcha, a picture, image or graphic code, never a verification
  // code, which a sign-in's own code box may be named for, in a
  // form with a password box, and a picture beside it in that form, outside the page's chrome.
  const chrome = "header, nav, footer, aside, [role=banner], [role=navigation], [role=search], [role=contentinfo], [role=complementary]";
  const captcha = /(?<!re|h-?|fun|frc-|no)[ck]aptcha|(?:picture|image|graphic)[ _-]?code/i;
  const pictureCode = (element) => {
    if (element.tagName !== "INPUT" || element.type !== "text" || element.form === null ||
      !boxes.some((other) => other.type === "password" && other.form === element.form) ||
      ![element.id, element.name, element.placeholder, element.getAttribute("aria-label"),
        ...[...(element.labels ?? [])].map((label) => label.textContent)].some((name) => captcha.test(name ?? "")))
      return false;
    const near = element.getBoundingClientRect();
    return [...element.form.querySelectorAll("*")].some((picture) => {
      const at = picture.getBoundingClientRect();
      return at.width >= 40 && at.height >= 15 && !picture.contains(element) &&
        Math.max(0, at.left - near.right, near.left - at.right) <= 2 * near.height &&
        Math.max(0, at.top - near.bottom, near.top - at.bottom) <= near.height &&
        shows(picture) && picture.closest(chrome) === null && picture.closest("[inert], [aria-hidden=true]") === null &&
        (picture.matches("img, canvas, svg") || (!picture.matches("input, select, textarea") &&
          picture.querySelector("input, select, textarea") === null && getComputedStyle(picture).backgroundImage.includes("url(")));
    });
  };
  // Every submit of the form, a button with no type and one joined by its form attribute too.
  const submitIn = (form) => form !== null && [...form.elements].some((element) => element.type === "submit" && shows(element));
  const kindOf = (element) => {
    const type = attribute(element, "type");
    const auto = attribute(element, "autocomplete").split(/\\s+/);
    const numeric = attribute(element, "inputmode") === "numeric" || type === "number" || type === "tel";
    if (type === "password") return "password";
    if (auto.includes("one-time-code") || namesCodeWord(element)) return "code";
    if (auto.some((token) => token.startsWith("bday")) || type === "date") return "date_of_birth";
    // Before a code by its name, as a postal_code or zipcode box is named for a code too.
    if (auto.includes("postal-code") || named(element, ["zip", "postal"])) return "zip";
    if (named(element, ["code", "verification"]) && numeric && element.maxLength >= 4 && element.maxLength <= 8) return "code";
    // One whose name, id or label asks for a one-time, verification or authenticator code, whatever
    // its type or length, as Guardian reads a code field, though its name holds an identifier's word.
    const asks = (attribute(element, "name") + " " + attribute(element, "id") + " " + labelOf(element)).toLowerCase();
    if (asks.includes("code") && /one.?time|verification|authenticator/.test(asks)) return "code";
    if (type === "email" || type === "tel" || auto.some((token) => /^(username|email|tel)/.test(token)) ||
      named(element, loginWords)) return "identifier";
    return undefined;
  };
  const takesOf = (element) => {
    const type = attribute(element, "type");
    const mode = attribute(element, "inputmode");
    const auto = attribute(element, "autocomplete").split(/\\s+/);
    const root = element.getRootNode();
    const labelledBy = (element.getAttribute("aria-labelledby") ?? "").split(/\\s+/)
      .map((id) => (id === "" ? "" : (root.getElementById?.(id) ?? document.getElementById(id))?.innerText ?? ""));
    const words = [element.getAttribute("aria-label") ?? "", ...labelledBy, ...[...(element.labels ?? [])].map((label) => label.innerText),
      element.getAttribute("placeholder") ?? ""].join(" ").toLowerCase().slice(0, 1000);
    const email = type === "email" || mode === "email" || auto.includes("email") || /e-?mail|correo|courriel/.test(words);
    const phone = type === "tel" || mode === "tel" || auto.some((token) => token.startsWith("tel")) ||
      /phone|mobil|(^|[^a-z])cell|t[e\\u00e9]l[e\\u00e9]f|m[o\\u00f3]vil|celular/.test(words);
    return email ? (phone ? "email_or_phone" : "email") : phone ? "phone" : "other";
  };
  const roleOf = (element) => {
    const own = attribute(element, "role");
    return /^[a-z]{1,20}$/.test(own) ? own : attribute(element, "type") === "number" ? "spinbutton" : "textbox";
  };
  const labelOf = (element) => (element.getAttribute("aria-label") ||
    [...(element.labels ?? [])].map((label) => label.innerText).join(" ") || element.getAttribute("placeholder") || "").slice(0, 200);
  const codeRow = (members) => ({ kind: "code", count: members.length, role: roleOf(members[0]), labels: members.map(labelOf), empty: members.every((box) => box.value === ""), submit: submitIn(formOf(members[0])), form: formOf(members[0]) });
  // One-character boxes in one parent, or each alone in its own wrapper in one parent.
  const rowOf = (element) => element.parentNode?.childElementCount === 1
    ? element.parentNode.parentNode : element.parentNode;
  const rows = new Map();
  for (const element of boxes.filter((box) => box.maxLength === 1)) {
    const row = rowOf(element);
    rows.set(row, [...(rows.get(row) ?? []), element]);
  }
  const found = [];
  const unhinted = [];
  for (const [, members] of rows)
    if (members.length >= 4 && members.length <= 12) found.push(codeRow(members));
  const inRows = new Set([...rows.values()].filter((members) => members.length >= 4 && members.length <= 12).flat());
  const left = boxes.filter((element) => !inRows.has(element));
  // A code's row by the rule a fill reads its boxes by, of boxes the rule before read alike, or its
  // first box alone as a code box.
  const oneLine = (members) => {
    const first = members[0].getBoundingClientRect();
    return members.every((box) => {
      const { top, height } = box.getBoundingClientRect();
      return top + height / 2 >= first.top && top + height / 2 <= first.bottom;
    });
  };
  const grouped = new Set();
  for (const element of left) {
    if (grouped.has(element)) continue;
    const row = (${codeRowCode})(element, true, 12);
    const members = (row?.boxes ?? []).filter((box) => left.includes(box) && !grouped.has(box));
    if (members.length < 4 || members.length > 12 || (row.limit === "script" && !oneLine(members))) continue;
    const kinds = new Set(members.map((box) => kindOf(box) ?? "none"));
    // A row whose first box alone reads as a code box, as one whose first box alone is marked.
    const later = members.slice(1);
    const codeFirst = kindOf(members[0]) === "code" && later.every((box) => kindOf(box) !== "code");
    const kind = kinds.size === 1 ? [...kinds][0] : codeFirst ? "first" : undefined;
    const rest = kind === "first" ? later : members;
    const rowKinds = ["code", "identifier", "none"];
    if (kind === undefined || ![...kinds].every((each) => rowKinds.includes(each)) ||
      (kind !== "code" && new Set(rest.map(takesOf)).size !== 1) ||
      (kind === "none" && new Set(members.map((box) => box.required)).size !== 1))
      continue;
    for (const box of members) grouped.add(box);
    const box = { ...codeRow(members), ...(kind === "code" ? {} : { takes: takesOf(rest[0]) }) };
    if (kind === "none") unhinted.push({ box, required: members[0].required, at: boxes.indexOf(members[0]) });
    else found.push(box);
  }
  // A row the page switches on box by box: its first box takes typing, and each later one is off.
  for (const element of left) {
    if (grouped.has(element) || element.maxLength !== 1) continue;
    const members = (${codeRowCode})(element, false, 12, true)?.boxes ?? [];
    const kind = kindOf(element) ?? "none";
    if (members.length < 4 || members.length > 12 || members[0] !== element ||
      !members.slice(1).every((box) => box.disabled) || !["code", "identifier", "none"].includes(kind))
      continue;
    grouped.add(element);
    const box = { ...codeRow(members), ...(kind === "code" ? {} : { takes: takesOf(element) }) };
    if (kind === "none") unhinted.push({ box, required: element.required, at: boxes.indexOf(element) });
    else found.push(box);
  }
  for (const element of left) {
    if (grouped.has(element)) continue;
    const kind = kindOf(element);
    // A picture code box reads as the rule before read it, marked by its role.
    const box = { kind: kind ?? "identifier", ...(kind === "code" ? { role: roleOf(element), labels: [labelOf(element)] } : {}),
      ...((kind ?? "identifier") === "identifier" ? { takes: takesOf(element) } : {}), ...(pictureCode(element) ? { role: "captcha" } : {}),
      empty: element.value === "", submit: submitIn(formOf(element)), form: formOf(element) };
    if (kind === undefined) unhinted.push({ box, required: element.required, at: boxes.indexOf(element) });
    else found.push(box);
  }
  for (const { box, required } of unhinted.sort((a, b) => a.at - b.at))
    if (required || box.submit || found.some((other) => other.form !== null && other.form === box.form)) found.push(box);
  // Each notice the library dismisses: the dialog, region or aside that holds a control it names.
  const notices = [...new Set((dismissed ?? []).map((control) =>
    control.closest('dialog, [role~="dialog"], [role~="alertdialog"], [role~="region"], aside')).filter((notice) => notice !== null))];
  const apart = (element) => notices.some((notice) => notice.contains(element));
  // The modal dialog shown over the page, as a covering notice's is found: one that holds what
  // sits at the window's centre, the last that holds no other shown, and no notice the library
  // dismisses. A banner at an edge is no such dialog.
  let centre = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  while (centre?.shadowRoot) {
    const inner = centre.shadowRoot.elementFromPoint(innerWidth / 2, innerHeight / 2);
    if (inner === null || inner === centre) break;
    centre = inner;
  }
  const covers = (element) => centre !== null && (element.contains(centre) || roots.some((root) => root !== document && element.contains(root.host) && root.contains(centre)));
  const modals = all('dialog[open], [role~="dialog"], [role~="alertdialog"], [aria-modal="true"]').filter((element) => shows(element) && !apart(element) && covers(element));
  const modal = modals.findLast((element) => !modals.some((other) => other !== element && element.contains(other)));
  // Every visible text of its own outside a control, which the host normalizes, at most 40 blocks:
  // what is new after a press tells a notice the site showed beside the same boxes. Each pass reads
  // its starts in turn, each node it \`counts\` once, before the next pass. Text is read by the block
  // it sits in, so a name in an inline element of its own, as "Not <b>Sam</b>?", is masked within
  // the sentence.
  const blockOf = (element) => {
    let block = element;
    while (block.parentElement !== null && getComputedStyle(block).display.startsWith("inline")) block = block.parentElement;
    return block;
  };
  const textsFrom = (passes) => {
    const own = new Map();
    const seen = new Set();
    let last;
    for (const [starts, counts] of passes)
      for (const start of starts) {
        const walker = document.createTreeWalker(start, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const parent = node.parentElement;
          if (seen.has(node) || parent === null || !counts(parent)) continue;
          seen.add(node);
          if (parent.closest('script, style, noscript, template, button, a, label, option, select, textarea, [role="button" i]') !== null || !shows(parent)) continue;
          const block = blockOf(parent);
          if (!own.has(block)) {
            if (node.textContent.trim() === "") continue;
            if (own.size >= 40) return [...own.values()];
            own.set(block, "");
          }
          // A block's text on both sides of a block inside it reads as two words, not one.
          own.set(block, own.get(block) + (last === block ? "" : " ") + node.textContent);
          last = block;
        }
      }
    return [...own.values()];
  };
  const pageStarts = roots.map((root) => (root === document ? (document.body ?? document.documentElement) : root));
  const texts = textsFrom([[pageStarts, () => true]]);
  // The same texts as a person reads them, for the site's answer to a code: the modal dialog's
  // first, and text under aria-hidden or inert, which a page may leave on what it still shows,
  // last.
  const firstStarts = modal === undefined ? pageStarts : [modal, ...pageStarts];
  const shownTexts = textsFrom([[firstStarts, (parent) => parent.closest("[inert], [aria-hidden=true]") === null], [firstStarts, () => true]]);
  const headings = ["h1", "h2", '[role="heading" i]', "h3", "p"];
  const firstSaid = (within) => headings
    .map((selector) => within(selector).find((element) => shows(element) && element.innerText.trim() !== ""))
    .find((element) => element !== undefined)?.innerText.slice(0, 2000);
  const said = firstSaid(all);
  // A code picked from named checkboxes, on a frame with no box that takes typing: each widest
  // container the old step reads such a code from (\`choicesCode\`) that holds four or more, each
  // named by one digit or letter, or on a frame whose heading names a code.
  const digits = ${JSON.stringify(digitNames)};
  const single = (name) => {
    const key = name.normalize("NFKC").toLowerCase();
    return /^(?:[0-9]|\\p{L})$/u.test(digits.includes(key) ? String(digits.indexOf(key)) : key);
  };
  const namesCode = (said ?? "").toLowerCase().split(/[^\\p{L}]+/u).some((word) => ${JSON.stringify(codeWords)}.includes(word));
  const checkboxes = 'input[type="checkbox"], [role="checkbox"]';
  const choices = boxes.length === 0 ? all(checkboxes).filter(shows) : [];
  if (choices.length >= 4 && choices.length <= 60)
    for (const choice of choices) {
      if (found.some((box) => box.grid?.contains(choice))) continue;
      let grid;
      for (let at = choice.parentElement; at !== null && at.querySelectorAll(checkboxes).length <= 30; at = at.parentElement) {
        const read = (${choicesCode})(at);
        if (read !== null && read.choices.length >= 4) grid = { at, read };
        else if (grid !== undefined) break;
      }
      if (grid !== undefined && (namesCode || grid.read.names.every(single)))
        found.push({ kind: "code", role: "checkbox", labels: [labelOf(grid.at)], grid: grid.at, form: formOf(grid.at), submit: submitIn(formOf(grid.at)),
          empty: !grid.read.choices.some((each) => each.checked === true || each.getAttribute("aria-checked") === "true") });
    }
  const result = { boxes: found.map(({ form, grid, ...box }) => box), loading: document.readyState === "loading", texts: texts.map((text) => text.slice(0, 2000)),
    shownTexts: shownTexts.map((text) => text.slice(0, 2000)) };
  const controlText = (element) => (element.getAttribute("aria-label") || element.innerText || element.value || "").slice(0, 500);
  const pressed = 'button, [role="button" i], input[type="submit" i], input[type="button" i]';
  const buttonsIn = (within) => within(pressed).filter(shows).map(controlText).filter((label) => label.trim() !== "").slice(0, 8);
  // The page as a look with no box reads it, and apart from what covers it: the modal dialog,
  // else the page outside each notice the library dismisses.
  const told = () => {
    const buttons = buttonsIn(all);
    const within = (selector) => (modal === undefined ? all(selector) : [...modal.querySelectorAll(selector)]).filter((element) => !apart(element));
    const [dialogSaid, dialogButtons] = modal === undefined && notices.length === 0 ? [undefined, []] : [firstSaid(within), buttonsIn(within)];
    const same = modal === undefined && dialogSaid === said && JSON.stringify(dialogButtons) === JSON.stringify(buttons);
    const dialog = (dialogSaid === undefined && dialogButtons.length === 0) || same
      ? {} : { dialog: { ...(dialogSaid === undefined ? {} : { message: dialogSaid }), buttons: dialogButtons } };
    const shadowed = !deep && said === undefined && buttons.length === 0 &&
      [...document.querySelectorAll("*")].some((element) => element.shadowRoot !== null);
    return { ...(said === undefined ? {} : { message: said }), buttons, ...dialog, ...(shadowed ? { shadowed } : {}) };
  };
  if (found.some((box) => box.empty)) {
    const ways = [];
    for (const element of all(pressed + ', a[href], [role="link" i]')) {
      if (ways.length >= 12) break;
      if (!shows(element)) continue;
      const label = controlText(element);
      if (label.trim() !== "") ways.push(label);
    }
    // A frame whose only boxes are codes picked from checkboxes is told as a page with no box too.
    return { ...result, ...(said === undefined ? {} : { instruction: said }), ways, ...(found.every((box) => box.grid !== undefined) ? told() : {}) };
  }
  return { ...result, ...told() };
}`;

/**
 * Where the scan reads a sign-in in a pop-up the primary tab opened: the one an inspection found
 * (`targetId`), as a build records a step in a pop-up; else the newest still open on one of
 * `origins`, as a replay reads one, or the primary tab where none is. With `opener`, the primary
 * tab is read beside a pop-up too (`ObservedState.opener`).
 */
export interface SignInStatePopup {
  readonly origins: readonly string[];
  readonly targetId?: string | undefined;
  readonly opener?: true | undefined;
}

/** Where a build reads the state of a step in a pop-up: the pop-up its inspection found. */
export const stepPopup = (
  step: { readonly popup?: AutofillPopup | undefined },
  inspection: { readonly popupTargetId?: string | undefined },
): SignInStatePopup | undefined =>
  step.popup === undefined
    ? undefined
    : {
        origins: [step.popup.origin],
        ...(inspection.popupTargetId === undefined ? {} : { targetId: inspection.popupTargetId }),
      };

/**
 * Where a replay of `library` reads the page: in a pop-up on the origin of any state recorded with
 * a pop-up's own look, with the primary tab beside it where a state holds an opener's look
 * (`heldOpener`). None for a library with no state of a pop-up's own look, read on its primary
 * tab alone.
 */
export const statesPopup = (library: SignInStates): SignInStatePopup | undefined => {
  const origins = library.states.flatMap((state) =>
    state.fingerprint.popup === true && state.step.popup !== undefined ? [state.step.popup.origin] : [],
  );
  return origins.length === 0
    ? undefined
    : { origins: [...new Set(origins)], ...(library.states.some(heldOpener) ? { opener: true as const } : {}) };
};

/**
 * Page code binding `shown`: the pop-up the scan reads (`SignInStatePopup`), else the primary tab,
 * and `popupOrigins`, the origins whose frames count in a pop-up besides the sign-in's own.
 */
const shownCode = (popup: SignInStatePopup | undefined) =>
  popup === undefined
    ? "const shown = primary;\nconst popupOrigins = [];"
    : `const popupOrigins = ${JSON.stringify(popup.origins)};
${
  popup.targetId === undefined
    ? `${openPopupsCode("primary", "popupOrigins", "popups")}
const shown = popups.at(-1) ?? primary;`
    : pageCode(popup.targetId, "shown")
}`;

/**
 * One host call over the frames of the primary tab, or of the pop-up it reads (`shownCode`), on
 * the site or a configured sign-in origin, or in a pop-up on its own.
 */
const scanCode = (
  targetId: string,
  siteHost: string,
  authenticationOrigins: readonly string[],
  popup: SignInStatePopup | undefined,
  deep: boolean,
  dismiss: readonly string[],
) =>
  `${primaryPageCode(targetId)}
${shownCode(popup)}
const onSiteHost = ${hostOnSiteSource(siteHost)};
const authenticationOrigins = ${JSON.stringify(authenticationOrigins)};
// A frame's own address, or for an about:blank or about:srcdoc frame, the first one above it with
// a real address.
const frameAddress = (frame) => {
  let scope = frame;
  while (scope !== null && ["about:blank", "about:srcdoc"].includes(scope.url())) scope = scope.parentFrame();
  return scope === null ? "" : scope.url();
};
const signInOrigin = (address) => {
  let url;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  return onSiteHost(url.hostname) || authenticationOrigins.includes(url.origin) ||
    (shown !== primary && popupOrigins.includes(url.origin)) ? url.origin : undefined;
};
const frameShows = async (frame) => {
  for (let scope = frame; scope.parentFrame() !== null; scope = scope.parentFrame())
    if (!(await (await scope.frameElement()).isVisible())) return false;
  return true;
};
const frames = [];
let loading;
for (const frame of shown.frames()) {
  if (frames.length >= 20) break;
  try {
    const origin = signInOrigin(frameAddress(frame));
    if (origin === undefined || !(await frameShows(frame))) continue;
    // Each control the library dismisses a notice by that shows in this frame, at most five a selector.
    const dismissed = [];
    for (const selector of ${JSON.stringify(dismiss)}) {
      const located = frame.locator(selector);
      const count = await located.count().catch(() => 0);
      for (let index = 0; index < Math.min(count, 5); index++) {
        const handle = await located.nth(index).elementHandle({ timeout: 1000 }).catch(() => null);
        if (handle !== null) dismissed.push(handle);
      }
    }
    try {
      const { loading: drawing, ...read } = await frame.evaluate(${scanFrame}, { deep: ${deep}, dismissed });
      if (frame.parentFrame() === null) loading = drawing;
      frames.push({ ...read, origin });
    } finally {
      for (const handle of dismissed) await handle.dispose().catch(() => undefined);
    }
  } catch {
    // A frame the host cannot read, such as one that detaches during the scan, shows nothing.
    continue;
  }
}
return { url: shown.url(), frames, popup: shown !== primary, loading };`;

const ScannedBox = Schema.Struct({
  kind: BoxKind,
  count: Schema.optional(Schema.Int.pipe(Schema.between(2, 12))),
  role: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Array(Schema.String)),
  takes: Schema.optional(BoxTakes),
  empty: Schema.Boolean,
  submit: Schema.Boolean,
});
const Scan = Schema.Struct({
  url: Schema.String,
  popup: Schema.Boolean,
  loading: Schema.optional(Schema.Boolean),
  frames: Schema.Array(
    Schema.Struct({
      origin: Schema.String,
      boxes: Schema.Array(ScannedBox),
      texts: Schema.Array(Schema.String),
      shownTexts: Schema.Array(Schema.String),
      message: Schema.optional(Schema.String),
      buttons: Schema.optional(Schema.Array(Schema.String)),
      instruction: Schema.optional(Schema.String),
      ways: Schema.optional(Schema.Array(Schema.String)),
      dialog: Schema.optional(
        Schema.Struct({ message: Schema.optional(Schema.String), buttons: Schema.Array(Schema.String) }),
      ),
      shadowed: Schema.optional(Schema.Boolean),
    }),
  ),
});

interface ObserveInput {
  readonly page: AutofillPage;
  readonly siteOrigin: string;
  readonly authenticationOrigins: readonly string[];
  readonly workspace?: { readonly parent: string } | undefined;
  readonly identifiers?: readonly string[] | undefined;
  readonly popup?: SignInStatePopup | undefined;
  readonly dismiss?: readonly string[] | undefined;
}

/**
 * Reads the page as a sign-in state (see `scanFrame`), on the primary tab, or in a pop-up it opened
 * (`SignInStatePopup`), whose look is marked `popup`, with the primary tab read beside it by a
 * second call where `opener` asks. A frame or the top page on a workspace host of the tool's
 * relation, other than the site's own origin, reads as `workspace`. A word of any text that is one
 * of the sign-in's own `identifiers`, or an address's part before "@", is masked as a name is.
 * Undefined when the page could not be read, or its top page is no web page.
 *
 * A page with no empty box that shows a modal dialog over it reads as that dialog, its heading as
 * the message and its buttons, and one with a notice that holds a control of `dismiss`, a library's
 * steps' own, reads apart from it; either keeps the page as read whole as its instruction and ways,
 * where a look with no box keeps neither otherwise, so a look read before compares with it
 * (`sameFingerprint`). A page whose only boxes are codes picked from checkboxes keeps the page as a
 * look with no box reads it as its instruction and ways alike; on a page with a box that takes
 * typing they never count. A page that reads as nothing at all, no box, message or button, is read
 * again through its open shadow roots (`deep`), as a page whose sign-in form sits in web components
 * shows nothing to a read of its document alone: no look ever read so is stored or matched.
 */
export const observeSignInState = (input: ObserveInput): Effect.Effect<ObservedState | undefined> =>
  input.popup?.opener !== true
    ? observePage(input)
    : observePage(input).pipe(
        Effect.flatMap((observed) =>
          observed?.fingerprint.popup !== true
            ? Effect.succeed(observed)
            : observePage({ ...input, popup: undefined }).pipe(
                Effect.map((opener) =>
                  opener === undefined
                    ? observed
                    : { ...observed, fingerprint: withOpenerLook(observed.fingerprint, opener.fingerprint), opener },
                ),
              ),
        ),
      );

const observePage = (input: ObserveInput): Effect.Effect<ObservedState | undefined> => {
  const scan = (deep: boolean) =>
    input.page
      .execute(
        scanCode(
          input.page.targetId,
          siteDomain(input.siteOrigin) ?? URL.parse(input.siteOrigin)?.hostname ?? "",
          input.authenticationOrigins,
          input.popup,
          deep,
          [...new Set(input.dismiss ?? [])].slice(0, 8),
        ),
        15,
      )
      .pipe(Effect.flatMap(Schema.decodeUnknown(Scan)));
  return scan(false).pipe(
    Effect.flatMap((light) => {
      const read = readingOf(input, light);
      return read !== undefined && blankFingerprint(read.fingerprint) && light.frames.some((frame) => frame.shadowed === true)
        ? Effect.map(scan(true), (deep) => readingOf(input, deep))
        : Effect.succeed(read);
    }),
    Effect.orElseSucceed(() => undefined),
  );
};

/** The page as `scanFrame` read it in each frame, as a state (`observeSignInState`). */
const readingOf = (
  input: {
    readonly siteOrigin: string;
    readonly workspace?: { readonly parent: string } | undefined;
    readonly identifiers?: readonly string[] | undefined;
  },
  scan: typeof Scan.Type,
): ObservedState | undefined => {
  const top = URL.parse(scan.url)?.origin;
  if (top === undefined || top === "null") return undefined;
  const { workspace, siteOrigin } = input;
  const logins = (input.identifiers ?? [])
    .flatMap((identifier) => {
      const login = identifier.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").trim().toLowerCase();
      return [login, login.split("@")[0] ?? login];
    })
    .filter((login) => login.length >= 3);
  const frames = scan.frames.slice(0, 20);
  const named = (origin: string) =>
    workspace !== undefined && origin !== siteOrigin && workspaceHost(siteOrigin, workspace.parent, origin)
      ? "workspace"
      : origin;
  // A code picked from named checkboxes counts on a page that shows no box that takes typing.
  const picked = (box: (typeof frames)[number]["boxes"][number]) => box.kind === "code" && box.role === "checkbox";
  const typed = frames.some((frame) => frame.boxes.some((box) => !picked(box)));
  const kept = (frame: (typeof frames)[number]) => frame.boxes.slice(0, 200).filter((box) => !typed || !picked(box));
  const boxes = frames.flatMap((frame) => kept(frame).map((box) => ({ frame: named(frame.origin), ...box })));
  const written = (box: (typeof boxes)[number]): StateBox => {
    const label = (box.labels ?? [])
      .slice(0, 12)
      .map((text) => (/^[0-9]{1,2}$/u.test(text.trim()) ? text.trim() : normalized(text, 200, logins)))
      .filter((text) => text !== "")
      .join(" ")
      .slice(0, 200);
    return {
      frame: box.frame,
      kind: box.kind,
      ...(box.count === undefined ? {} : { count: box.count }),
      ...(box.role !== undefined && /^[a-z]{1,20}$/u.test(box.role) ? { role: box.role } : {}),
      ...(label === "" ? {} : { label }),
      ...(box.takes === undefined ? {} : { takes: box.takes }),
    };
  };
  // At most the 24 empty boxes a `StateFingerprint` holds, so a long form, such as an account
  // page's, still reads as a state a library can keep.
  const empty = boxes.filter((box) => box.empty).slice(0, 24);
  // A page whose only boxes are codes picked from checkboxes keeps the page as a look with no box
  // reads it as its instruction and ways, so a look read before such codes were read compares with
  // it (`sameFingerprint`).
  const pickedOnly = empty.length > 0 && empty.every(picked);
  const told =
    empty.length > 0 && !pickedOnly
      ? undefined
      : frames.find((frame) => frame.message !== undefined || (frame.buttons ?? []).length > 0);
  const pressed = (labels: readonly string[]) =>
    labels
      .slice(0, 8)
      .map((label) => normalized(label, 120, logins))
      .filter((label) => label !== "");
  const buttons = pressed(told?.buttons ?? []);
  const message = told?.message === undefined ? undefined : normalized(told.message, 200, logins);
  // A dialog shown over a page with no box is the look, the page behind it its instruction and ways.
  const dialogMessage = told?.dialog?.message === undefined ? undefined : normalized(told.dialog.message, 200, logins);
  const dialogButtons = pressed(told?.dialog?.buttons ?? []);
  const dialog = !pickedOnly && told !== undefined && (dialogMessage !== undefined || dialogButtons.length > 0);
  // A page with boxes is told beside them by the frame its first empty box sits in.
  const shown = empty.length > 0 && !pickedOnly ? frames.find((frame) => kept(frame).some((box) => box.empty)) : undefined;
  const instruction = shown?.instruction === undefined ? "" : normalized(shown.instruction, 200, logins);
  const ways = [...new Set((shown?.ways ?? []).slice(0, 12).map((label) => normalized(label, 120, logins)))];
  const textsOf = (texts: readonly string[]) =>
    [...new Set(texts.slice(0, 40).map((text) => normalized(text, 200, logins)))]
      .filter((text) => text.length >= 2)
      .slice(0, 40);
  const pageHeading = (dialog ? told?.dialog?.message : told?.message) ?? "";
  const pageButtons = (dialog ? told?.dialog?.buttons : told?.buttons) ?? [];
  const noBoxKind =
    boxes.length !== 0
      ? undefined
      : /\b(?:choose|select|pick) (?:an? |your |another )?(?:account|sign.in (?:method|option))\b/iu.test(pageHeading)
        ? "no_box_chooser"
        : /\b(?:consent|permission|terms|access)\b/iu.test(pageHeading) &&
            pageButtons.some((button) => /^(?:allow|agree|accept|authorize|grant access)\b/iu.test(button.trim()))
          ? "no_box_consent"
          : undefined;
  const observed = {
    loading: scan.loading,
    noBoxKind,
    fingerprint: fingerprintOf({
      top: named(top),
      ...(scan.popup ? { popup: true } : {}),
      boxes: empty.map(written),
      submit: empty.some((box) => box.submit),
      ...(pickedOnly
        ? { ...(message === undefined ? {} : { instruction: message }), ...(told === undefined ? {} : { ways: buttons }) }
        : dialog
        ? {
            ...(dialogMessage === undefined ? {} : { message: dialogMessage }),
            buttons: dialogButtons,
            ...(message === undefined ? {} : { instruction: message }),
            ways: buttons,
          }
        : {
            ...(message === undefined ? {} : { message }),
            ...(told === undefined ? {} : { buttons }),
            ...(instruction === "" ? {} : { instruction }),
            ...(shown === undefined ? {} : { ways: ways.filter((label) => label !== "") }),
          }),
    }),
    boxes: boxes.map((box) => ({ ...written(box), empty: box.empty, submit: box.submit })),
    texts: textsOf(frames.flatMap((frame) => frame.texts)),
    shownTexts: textsOf(frames.flatMap((frame) => frame.shownTexts)),
  } satisfies ObservedState;
  return { ...observed, screenKind: observedScreenKind(observed) };
};
