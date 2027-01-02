import { Schema } from "effect";
import { consentBanners, consentControls, consentCovers } from "../browser/consent-banners.js";
import { formControlsCode } from "../browser/form-controls.js";
import { accessibleNames } from "./accessible-name.js";
import {
  digitNames,
  maximumCodeBoxes,
  phoneSlots,
  type AutofillPopup,
  type DateOfBirthFormat,
} from "./autofill-contracts.js";
import {
  codeInputInLayoutCode,
  elementReadMs,
  frameCrossing,
  locateCode,
  ownFormCode,
  questionTextCode,
} from "./autofill-locate-code.js";
import { clipCode, controlNamingCode } from "./control-naming-code.js";
import { pageCode, primaryPageCode } from "../runtime/host-execute.js";
import { hostOnSiteSource, siteDomain } from "../runtime/same-site.js";
import { submissionGuardCode } from "./autofill-submission-guard.js";
import { holdsFocusCode } from "./field-focus-code.js";
import {
  alertSelector,
  pageAlertsLimit,
  pageControlsCode,
  passedAlertsLimit,
  seenByPerson,
  styledAsNotice,
} from "./page-controls.js";
import { passedUnmarkedLimit, passedUnmarkedTextLimit, watchPassingText } from "./passing-text.js";

/**
 * Page code: where each code field sits among its screen's one-character boxes, as
 * `Described.codeBox` says, else null. A box is a visible, enabled, editable text input that takes
 * one character:
 * - by its `maxlength` of 1, among the like boxes of its screen, the field's form, or its document
 *   or shadow root outside one;
 * - or, with no `maxlength` limit, by the page's own script, as many one-time-code widgets limit
 *   their boxes, when the step names two or more code fields: among the visible, enabled, editable
 *   text inputs that are children of its parent element, when those are two to
 *   `maximumCodeBoxes`, all of its type and none with a `maxlength` limit. A field that is the only
 *   such input in its parent counts one level up instead, among its parent and the parent's
 *   siblings, when each of them holds one such input as its only element. Elements that show no
 *   box, such as a hidden input, a style element or a message not shown, count at neither level.
 *   When the step's boxes found so disagree on how many there are, or two take one place, as boxes
 *   split between two containers do, none of them is a box.
 * A field that is no box, or a screen with fewer than two, has none. Attributes only, never a value.
 * When the step names one code field and it is the first box of such a row by its `maxlength`, as
 * a code screen the recipe never recorded may show, `codeBoxRow` names each other box of that same
 * row, in order, by a selector that matches it alone in its document or shadow root (`nameOfCode`):
 * its id, else its name, else its `aria-label`. A row with a box none of those name alone, or with
 * more than `maximumCodeBoxes` boxes, has none. A step that names one code field also has that
 * field, then each other box of such a row, named for a library to keep (`keptCodeBoxes`), so a
 * code screen found by attributes alone can be kept as a recorded screen.
 */
/**
 * The slots whose field must hold nothing at all before the host types into it: a secret that may
 * hold symbols alone, so any remnant may be part of one.
 */
const strictSlots: ReadonlySet<string> = new Set(["password", "private_answer"]);

/**
 * Page code: the row of one-character boxes a box sits in, by the rule `codeBoxesCode` gives, else
 * null: its boxes in page order and how they take one character (`limit`), by their `maxlength` of 1
 * (`maxlength`), or by the page's own script (`script`) only where `script` says to look for one,
 * among at most `mostBoxes`. A row by its `maxlength` may hold fewer than two boxes, or more than
 * `mostBoxes`; with `off`, it holds the boxes the page switched off too, as a page that switches
 * each box on once the one before it holds a digit, which a fill waits for (`untrustedTarget`).
 */
export const codeRowCode = `(element, script, mostBoxes, off = false) => {
  const textTypes = ["", "text", "tel", "number", "password", "search"];
  const shown = (node) => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && node.checkVisibility({ visibilityProperty: true });
  };
  const shownChildren = (node) => Array.from(node.children).filter(shown);
  const editable = (control, switchedOff = false) => {
    if (control.tagName !== "INPUT") return false;
    if (!textTypes.includes((control.getAttribute("type") ?? "").toLowerCase())) return false;
    if ((control.disabled && !switchedOff) || control.readOnly) return false;
    return shown(control);
  };
  if (!editable(element)) return null;
  if (element.maxLength === 1) {
    const screen = element.form ?? element.getRootNode();
    const boxes = Array.from(screen.querySelectorAll("input")).filter((control) => editable(control, off) && control.maxLength === 1);
    return { boxes, limit: "maxlength" };
  }
  if (element.maxLength >= 0 || !script || element.parentNode === null) return null;
  let boxes = Array.from(element.parentNode.children).filter((control) => editable(control));
  const wrapper = element.parentElement;
  if (boxes.length === 1 && wrapper?.parentNode) {
    boxes = shownChildren(wrapper.parentNode).map((child) => {
      const held = shownChildren(child);
      return held.length === 1 ? held[0] : null;
    });
    if (!boxes.every((control) => control !== null && editable(control))) return null;
  }
  if (boxes.length > mostBoxes || boxes.some((control) => control.maxLength >= 0 || control.type !== element.type))
    return null;
  return { boxes, limit: "script" };
}`;

/**
 * Page code: a selector that matches `control` alone in its document or shadow root, else null: by
 * its id, else its name, else its `aria-label`. With `kept`, for a screen a library keeps, by its
 * name, else its `aria-label`, else an id with no digit in it, since a page that makes up an id on
 * each load, such as `input67` or `ember45`, gives it one.
 */
const nameOfCode = `(control, kept) => {
  const root = control.getRootNode();
  for (const attribute of kept ? ["name", "aria-label", "id"] : ["id", "name", "aria-label"]) {
    const value = control.getAttribute(attribute);
    if (!value || (kept && attribute === "id" && /[0-9]/.test(value))) continue;
    const selector = "input[" + attribute + '="' + CSS.escape(value) + '"]';
    const matches = root.querySelectorAll(selector);
    if (matches.length === 1 && matches[0] === control) return selector;
  }
  return null;
}`;

const codeBoxesCode = String.raw`const codeBoxes = [];
const codeFields = codeSlots.filter(Boolean).length;
for (const [index, field] of fields.entries()) {
  if (!codeSlots[index]) {
    codeBoxes.push(null);
    continue;
  }
  const codeBox = await field.locator.evaluate((element, [codeFields, mostBoxes]) => {
    const nameOf = ${nameOfCode};
    const row = (${codeRowCode})(element, codeFields >= 2, mostBoxes);
    const at = row === null ? -1 : row.boxes.indexOf(element);
    if (row === null || row.boxes.length < 2 || at < 0) return null;
    const digitsOnly = row.boxes.every((box) =>
      box.inputMode.toLowerCase() === "numeric" ||
      box.type === "number" ||
      /^\^?(?:\\d|\[0-9\])(?:[*+?]|\{\d+\})?\$?$/.test(box.getAttribute("pattern") ?? ""),
    );
    const found = { box: at + 1, of: row.boxes.length, limit: row.limit, digitsOnly };
    if (row.limit === "script" || codeFields !== 1 || found.box !== 1 || row.boxes.length > mostBoxes) return found;
    const rest = row.boxes.slice(1);
    return { ...found, rest: rest.map((box) => nameOf(box, false)), kept: rest.map((box) => nameOf(box, true)) };
  }, [codeFields, ${maximumCodeBoxes}], { timeout: ${elementReadMs} }).catch(() => null);
  codeBoxes.push(codeBox);
}
const row = codeBoxes.find((codeBox) => codeBox?.rest !== undefined);
const codeBoxRow = row === undefined || row.rest.includes(null) ? undefined : row.rest;
const scriptBoxes = codeBoxes.filter((codeBox) => codeBox?.limit === "script");
const scriptAgree =
  new Set(scriptBoxes.map(({ box }) => box)).size === scriptBoxes.length &&
  new Set(scriptBoxes.map(({ of }) => of)).size <= 1;
for (const [index, codeBox] of codeBoxes.entries())
  codeBoxes[index] =
    codeBox === null || (codeBox.limit === "script" && !scriptAgree)
      ? null
      : { box: codeBox.box, of: codeBox.of, ...(codeBox.digitsOnly ? { digitsOnly: true } : {}) };
const keptName =
  codeFields === 1
    ? await fields[codeSlots.indexOf(true)].locator.evaluate(${nameOfCode}, true, { timeout: ${elementReadMs} }).catch(() => null)
    : null;
const keptCodeBoxes =
  keptName === null || (row?.kept ?? []).includes(null) ? undefined : [keptName, ...(row?.kept ?? [])];`;

/**
 * Page code: the named checkboxes a code field holds when it takes no typing, as a screen that has
 * the code picked from checkboxes drawn as digits and pictures does: each checkbox inside it that
 * the accessibility tree shows and that is enabled, with its accessible name (`accessibleNames`),
 * trimmed, in page order. Null unless it holds 2 to 30 of them, each named by one digit or one word
 * of up to 30 letters, which a code can name (`choicePicks`), no two by one name, case aside, or by
 * a digit and its word, which no code could tell apart, and no text field. Names only, never a
 * state; `choices` are the elements the choose call clicks.
 */
export const choicesCode = `(element) => {
  if (element.matches(":read-write, select") || element.querySelector(":read-write, select") !== null) return null;
  const name = (${String(accessibleNames)})();
  const choices = Array.from(element.querySelectorAll('input[type="checkbox"], [role="checkbox"]')).filter(
    (choice) =>
      choice.checkVisibility({ visibilityProperty: true }) &&
      choice.closest('[aria-hidden="true"]') === null &&
      !choice.matches(":disabled") &&
      choice.closest('[aria-disabled="true"]') === null,
  );
  const names = choices.map((choice) => name(choice).trim());
  const digits = ${JSON.stringify(digitNames)};
  const keys = names.map((each) => {
    const key = each.normalize("NFKC").toLowerCase();
    return digits.includes(key) ? String(digits.indexOf(key)) : key;
  });
  return choices.length >= 2 &&
    choices.length <= 30 &&
    keys.every((key) => /^(?:[0-9]|[\\p{L}\\p{M}]{1,30})$/u.test(key)) &&
    new Set(keys).size === keys.length
    ? { choices, names }
    : null;
}`;

/**
 * Page code: the checkboxes in a code field named as one of `choices`, by their accessible names
 * (`accessibleNames`), trimmed, however the page shows them: hidden, disabled or covered too. A box
 * named as no choice, such as one to remember the device, is never among them.
 */
const choiceBoxesCode = `(element, choices) => {
  const name = (${String(accessibleNames)})();
  return Array.from(element.querySelectorAll('input[type="checkbox"], [role="checkbox"]')).filter((box) => choices.includes(name(box).trim()));
}`;

/**
 * Page code: each code field that takes no typing, read for the named choices its code is picked
 * from (`choicesCode`): their names, else null, and its target marked `choices` when it has them.
 */
const codeChoicesCode = `const codeChoices = [];
for (const [index, field] of fields.entries()) {
  const names = codeSlots[index] && !field.target.editable
    ? await field.locator.evaluate((element) => (${choicesCode})(element)?.names ?? null, undefined, { timeout: ${elementReadMs} }).catch(() => null)
    : null;
  if (names !== null) field.target.choices = true;
  codeChoices.push(names);
}`;

/**
 * Page code: what the host reads of a field a phone number may go into (`PhoneFieldRead`), before
 * anything is typed, else null for no text input. Attributes only, never a value: its `type`,
 * `inputmode` and `autocomplete`, lower case and trimmed; its `pattern` as written, or null over
 * 256 characters; its `maxLength` when it sets one; and `picker`, the separate country calling
 * code picker nearest it in its form (`ownFormCode`), or, for a field in no form, within its
 * grandparent element: a native select whose `autocomplete` names `tel-country-code`, or with two
 * or more of its first 400 options showing a calling code (`+44`) in their text or value, found in
 * the field's closest ancestor that holds one. The picker's `code` is the calling code its chosen
 * option shows, digits only, else null. A custom picker drawn without a select is none.
 */
const phoneFieldCode = String.raw`(element) => {
  if (!(element instanceof HTMLInputElement)) return null;
  const attribute = (name) => element.getAttribute(name)?.trim().toLowerCase().slice(0, 64) ?? null;
  const pattern = element.getAttribute("pattern");
  const ownForm = ${ownFormCode};
  const scope = ownForm(element) ?? element.parentElement?.parentElement ?? element.parentElement ?? element.getRootNode();
  const codeOf = (text) => /\+\s?([0-9]{1,4})(?![0-9])/.exec(text ?? "")?.[1] ?? null;
  const shown = (option) => codeOf(option.text) ?? codeOf(option.value);
  const isPicker = (select) =>
    (select.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/).includes("tel-country-code") ||
    Array.from(select.options).slice(0, 400).filter((option) => shown(option) !== null).length >= 2;
  const nearest = (node) => Array.from(node.querySelectorAll("select")).find(isPicker);
  let picker;
  for (let node = element.parentElement; node !== null && scope.contains(node) && picker === undefined; node = node.parentElement)
    picker = nearest(node);
  picker ??= nearest(scope);
  const chosen = picker?.selectedOptions[0];
  return {
    type: attribute("type"),
    inputmode: attribute("inputmode"),
    autocomplete: attribute("autocomplete"),
    pattern: pattern === null || pattern.length > 256 ? null : pattern,
    maxLength: element.maxLength >= 0 ? element.maxLength : null,
    picker: picker === undefined ? null : { code: chosen === undefined ? null : shown(chosen) },
  };
}`;

/**
 * Whether a phone number may go into a step's field: its slot is `phone`, or `username`, as a
 * login whose username is its phone number types it, or it accepts a phone.
 */
const takesPhone = (field: {
  readonly slot?: string | undefined;
  readonly accepts?: readonly string[] | undefined;
}) => field.slot === "phone" || field.slot === "username" || field.accepts?.includes("phone") === true;

/**
 * Page code: `phoneFields`, each field's `phoneFieldCode` read where `phoneReads` says a phone
 * number may go into it, else null. A read that fails is null, so the host types the number as
 * it would without it.
 */
const phoneFieldsCode = (phoneReads: readonly boolean[]) => `const phoneReads = ${JSON.stringify(phoneReads)};
const phoneFields = [];
for (const [index, field] of fields.entries())
  phoneFields.push(
    phoneReads[index]
      ? await field.locator.evaluate(${phoneFieldCode}, undefined, { timeout: ${elementReadMs} }).catch(() => null)
      : null,
  );
`;

/**
 * Page code: `requiredLeft`, each control a card form requires that the step names none of, for a
 * host that refuses a card form it can't fill whole (`runCardFill`'s `unfillableCheck`). The card
 * form is the form field `at` belongs to (`ownFormCode`), else, for a field in no form, its whole
 * document when that is a frame of its own, as a payment frame is; a field in no form on the tab's
 * top document has none. Every control is read once, and one counts when it takes text (an input
 * of a typing kind, a select or a text area), is required (`required` or `aria-required="true"`),
 * is seen, takes input and holds nothing. At most twenty, never a value: each named by the first of
 * its label, ARIA label, placeholder, autocomplete and name whose words hold no run of four digits
 * and no address, with its `autocomplete`, lower case and trimmed, and a selector for it alone in
 * its document, by an id or name of at most 100 characters, else null. A check that fails names
 * none, so the fill goes on as without it.
 */
const requiredLeftCode = (at: number) => `const requiredLeft = await (async () => {
  const anchor = foundFields[${at}];
  if (anchor === undefined || !anchor.handle) return [];
  const named = foundFields.filter((found) => found.frame === anchor.frame && found.handle).map((found) => found.handle);
  const boxes = await anchor.locator.evaluate((element, named) => {
    const ownForm = ${ownFormCode};
    const form = ownForm(element);
    const controls =
      form !== null
        ? Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(form))
        : window.top !== window
          ? Array.from(document.querySelectorAll("input, select, textarea"))
          : [];
    const untyped = ["hidden", "checkbox", "radio", "submit", "button", "reset", "image", "file", "range", "color"];
    ${controlNamingCode}
    // Whether anyone sees the control: shown with some opacity, some size and on the page, never
    // clipped to nothing, by its own clip or an ancestor's overflow, nor under an aria-hidden
    // ancestor. A 1px control counts.
    const seen = (control) => {
      if (!control.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      if (control.closest('[aria-hidden="true"]') !== null) return false;
      const box = control.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      if (box.right + scrollX <= 0 || box.bottom + scrollY <= 0) return false;
      for (let node = control; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (/^rect\\(0px,? 0px,? 0px,? 0px\\)$/.test(style.clip) || /^inset\\((50|100)%\\)$/.test(style.clipPath)) return false;
        if (node === control || ![style.overflowX, style.overflowY].some((overflow) => overflow === "hidden" || overflow === "clip")) continue;
        const clipping = node.getBoundingClientRect();
        if (Math.min(box.right, clipping.right) <= Math.max(box.left, clipping.left)) return false;
        if (Math.min(box.bottom, clipping.bottom) <= Math.max(box.top, clipping.top)) return false;
      }
      return true;
    };
    // A label is page text: words holding a run of four digits, as a card's last four, or an
    // address are never named.
    const nameable = (word) => typeof word === "string" && word.trim() !== "" && !/\\d{4}|@/.test(word);
    const attribute = (control, name) => control.getAttribute(name)?.trim().toLowerCase().slice(0, 64) ?? null;
    const alone = (selector) => document.querySelectorAll(selector).length === 1 ? selector : null;
    const selectorOf = (control) => {
      const id = control.getAttribute("id");
      const name = control.getAttribute("name");
      return (id && id.length <= 100 ? alone("#" + CSS.escape(id)) : null) ??
        (name && name.length <= 100 ? alone(control.tagName.toLowerCase() + '[name="' + CSS.escape(name) + '"]') : null);
    };
    const left = [];
    for (const control of controls) {
      if (named.includes(control)) continue;
      const takesText =
        control instanceof HTMLInputElement
          ? !untyped.includes(control.type)
          : control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement;
      if (!takesText || !(control.required || control.getAttribute("aria-required") === "true")) continue;
      if (control.matches(":disabled") || control.closest("[inert]") !== null || control.readOnly === true) continue;
      if (!seen(control)) continue;
      // Only whether it holds a value leaves the page, never the value.
      if (control.value !== "") continue;
      const naming = controlNaming(control);
      left.push({
        words:
          [naming.label, naming.ariaLabel, naming.placeholder, naming.autocomplete, naming.name].find(nameable) ??
          control.tagName.toLowerCase(),
        autocomplete: attribute(control, "autocomplete"),
        selector: selectorOf(control),
      });
    }
    return left.slice(0, 20);
  }, named, { timeout: ${elementReadMs} }).catch(() => []);
  return boxes.map((box) => ({ ...box, words: clip(box.words) ?? "(unlabelled field)" }));
})();
`;

/**
 * Page code: the step's controls and visible native and ARIA actions, for the host and Guardian.
 * The page keeps the controls as found, with every form destination as found, under `observed`.
 * With `hostFillChecked`, it also answers the first field `hostFillSelectorsCode` found unsupported,
 * and with `requiredLeftOf`, the controls the card form requires that the step names none of, read
 * in field `requiredLeftOf`'s form (`requiredLeftCode`).
 */
const inspectCode = (
  hostFillChecked: boolean,
  phoneReads: readonly boolean[],
  requiredLeftOf?: number,
) => `${requiredLeftOf === undefined ? "" : requiredLeftCode(requiredLeftOf)}await keep(observed, {
  questions: fields.map(({ described }) => described.questionText ?? null),
  targets: { fields: fields.map(({ target }) => target), submit: submit === null ? null : submit.target },
  destinations: [submit, ...fields].flatMap((found) => found?.destinations ?? []),
});
const buttons = [];
for (const frame of primary.frames()) {
  const candidates = frame.locator('button, input[type="submit"], input[type="button"], input[type="image"], a, [role~="button"], [role~="link"], [role~="menuitem"], [role~="radio"]');
  const read = [];
  try {
    const count = Math.min(await candidates.count(), 50);
    for (let index = 0; index < count && buttons.length + read.length < 20; index++) {
      const candidate = candidates.nth(index);
      if (!(await candidate.isVisible())) continue;
      const words = clip(await candidate.evaluate((element) => element.getAttribute("aria-label") ?? (element instanceof HTMLInputElement ? (element.type === "image" ? element.alt : element.value) : element.textContent), undefined, { timeout: ${elementReadMs} }));
      read.push(words ?? "(unlabelled button)");
    }
  } catch (error) {
    // A frame the page took away mid-read is skipped with its buttons.
    if (frame.isDetached()) continue;
    throw error;
  }
  buttons.push(...read);
}
${codeBoxesCode}
${phoneFieldsCode(phoneReads)}return {
  fields: fields.map(({ target, described }, index) => ({
    target,
    described: {
      ...described,
      ...(codeBoxes[index] === null ? {} : { codeBox: codeBoxes[index] }),
      ...(codeChoices[index] === null ? {} : { codeChoices: codeChoices[index] }),
    },
  })),
  submit: submit === null ? null : { target: submit.target, described: submit.described },
  located,
  buttons,
  ...(submitKey === null || submit === null ? {} : { keySubmit: { submitControls: submit.submitControls, ...othersFilled(submit) } }),
  ...(popupTargetId === undefined ? {} : { popupTargetId }),
  ...(codeBoxRow === undefined ? {} : { codeBoxRow }),
  ...(keptCodeBoxes === undefined ? {} : { keptCodeBoxes }),
  ...(phoneFields.every((read) => read === null) ? {} : { phoneFields }),${hostFillChecked ? "\n  ...(hostFillUnsupported === undefined ? {} : { hostFillUnsupported })," : ""}${requiredLeftOf === undefined ? "" : "\n  ...(requiredLeft.length === 0 ? {} : { requiredLeft }),"}
  url: primary.url(),
  document: await documentStart(),
};`;

/**
 * One call of a step's fill, after its inspection. None carries a value but a date's and the
 * selected choices of a sign-in code picked from named choices: the host
 * types every other value itself over its own DevTools socket, into the field `focus` left focused. `check` names the field the host typed just before, which must now hold
 * something, so typing that went to another element never leads to a click.
 * - `focus`: empties the field when it holds something and focuses it, or clicks it with the
 *   pointer as the first box of a row the host types through it (`row`), then reads that the field
 *   itself holds the focus, inside a shadow root too (`holdsFocusCode`), and names the tag of the
 *   element that holds it otherwise. A field that takes no typing, as a code box the page has not
 *   switched on yet, it neither empties nor focuses, and says so (`editable: false`). Nor does it
 *   touch the box an earlier screen of the sign-in typed this same value into while that box still
 *   holds something (`kept`).
 * - `date`: fills a date of birth with the authoring library's `fillDate`, which needs the page's
 *   own options, so this call's code holds the date (`iso`).
 * - `choose`: ticks the checkboxes a sign-in code names among the named checkboxes of its field
 *   (`choicesCode`) and unticks the rest, so this call's code holds those choices' names (`names`).
 * - `option`: lists a native select's options, or chooses the one at a place in that list
 *   (`optionCode`), so this call's code holds that place and never the value the host matched.
 * - `untick`: unticks the checkboxes of a field that has a code picked from them, over a step that
 *   holds that field alone (`choiceBoxesCode`).
 * - `dismiss`: clicks a covering notice's own control (`dismissCode`).
 * - `submit`: first reads whether the page sent what was typed itself (`pageSentCode`). Otherwise
 *   it guards the submission as it fires (`submissionGuardCode`, under the host's
 *   `guardKey` and armed for `guardCall`, with every form action and link destination as the
 *   step's inspection found them, which the page kept under `inspection`, the submission's method
 *   as judged, and how each field's secret is found by value, if it is one), reads the page's
 *   alert text when the host counts new alerts (`alertsBefore`), clicks the submit (or, for a step
 *   with a submit key, presses that key in its last field, which stands as the submit, and for a
 *   method chosen from a native select, chooses the step's `option` there), clicks the
 *   submit's centre with the mouse when the element there is the site's own control over the
 *   submit with its name (`clickLayerCode`), on a click another element caught or first when the
 *   step says to (`submitVia`), or presses Enter on the submit itself once focus landed on it, when
 *   another element caught a click the host may press past (`pressCovered`) or the step says to
 *   (`submitVia`), or clicks the submit by script when a consent platform's banner alone caught the
 *   click (`clickBehindConsent`), waits for the page to settle and reads its controls (`pageControlsCode`), with how many of their alerts did not show
 *   before the click (`newAlerts`) and which showed only while the page settled
 *   (`passedAlerts`, and `passedUnmarked` for text nothing marks as an alert) when it read them, and,
 *   for a submit key, whether a request
 *   other than a navigation left the page from the press until it settled (`requestSent`). A
 *   disabled or inert submit it never clicks: it says so and does nothing, and the host calls
 *   again while the page may still enable it.
 */
export type AutofillFillCall =
  | {
      /**
       * Clicks the step's `dismiss`, a covering notice's own close, reject or accept control, when it shows
       * (`dismissCode`): never one of the step's controls, one that holds or shares a form with
       * them, one that submits a form, or a link to another page. A control of a notice that
       * covers one of the step's controls may share their form or submit one: its click's
       * submission is cancelled.
       */
      readonly kind: "dismiss";
      readonly selector: string;
    }
  | {
      readonly kind: "focus";
      readonly index: number;
      readonly bindingKey: string;
      /**
       * The step's code boxes, by field index, on the focus call of the row's first box: each one
       * that holds something, as a refused code's digits may, is emptied first, last box first,
       * with no focus and no key, so the page's own focus rules see an empty row before the host
       * types the fresh code.
       */
      readonly emptyBoxes?: readonly number[];
      /**
       * The rest of a row of code boxes the host types through this, its first box: each box's
       * field index and the key its binding goes under. The call clicks the field with the
       * pointer, as a person does, where it would focus it, and once the field holds the focus
       * binds each of these boxes too, holding the focus or not, so the host can type each key of
       * the code into its own box as the page moves the focus on.
       */
      readonly row?: readonly { readonly index: number; readonly bindingKey: string }[];
      /**
       * Once the field takes the focus, the call leaves this mark on it in its isolated world,
       * never as an attribute, holding the field's document: the sign-in's record of the box.
       */
      readonly mark?: string;
      /**
       * The mark an earlier screen's focus call left on the box the host typed this same value
       * into: when the field is that node, in that document, and still holds something, the call
       * neither empties nor focuses it and answers `kept`. Lengths only, never a value.
       */
      readonly kept?: string;
    }
  | {
      readonly kind: "date";
      readonly index: number;
      readonly iso: string;
      readonly format: DateOfBirthFormat;
    }
  | {
      /**
       * Picks a code from the named checkboxes a code field holds (`choicesCode`): `names`, the
       * choices the code names, in its order. This call's code holds them, as a date's call holds
       * its date, and nothing else of the code.
       */
      readonly kind: "choose";
      readonly index: number;
      readonly names: readonly string[];
    }
  | {
      /**
       * A native select whose option the host picks (`OptionPick`): with no `at`, lists the
       * select's options as the page holds them, each one's value and label and whether a person
       * could choose it, the place of the one chosen, and a digest of them all, and changes
       * nothing; for anything but an enabled select of one choice it lists none. With `at`, only
       * while the options' digest is still `digest`, it chooses the option at that place with the
       * browser's own select action, which fires the page's input and change handlers, unless it
       * is chosen already, waits `optionSettleMs` for the page's handlers, and reads whether the
       * option chosen then has that one's value and label (`chosen`) or not (`reverted`). Options
       * that changed since the listing it leaves as they are, and answers them listed again
       * (`changed`); a select it can no longer choose in, or an option a person can't choose, it
       * leaves as well (`unselectable`). A select action that threw may have changed the page
       * (`failed`). Only the page's own options leave the page.
       */
      readonly kind: "option";
      readonly index: number;
      readonly at?: number;
      readonly digest?: string;
    }
  | {
      /**
       * Unticks the checkboxes named as one of `choices`, every name the inspection read, of the
       * code field at `index` in the step's judgment, which the call's step holds alone, with no
       * submit: it acts only while that field is as judged.
       */
      readonly kind: "untick";
      readonly index: number;
      readonly choices: readonly string[];
    }
  | {
      readonly kind: "submit";
      readonly settleMs: number;
      readonly guardKey: string;
      readonly guardCall: string;
      /** The id the page keeps the step's inspection under. */
      readonly inspection: string | undefined;
      /**
       * Once something was typed before the inspection, the configured origins, whose own scheme
       * and host alone still exempt a secret in place of what the inspection found; else null.
       */
      readonly exempt: readonly string[] | null;
      readonly secretMatch: readonly ("within" | "token" | null)[];
      /** The submit as judged: whether it submits a form at all, and by GET. */
      readonly submitInForm: boolean;
      readonly submitGet: boolean;
      /** Whether each field's own form was judged to submit by GET. */
      readonly fieldGet: readonly boolean[];
      /**
       * A sign-in step's submit: its guard lets a submission to a script that does nothing
       * (`javascript:`, `javascript:void(0)`, `javascript:;`) or to one of the React toolkit's
       * placeholders, which only throw, fire by GET, since navigating there puts no entry in an
       * address and sends nothing.
       */
      readonly scriptSubmit?: true;
      /** Only look: a call that finds the step's fields clicks nothing and answers `none`. */
      readonly look?: true;
      /**
       * The step's code boxes, by field index: its code fields the host typed one character each,
       * when it typed two or more. Each must still hold exactly one character before the click.
       */
      readonly codeBoxes?: readonly number[];
      /**
       * Read the page's alerts just before the click, waiting at most `alertsBeforeMs`, so the
       * answer counts the new ones after it (`newAlerts`); a read that runs out counts nothing.
       */
      readonly alertsBefore?: true;
      /**
       * When another element catches the click, press the submit from the keyboard instead, once
       * focus lands on it: only on the host's click again of a `blocked` screen. Without it, such a
       * click is `blocked`, so a covering notice is dismissed first, unless the element is the
       * site's own control over the submit with its name, which any call clicks as the submit.
       */
      readonly pressCovered?: true;
      /**
       * Click the submit by script once a known consent platform's cookie banner, alone over it,
       * caught its click (`behindConsentCode`).
       */
      readonly clickBehindConsent?: true;
    };

/** How long the read of the page's alerts before a submit's click may hold the click back. */
const alertsBeforeMs = 500;
/** How often that host's submit call reads the alerts again while it waits for the page to settle. */
const alertsEveryMs = 250;
/** How many of those texts the call keeps: the reported ones, and as many that may still show. */
const shownMeanwhileLimit = pageAlertsLimit + passedAlertsLimit;
/**
 * How long the call waits for a watch of unmarked text to start before it clicks, after that read. A
 * page whose own thread is busy with the start may take the click later still.
 */
const passingBeforeMs = 250;
/** How long that host's submit call waits for the text that passed unmarked, once all else is read. */
const passedUnmarkedMs = 500;

/**
 * Page code: starts a watch of passing text (`watchPassingText`) in the frame of `submit`, or in one
 * the submit isn't in when null, that stops itself `lifeMs` from now if the call ends without it.
 */
const watchPassingTextCode = (lifeMs: number) => `(submit) => (${String(watchPassingText)})(submit, {
  alerts: ${JSON.stringify(alertSelector)},
  seen: ${String(seenByPerson)},
  notice: ${String(styledAsNotice)},
  textLimit: ${passedUnmarkedTextLimit},
  lineLimit: ${passedUnmarkedLimit},
  lifeMs: ${lifeMs},
})`;

/**
 * Page code: when any control differs from the one the host last judged (the submit's `editable`
 * aside, which only follows whether it is disabled, as a submit input's does), which the page kept
 * under `judged`, or the page lost it, does nothing, keeps every control as found under `observed` and
 * hands them back, for the host to judge again by inspection's rule (page code may move a form off
 * the site once values are typed, so each call finds and judges every control again). Otherwise
 * checks that each field in `check` still holds something (the one the host just typed, or every
 * field it typed before a submit it clicks again), then runs the call; the first that holds nothing
 * fails the check, with its index. A field that check cannot read counts
 * as empty, except in the submit call of a step with fields and no submit (`readsOnly`), which only
 * reads the page: there a read that fails, as when the page takes the field away while the call
 * reads it, fails the call, a look the host takes again, and is never a typed field left empty.
 * With no settle wait the host takes no look again, so the failed call stands, and the host reports
 * it as uncertain: what was typed may have been sent.
 */
const fillCallCode = (
  call: AutofillFillCall,
  judgedId: string | undefined,
  check: readonly number[],
  typedAt: string,
  card: boolean,
) => `const judgment = await kept(${JSON.stringify(judgedId ?? null)});
const judged = judgment?.targets ?? null;
const questions = fields.map(({ described }) => described.questionText ?? null);
for (let index = 0; index < questionSelectors.length; index++) {
  if (questionSelectors[index] === null) continue;
  if (judgment === null) return { error: "target_changed", target: index, url: primary.url() };
  if (questions[index] !== judgment.questions?.[index])
    return { error: "target_changed", target: index, question: "changed", url: primary.url() };
}
const same = (found, expected, editable = true) =>
  found === null || expected === null
    ? found === expected
    : found.ownerUrl === expected.ownerUrl &&
      JSON.stringify(found.ancestors ?? []) === JSON.stringify(expected.ancestors ?? []) &&
      (found.explicitGet ?? false) === (expected.explicitGet ?? false) &&
      (found.scriptAction ?? false) === (expected.scriptAction ?? false) &&
      (found.scriptHref ?? false) === (expected.scriptHref ?? false) &&
      found.documentOrigin === expected.documentOrigin &&
      (!editable || found.editable === expected.editable) &&
      found.control === expected.control &&
      JSON.stringify(found.actions) === JSON.stringify(expected.actions) &&
      JSON.stringify(found.methods) === JSON.stringify(expected.methods) &&
      found.submitMethod === expected.submitMethod;
const found = { fields: fields.map(({ target }) => target), submit: submit === null ? null : submit.target };
${
  call.kind === "untick"
    ? `// An untick's step holds its field alone, judged at its own place in the step's judgment.
if (judged === null || !same(found.fields[0], judged.fields[${call.index}] ?? null))
  return { error: "target_changed", target: 0, url: primary.url() };`
    : `if (
  judged === null ||
  found.fields.some((target, index) => !same(target, judged.fields[index] ?? null)) ||
  // A submit the page enables is no change: the submit call reads whether it is disabled itself.
  !same(found.submit, judged.submit, false)
) {
  await keep(observed, { targets: found, questions });
  return { changed: found, located, url: primary.url() };
}`
}
// Where the page was as the host typed each field, kept in the page under the fill's id, so the
// submit call compares against it with no address in its code.
const typedAt = ${JSON.stringify(typedAt)};
const readsOnly = ${JSON.stringify(call.kind === "submit")} && fields.length > 0 && submit === null;
// A look clicks nothing, and the host takes one only before it clicked. codeLook: one at a step
// whose every field takes a code, never on a click again (pressCovered), whose dismiss may have
// emptied every box itself.
const looking = ${JSON.stringify(call.kind === "submit" && call.look === true)};
const codeLook = looking && ${JSON.stringify(call.kind === "submit" && call.pressCovered !== true)} && fields.length > 0 && codeSlots.every(Boolean);
${call.kind === "submit" ? pageSentCode : call.kind === "dismiss" || call.kind === "untick" ? "" : "await keep(typedAt, primary.url());"}
for (const check of ${JSON.stringify(check)}) {
  // Its length only, never its value.
  const holding = fields[check].locator.evaluate(
    (element) => typeof element.value === "string" && element.value.length > 0,
    undefined,
    { timeout: ${elementReadMs} },
  );
  const holds = await (readsOnly ? holding : holding.catch(() => false));
  if (!holds) {
    ${call.kind === "submit" ? "if (await allEmptied()) return { pageSent: true, url: primary.url() };" : ""}
    return { checked: false, field: check, url: primary.url() };
  }
}
${call.kind === "submit" && call.look !== true ? codeBoxesHoldCode(call.codeBoxes ?? []) : ""}
${card ? `const beforeFill = checkCardTop();
if (beforeFill !== null) return beforeFill;` : ""}
${call.kind === "date" || call.kind === "choose" || call.kind === "untick" ? boundChoiceFieldCode : ""}
${fillCallBody(call)}`;

const boundChoiceFieldCode = `const boundChoiceField = async (index) => {
  const field = foundFields[index].handle;
  const origin = fields[index].target.documentOrigin;
  const check = async (node) => {
    if (node === null || !(await node.evaluate((element, { field, origin }) =>
      element.isConnected && field.isConnected && element.ownerDocument === document &&
      field.ownerDocument === document && self.origin === origin, { field, origin })))
      throw new Error("The field or its document changed");
  };
  const bound = async (node) => {
    await check(node);
    return new Proxy(node, { get(target, name) {
      const method = Reflect.get(target, name);
      if (typeof method !== "function") return method;
      if (!["fill", "press", "selectOption", "click", "scrollIntoViewIfNeeded", "evaluate", "evaluateHandle", "getAttribute", "inputValue"].includes(name))
        return method.bind(target);
      return async (...args) => {
        await check(target);
        return Reflect.apply(method, target, args);
      };
    } });
  };
  return { field: await bound(field), bound, origin };
};`;

/**
 * Page code for the submit call of a step the host submits, whose code the host typed across
 * several one-character boxes (`boxes`, by field index): before the host clicks, each holds
 * exactly one character, so a box a widget emptied or filled twice as the host typed the next never
 * goes out as part of a code. Lengths only, never a value; a box it cannot read counts as wrong.
 * The first that does not fails the check, with its index (`field`).
 */
const codeBoxesHoldCode = (boxes: readonly number[]) =>
  boxes.length === 0
    ? ""
    : `if (!readsOnly) {
  for (const index of ${JSON.stringify(boxes)}) {
    const field = fields[index];
    if (field === undefined) continue;
    const holdsOne = await field.locator
      .evaluate(
        (element) => typeof element.value === "string" && Array.from(element.value).length === 1,
        undefined,
        { timeout: ${elementReadMs} },
      )
      .catch(() => false);
    if (!holdsOne) return { checked: false, field: index, url: primary.url() };
  }
}`;

/**
 * Page code for the submit call of a step with fields and no submit, once every field is typed and
 * found as the host judged it: the page sent what was typed itself, as a code widget does on its
 * last box, when its address names another page than the one the host typed the last field on
 * (`typedAt`, by origin and path, so a query or hash the page writes as it goes is no move; a
 * window replaced since keeps no address to compare), or every field is disabled. A step whose
 * fields are gone was sent too; the host reads that from the call's own refusal to find them.
 * `allEmptied`, for the check of the field typed last, reads whether the page emptied every field
 * of such a step of several, as a widget does when it draws its boxes again after the site refused
 * what it sent: the host saw each earlier field hold its value when it typed the next. Lengths
 * only, never a value; a field it cannot read fails the call, as the check's own read does there
 * (`readsOnly`). A step with a submit is the host's to click: a form that locks, moves or
 * redraws itself while it checks what was typed has not sent it, and the submit call waits on it
 * or refuses as before. A code step's look before the host clicked (`codeLook`) is the exception:
 * a code screen that locks or empties every box the host typed, with nothing clicked, took the code
 * itself, as a widget with no submit does. Its address moving is still no send. A click again's
 * look is no such exception, since the dismiss before it may have emptied every box itself.
 */
const pageSentCode = `const originAndPath = (url) => {
  try {
    const at = new URL(url);
    return at.origin + at.pathname;
  } catch {
    return null;
  }
};
if (readsOnly) {
  const typedPage = await kept(typedAt);
  if (typeof typedPage === "string" && originAndPath(typedPage) !== originAndPath(primary.url()))
    return { pageSent: true, url: primary.url() };
}
if (readsOnly || codeLook) {
  const fieldsDisabled = await Promise.all(
    fields.map(({ locator }) => locator.isDisabled({ timeout: 1000 }).catch(() => false)),
  );
  if (fieldsDisabled.every(Boolean)) return { pageSent: true, url: primary.url() };
}
const allEmptied = async () => {
  if (fields.length < 2 || !(readsOnly || codeLook)) return false;
  for (const { locator } of fields) {
    const empty = await locator.evaluate(
      (element) => typeof element.value === "string" && element.value.length === 0,
      undefined,
      { timeout: ${elementReadMs} },
    );
    if (!empty) return false;
  }
  return true;
};`;

/** The most of a covering element's own controls page code reads (`CoveringElement.controls`). */
export const coveringControlsLimit = 5;
/**
 * The longest name of a covering element's control page code reads. A longer name is left out
 * whole, never cut: a cut could keep the start of a typed value that screening for the whole value
 * misses.
 */
export const coveringControlNameLimit = 120;

/**
 * Page code: the element at the centre of `element`, a submit whose click failed, when it is
 * neither the submit, inside it nor around it: the outermost element over the submit that holds it,
 * as a notice holds its own buttons, by its tag and role attribute, each cut short, never anything
 * else of it (`coveringElement` keeps those on its lists), and its own buttons and links a person
 * sees, in page order and then its open shadow roots', at most `coveringControlsLimit`, each by
 * role and accessible name (`accessibleNames`), as the page has it: a name longer than
 * `coveringControlNameLimit` is left out, and a control with no name comes with an empty name as
 * `iconOnly`. Over the limit, those and controls named close, dismiss, reject, decline or accept
 * are kept first, still in page order. Null when the submit has no box or nothing else sits over it.
 *
 * A modal dialog a person sees (`dialog[open]`, the `dialog` or `alertdialog` role, or
 * `aria-modal="true"`) that is that element or sits in it, as beside an empty overlay in the same
 * portal, makes the role `dialog`, or `alertdialog` for that role, and its own controls the ones
 * read.
 */
const coveringCode = `(element) => {
  const box = element.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const root = element.getRootNode();
  let hit = (typeof root.elementFromPoint === "function" ? root : element.ownerDocument).elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  if (hit === null || hit === element || element.contains(hit) || hit.contains(element)) return null;
  let cover = hit;
  const page = [element.ownerDocument.body, element.ownerDocument.documentElement];
  while (cover.parentElement !== null && !page.includes(cover.parentElement) && !cover.parentElement.contains(element))
    cover = cover.parentElement;
  const shown = (node) => {
    const area = node.getBoundingClientRect();
    return area.width > 0 && area.height > 0 && node.checkVisibility({ visibilityProperty: true });
  };
  const modals = 'dialog[open], [role~="dialog"], [role~="alertdialog"], [aria-modal="true"]';
  const modal = [cover, ...cover.querySelectorAll(modals)].find((node) => node.matches(modals) && shown(node)) ?? null;
  const name = (${String(accessibleNames)})();
  const found = [];
  const roots = [modal ?? cover];
  for (const scope of roots) {
    for (const control of scope.querySelectorAll("*")) {
      if (control.shadowRoot !== null) roots.push(control.shadowRoot);
      if (!control.matches('button, a[href], input[type="button"], input[type="submit"], [role~="button"], [role~="link"]')) continue;
      if (!shown(control)) continue;
      let named = null;
      try {
        named = name(control);
      } catch {}
      if (typeof named !== "string" || named.length > ${coveringControlNameLimit}) continue;
      const own = (control.getAttribute("role") ?? "").trim().split(/\\s+/)[0];
      const kind = own === "link" || (own !== "button" && control.localName === "a") ? "link" : "button";
      found.push(named.trim() === "" ? { role: kind, name: "", iconOnly: true } : { role: kind, name: named });
    }
  }
  const first = (control) => control.iconOnly === true || /\\b(?:close|dismiss|reject|decline|accept)\\b/i.test(control.name);
  const kept = new Set([...found.filter(first), ...found.filter((control) => !first(control))].slice(0, ${coveringControlsLimit}));
  const role = modal === null ? cover.getAttribute("role")?.slice(0, 40) ?? null : modal.matches('[role~="alertdialog"]') ? "alertdialog" : "dialog";
  return { tag: String(cover.tagName).slice(0, 40), role, controls: found.filter((control) => kept.has(control)) };
}`;

/**
 * Page code: clicks `element`, a submit whose click another element caught, by script, when all that
 * sits over its centre is a known consent platform's cookie banner or its layer (`consentCovers`),
 * which asks nothing the sign-in depends on: `reached` once that click reached the submit, `stopped`
 * when the page stopped it on its way there, and null, having clicked nothing, for any other cover.
 * The checks and the click are one call, so no page code runs between them.
 *
 * Never where anything else lies over the submit too, nor where a person sees a modal dialog other
 * than the banner's and the submit's own, such as new terms, an age question or a human check: that
 * one is theirs to answer. Such a dialog is looked for in open shadow roots too, and shows when it or
 * anything in it has a visible box, since a wrapper whose children are all fixed has none. One
 * inside the banner's container is the banner's only when it holds the platform's own control
 * (`consentControls`). Any other cover is no such banner, whatever it says.
 *
 * A script's click moves no focus and presses no key, so a page that also sends on Enter sends once.
 * The listener on the submit's parent, the last to run there, sees whether the page stopped the click
 * before the submit; a disabled submit gets none.
 */
const behindConsentCode = `(element) => {
  const page = element.ownerDocument;
  const box = element.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0 || element.getRootNode() !== page || typeof element.click !== "function") return null;
  // The node around another as the page lays them out, through slots and open shadow roots.
  const around = (node) => node.assignedSlot ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentElement);
  const within = (node, test) => {
    for (let at = node; at; at = around(at)) if (test(at)) return at;
    return null;
  };
  const covers = ${JSON.stringify(consentCovers.join(", "))};
  const known = (node) => within(node, (at) => at.matches(covers));
  const stack = page.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  const over = stack.slice(0, Math.max(0, stack.findIndex((node) => element.contains(node))));
  if (over.length === 0 || !over.every((node) => known(node) !== null && !known(node).contains(element))) return null;
  // The elements in a node, through open shadow roots, and through slots when they are asked for.
  const inside = function* (root, slotted) {
    for (const node of root.querySelectorAll("*")) {
      yield node;
      if (node.shadowRoot !== null) yield* inside(node.shadowRoot, slotted);
      if (slotted && node.localName === "slot") yield* given(node);
    }
  };
  const given = function* (slot) {
    for (const node of slot.assignedElements({ flatten: true })) {
      yield node;
      yield* own(node);
    }
  };
  // A host's own children show only through its slots, so its shadow root alone is walked.
  const own = (node) => inside(node.shadowRoot ?? node, true);
  const any = (nodes, test) => {
    for (const node of nodes) if (test(node)) return true;
    return false;
  };
  const seen = (node) => {
    const area = node.getBoundingClientRect();
    return area.width > 0 && area.height > 0 && node.checkVisibility({ visibilityProperty: true });
  };
  const bannerSelector = ${JSON.stringify(consentBanners.map(({ banner }) => banner).join(", "))};
  const controlSelector = ${JSON.stringify(consentControls.join(", "))};
  const confirmed = (node) => any(own(node), (control) => control.matches(controlSelector) && seen(control));
  const nodes = [...inside(page, false)];
  const banners = nodes.filter((node) => node.matches(bannerSelector) && confirmed(node));
  if (banners.length === 0 || over.some((node) => {
    const cover = known(node);
    return cover.matches(bannerSelector) && !banners.includes(cover);
  })) return null;
  const modals = nodes.filter((node) => node.matches('dialog[open], [role~="dialog"], [role~="alertdialog"], [aria-modal="true"]'));
  const asks = (modal) => {
    if (within(element, (at) => at === modal) !== null) return false;
    if (banners.some((banner) => within(modal, (at) => at === banner) !== null) && confirmed(modal)) return false;
    return seen(modal) || any(own(modal), seen);
  };
  if (modals.some(asks)) return null;
  let reached = false;
  const note = (event) => {
    if (event.target === element) reached = !event.cancelBubble;
  };
  element.parentElement.addEventListener("click", note, true);
  try {
    element.click();
  } finally {
    element.parentElement?.removeEventListener("click", note, true);
  }
  return reached ? "reached" : "stopped";
}`;

/**
 * Page code: whether the element at the centre of `element`, a submit whose click another element
 * caught, is the site's own click layer for it, as a site lays a control over its submit to take
 * a person's click there. It is when that element, or the nearest button, link or `button` role
 * around it, is neither the submit nor around it, sits in the submit's own closest form or dialog,
 * holds no field, and carries the submit's own accessible name, trimmed and ignoring case. Only
 * that answer leaves the page, never a name.
 */
const clickLayerCode = `(element) => {
  const box = element.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const root = element.getRootNode();
  let hit = (typeof root.elementFromPoint === "function" ? root : element.ownerDocument).elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  const layer = hit?.closest('button, a, [role~="button"]');
  if (!layer || layer === element || element.contains(layer) || layer.contains(element)) return false;
  const scope = (node) => node.closest('form, dialog, [role~="dialog"], [role~="alertdialog"]');
  const shared = scope(element);
  if (shared === null || scope(layer) !== shared) return false;
  if (layer.querySelector("input, select, textarea") !== null) return false;
  const name = (${String(accessibleNames)})();
  const named = (node) => name(node).trim().replace(/\\s+/g, " ").toLowerCase();
  const own = named(element);
  return own !== "" && named(layer) === own;
}`;

/**
 * Page code: the covering notice that holds `element`, else null. For each of the step's controls
 * (`own`) with a box, scrolled into view when its centre lies outside it and `scroll` says so
 * (else skipped), the element at that
 * centre when it is neither the control, inside it nor around it, and the outermost element over
 * the control that holds it, as `coveringCode` reads a notice that caught a click. That element is
 * the covering notice when it holds `element` and none of the step's controls. Open shadow roots
 * count as part of their host.
 */
const noticeCoverCode = `(element, own, scroll) => {
  const parentOf = (node) => (node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentNode);
  const holds = (outer, inner) => {
    for (let node = inner; node !== null; node = parentOf(node)) if (node === outer) return true;
    return false;
  };
  const page = [element.ownerDocument.body, element.ownerDocument.documentElement];
  for (const control of own) {
    const view = control.ownerDocument.defaultView;
    const centre = () => {
      const box = control.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return null;
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      return x >= 0 && y >= 0 && x < view.innerWidth && y < view.innerHeight ? { x, y } : undefined;
    };
    let at = centre();
    if (at === undefined && scroll) {
      control.scrollIntoView({ block: "nearest", inline: "nearest" });
      at = centre();
    }
    if (at === null || at === undefined) continue;
    const root = control.getRootNode();
    let hit = (typeof root.elementFromPoint === "function" ? root : control.ownerDocument).elementFromPoint(at.x, at.y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(at.x, at.y);
      if (inner === null || inner === hit) break;
      hit = inner;
    }
    if (hit === null || holds(control, hit) || holds(hit, control)) continue;
    let cover = hit;
    for (let up = parentOf(cover); up instanceof Element && !page.includes(up) && !holds(up, control); up = parentOf(cover))
      cover = up;
    if (holds(cover, element) && !own.some((other) => holds(cover, other))) return cover;
  }
  return null;
}`;

/**
 * Page code for a `dismiss` call: finds the selector's one visible match across the primary tab's
 * frames (`locate`); none, or several, is `not_shown` or `ambiguous`, and nothing is clicked. A
 * match is refused (`part`) when it is one of the step's controls in its frame, holds one or sits in
 * one (`sign_in_control`), sits in the form of one (`sign_in_form`), or is, sits in or holds a
 * control that submits a form (`submits_form`) or a link to another page than this one
 * (`opens_page`), open shadow roots included: a notice's own close, reject or accept control is
 * none of these. Otherwise it is clicked, and the call waits a moment
 * for it to go, as a notice that fades does. Attributes only, never a value.
 *
 * One that sits in the sign-in's form, or would submit a form, is still clicked when it sits in a
 * notice that covers one of the step's controls (`noticeCoverCode`) and every control a click of it
 * may reach that submits a form sits in that notice too: some pages wrap the whole page in one form, notice
 * included, and give the notice a button with no type. First the step's fields are emptied
 * (`emptied`), so nothing typed sits in the form while the page's own code runs, and the host
 * types them again; a field it cannot empty keeps the notice unclicked (`failed`). For that click
 * alone, capture listeners on its window cancel the default action of every click that reaches the
 * notice and every submit event, so the page's own handler runs and neither the click nor the
 * handler's own requestSubmit submits a form; the host removes them once the tasks the click
 * queued ran. What the page's own code sends regardless, by a form's submit(), fetch or XHR, or
 * once the listeners are off, holds nothing typed, as the fields are empty until the host types
 * them again. When the page's own code starts a navigation in the meantime, such as a reload or
 * that submit(), the call waits for the new document, and the next call finds the step's controls
 * again before anything is typed.
 */
const dismissCode = (selector: string) => `const notice = await locate(${JSON.stringify(selector)});
if ("error" in notice)
  return { dismiss: notice.error === "not_found" ? "not_shown" : "ambiguous", url: primary.url() };
const noticeFrame = notice.handle ? await notice.handle.ownerFrame() : null;
const own = [];
for (const control of submit === null ? fields : [...fields, submit]) {
  const handle = await control.locator.elementHandle({ timeout: ${elementReadMs} }).catch(() => null);
  if (handle !== null && noticeFrame !== null && (await handle.ownerFrame()) === noticeFrame) own.push(handle);
}
const verdict = await notice.locator.evaluate((element, own) => {
  // Open shadow roots count as part of their host: a host holds what its root holds.
  const parentOf = (node) => (node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentNode);
  const holds = (outer, inner) => {
    for (let node = inner; node !== null; node = parentOf(node)) if (node === outer) return true;
    return false;
  };
  const ancestry = (node) => {
    const chain = [];
    for (let at = node; at instanceof Element; at = parentOf(at)) chain.push(at);
    return chain;
  };
  const within = (root) => {
    const found = [];
    const walk = (scope) => {
      for (const child of scope.children) {
        found.push(child);
        if (child.shadowRoot !== null) walk(child.shadowRoot);
        walk(child);
      }
    };
    if (root.shadowRoot !== null) walk(root.shadowRoot);
    walk(root);
    return found;
  };
  const formOf = (control) =>
    "form" in control && control.form instanceof HTMLFormElement
      ? control.form
      : (ancestry(control).find((node) => node instanceof HTMLFormElement) ?? null);
  if (own.some((control) => holds(control, element) || holds(element, control)))
    return { part: "sign_in_control", cancel: null };
  // The covering notice that holds it, read only for a control in the sign-in's form or one that
  // submits a form, which may then be clicked with its submission cancelled.
  let cover;
  const covering = () => (cover === undefined ? (cover = (${noticeCoverCode})(element, own, true)) : cover);
  const form = formOf(element);
  const inSignInForm = form !== null && own.some((control) => formOf(control) === form);
  if (inSignInForm && covering() === null) return { part: "sign_in_form", cancel: null };
  // What a click of it may reach: the element, what holds it and what it holds, since a click at
  // its centre lands on whatever it holds there, and the control a label among them clicks.
  const held = [...ancestry(element), ...within(element)];
  const reached = [
    ...held,
    ...held.flatMap((node) => (node instanceof HTMLLabelElement && node.control !== null ? [node.control] : [])),
  ];
  if (own.some((control) => reached.includes(control))) return { part: "sign_in_control", cancel: null };
  const submits = (node) =>
    ((node instanceof HTMLButtonElement && node.type === "submit") ||
      (node instanceof HTMLInputElement && ["submit", "image"].includes(node.type))) &&
    formOf(node) !== null;
  const submitting = reached.filter(submits);
  if (submitting.length > 0 && (covering() === null || !submitting.every((node) => holds(cover, node))))
    return { part: "submits_form", cancel: null };
  const here = new URL(element.ownerDocument.URL);
  here.hash = "";
  const opens = (node) => {
    if (!node.matches("a[href], area[href]")) return false;
    const to = new URL(node.href, element.ownerDocument.baseURI);
    to.hash = "";
    return to.protocol !== "javascript:" && to.href !== here.href;
  };
  if (reached.some(opens)) return { part: "opens_page", cancel: null };
  return {
    part: null,
    cancel: inSignInForm ? "sign_in_form" : submitting.length > 0 ? "submits_form" : null,
  };
}, own, { timeout: ${elementReadMs} });
if (verdict.part !== null) return { dismiss: "refused", part: verdict.part, url: primary.url() };
// A click whose submission is cancelled: the listeners go on the notice's window just before the
// click and come off right after it, and note whether the page's own code started a navigation.
let disarm = null;
if (verdict.cancel !== null) {
  const arming = notice.handle === null
    ? null
    : await notice.handle
        .evaluateHandle((element, own) => {
          // Read as the check read it, which scrolled each control into view already.
          const cover = (${noticeCoverCode})(element, own, false);
          if (cover === null) return null;
          const scope = element.ownerDocument.defaultView;
          let navigated = false;
          const cancel = (event) => {
            if (event.composedPath().includes(cover)) event.preventDefault();
          };
          // A form the page's own handler submits with requestSubmit sends nothing either. One it
          // submits with submit() fires no submit event and goes out, with the fields emptied.
          const cancelSubmit = (event) => event.preventDefault();
          const note = (event) => {
            if (!event.destination.sameDocument) navigated = true;
          };
          scope.addEventListener("click", cancel, true);
          scope.addEventListener("submit", cancelSubmit, true);
          scope.navigation?.addEventListener("navigate", note);
          let armed = true;
          const off = () => {
            if (armed) {
              scope.removeEventListener("click", cancel, true);
              scope.removeEventListener("submit", cancelSubmit, true);
              scope.navigation?.removeEventListener("navigate", note);
              armed = false;
            }
            return navigated;
          };
          // Never left on, whatever becomes of the host's own call to take it off.
          setTimeout(off, 10000);
          return off;
        }, own)
        .catch(() => null);
  const armed = arming === null ? false : await arming.evaluate((off) => typeof off === "function").catch(() => false);
  if (!armed) {
    await arming?.dispose().catch(() => undefined);
    return { dismiss: "refused", part: verdict.cancel, url: primary.url() };
  }
  disarm = arming;
}
// When the notice's document began loading, which tells it from the document a navigation loads.
const documentOf = (frame) => frame.evaluate(() => performance.timeOrigin).catch(() => undefined);
const noticeDocument = disarm === null ? undefined : await documentOf(noticeFrame);
let navigated = false;
let emptied = false;
try {
  // Before such a click the step's fields are emptied, so nothing typed is in the form while the
  // page's own code runs, and the host types them again. One it cannot empty, or read, keeps the
  // notice unclicked.
  if (disarm !== null)
    for (const { locator } of fields) {
      const holding = () =>
        locator
          .evaluate((element) => typeof element.value === "string" && element.value.length > 0, undefined, { timeout: ${elementReadMs} })
          .catch(() => null);
      const holds = await holding();
      if (holds === false) continue;
      if (holds === true) await locator.fill("", { timeout: 5000 }).catch(() => undefined);
      if ((await holding()) !== false) return { dismiss: "failed", ...(emptied ? { emptied } : {}), url: primary.url() };
      emptied = true;
    }
  await notice.locator.click({ timeout: 5000 });
} catch {
  return { dismiss: "failed", ...(emptied ? { emptied } : {}), url: primary.url() };
} finally {
  // A document that left took the listener with it, and its navigation started.
  // Off once the tasks the click queued ran, such as a navigation the page's own code planned.
  if (disarm !== null) {
    navigated = await disarm
      .evaluate((off) => new Promise((resolve) => setTimeout(() => resolve(off()), 0)))
      .catch(() => true);
    await disarm.dispose().catch(() => undefined);
  }
}
if (navigated && noticeFrame !== null) {
  // The new document, once it replaced the notice's: a same-document navigation is none.
  for (const until = Date.now() + 5000; Date.now() < until; ) {
    const now = await documentOf(noticeFrame);
    if (now !== undefined && now !== noticeDocument) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await noticeFrame.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => undefined);
}
await notice.locator.waitFor({ state: "hidden", timeout: 2000 }).catch(() => undefined);
return { dismiss: "clicked", ...(emptied ? { emptied } : {}), url: primary.url() };`;

/** How long the host gives the page's own handlers to settle once it chose an option. */
const optionSettleMs = 200;
/** The most options a listing holds, and the most characters of each one's value and label. */
const maximumOptions = 1_000;
const optionTextMax = 200;

/**
 * Page code: a native select's options (`option` call), or null for any other element, a select
 * of several choices or a disabled one. A digest of the options as listed lets a later call tell
 * the list is still the one the host matched. Page content only.
 */
const listOptionsCode = `(element) => {
  if (!(element instanceof HTMLSelectElement) || element.multiple || element.matches(":disabled")) return null;
  const options = Array.from(element.options).slice(0, ${maximumOptions}).map((option) => ({
    value: option.value.slice(0, ${optionTextMax}),
    label: option.label.slice(0, ${optionTextMax}),
    disabled: option.disabled || option.hidden || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled),
  }));
  const text = JSON.stringify(options);
  let digest = 2166136261;
  for (let at = 0; at < text.length; at++) digest = Math.imul(digest ^ text.charCodeAt(at), 16777619) >>> 0;
  return { options, selected: element.selectedIndex, digest: digest.toString(16) + ":" + options.length };
}`;

/** How long the host waits for a custom dropdown's list to show once it opened it. */
const dropdownOpenMs = 2_000;
/** How long the host waits for a custom dropdown to show the option it chose. */
const dropdownShowMs = 2_000;

/**
 * Page code for an `option` call on a custom dropdown, an ARIA combobox (`formControlShape`):
 * `dropdownList` finds its list, opening it with a click when it isn't open (`aria-expanded`), as
 * `formControlListbox` finds it, and `dropdownListed` reads the list's options as a native select's
 * are listed: each one's value (its `data-value` or `value`, else its label), its label (its
 * `aria-label`, else its text) and whether a person could choose it (`aria-disabled`), the place
 * of the one marked selected (`aria-selected`), and their digest. No option is pressed and nothing
 * is typed, so a dropdown that lists nothing until something is typed has no list (null).
 */
const dropdownCode = `const dropdownList = async (control) => {
  const frame = await formControlFrame(control, { timeout: 5000 });
  if ((await control.getAttribute("aria-expanded", { timeout: ${elementReadMs} })) !== "true")
    await control.click({ timeout: 5000 });
  return formControlListbox(control, frame, Date.now() + ${dropdownOpenMs}, 5000).catch((error) => {
    if (error.name !== "FormControlFailure") throw error;
    return null;
  });
};
const dropdownListed = (list) => list.locator("[role=option]").evaluateAll((elements, [maximum, textMax]) => {
  const options = elements.slice(0, maximum).map((element) => {
    const label = (element.getAttribute("aria-label") || element.textContent || "").replace(/\\s+/g, " ").trim().slice(0, textMax);
    return {
      value: (element.getAttribute("data-value") ?? element.getAttribute("value") ?? label).slice(0, textMax),
      label,
      disabled: element.getAttribute("aria-disabled") === "true",
    };
  });
  const text = JSON.stringify(options);
  let digest = 2166136261;
  for (let at = 0; at < text.length; at++) digest = Math.imul(digest ^ text.charCodeAt(at), 16777619) >>> 0;
  const selected = elements.slice(0, maximum).findIndex((element) => element.getAttribute("aria-selected") === "true");
  return { options, selected, digest: digest.toString(16) + ":" + options.length };
}, [${maximumOptions}, ${optionTextMax}], { timeout: ${elementReadMs} });`;

/**
 * The `option` call's choice in a custom dropdown (`dropdownCode`): only while its options' digest
 * is still `digest`, it presses the option at `at` and waits up to `dropdownShowMs` for the control
 * to show that option's label, alone or as whole words of its text outside any list or select it
 * holds, or for the option to be marked selected (`chosen`), else `reverted`, as `chooseOption`
 * reads a custom dropdown back.
 */
const dropdownChoiceCode = (at: number, digest: string | undefined) => `const list = await dropdownList(select);
if (list === null) return { option: "unselectable", url: primary.url() };
const before = await dropdownListed(list);
if (before.digest !== ${JSON.stringify(digest ?? "")}) return { option: "changed", listed: before, url: primary.url() };
const chosen = before.options[${at}];
if (chosen === undefined || chosen.disabled) return { option: "unselectable", url: primary.url() };
const option = list.locator("[role=option]").nth(${at});
try {
  await option.scrollIntoViewIfNeeded({ timeout: 5000 });
  await option.click({ timeout: 5000 });
} catch {
  // The press threw: the page may hold the choice, or part of what it fired.
  return { option: "failed", url: primary.url() };
}
const phrase = (text) => " " + formControlText(text).split(/[^\\p{L}\\p{N}]+/u).filter(Boolean).join(" ") + " ";
const name = phrase(chosen.label);
for (const until = Date.now() + ${dropdownShowMs}; ; ) {
  const shown = await select.evaluate((element) => {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value;
    // A box that holds its own list, or a select, shows only what lies outside them.
    const shownPart = element.cloneNode(true);
    for (const inner of shownPart.querySelectorAll("[role=listbox], [role=option], select")) inner.remove();
    return shownPart.textContent;
  }, undefined, { timeout: ${elementReadMs} }).catch(() => "");
  const selected = await option.getAttribute("aria-selected", { timeout: 100 }).catch(() => null);
  if ((name.trim() !== "" && phrase(shown ?? "").includes(name)) || selected === "true")
    return { option: "chosen", url: primary.url(), document: await documentStart() };
  if (Date.now() >= until) return { option: "reverted", url: primary.url() };
  await new Promise((resolve) => setTimeout(resolve, 50));
}`;

/**
 * The `option` call's body: a listing, or the choice of the option at `at` with its read-back. A
 * custom dropdown (`dropdownCode`) is listed and chosen in as a native select is.
 */
const optionCode = (index: number, at: number | undefined, digest: string | undefined) => {
  const listed = `const select = fields[${index}].locator;
const listed = () => select.evaluate(${listOptionsCode}, undefined, { timeout: ${elementReadMs} });
${dropdownCode}
const dropdown = async () => (await formControlShape(select, { timeout: ${elementReadMs} })) === "combobox";`;
  if (at === undefined)
    return `${listed}
try {
  if (await dropdown()) {
    const list = await dropdownList(select);
    return { listed: list === null ? null : await dropdownListed(list), url: primary.url() };
  }
  return { listed: await listed(), url: primary.url() };
} catch {
  return { listed: null, url: primary.url() };
}`;
  return `${listed}
try {
  if (await dropdown()) {
${dropdownChoiceCode(at, digest)
  .split("\n")
  .map((line) => `    ${line}`)
  .join("\n")}
  }
} catch {
  return { option: "unselectable", url: primary.url() };
}
let before;
try {
  before = await listed();
} catch {
  return { option: "unselectable", url: primary.url() };
}
if (before === null) return { option: "unselectable", url: primary.url() };
if (before.digest !== ${JSON.stringify(digest ?? "")}) return { option: "changed", listed: before, url: primary.url() };
const chosen = before.options[${at}];
if (chosen === undefined || chosen.disabled) return { option: "unselectable", url: primary.url() };
try {
  if (before.selected !== ${at}) await select.selectOption({ index: ${at} }, { timeout: 5000 });
  await new Promise((resolve) => setTimeout(resolve, ${optionSettleMs}));
  const after = await listed();
  const now = after === null ? undefined : after.options[after.selected];
  return {
    option: now !== undefined && now.value === chosen.value && now.label === chosen.label ? "chosen" : "reverted",
    url: primary.url(),
    document: await documentStart(),
  };
} catch {
  // The select action threw: the page may hold the choice, or part of what it fired.
  return { option: "failed", url: primary.url() };
}`;
};

const fillCallBody = (call: AutofillFillCall) => {
  if (call.kind === "dismiss") return dismissCode(call.selector);
  if (call.kind === "focus")
    return `const field = fields[${call.index}].locator;
const layoutOnly = foundFields[${call.index}].layoutOnly;
const fieldLocated = located.fields[${call.index}];
const question = fields[${call.index}].question;
// A code box the page has not switched on yet takes no typing: the call empties and focuses
// nothing, and the host calls again while the page may still switch it on.
if (!fields[${call.index}].target.editable)
  return { focused: false, unfocused: { editable: false }, located: fieldLocated, url: primary.url() };
try {
${
  call.kept === undefined
    ? ""
    : `  // The box an earlier screen of this sign-in typed this same value into, still holding it.
  if (await field.evaluate((element, mark) => element[mark] === element.ownerDocument && typeof element.value === "string" && element.value.length > 0, ${JSON.stringify(call.kept)}, { timeout: ${elementReadMs} }, true))
    return { kept: true, located: fieldLocated, url: primary.url(), document: await documentStart() };
`
}  const clearInput = (element, layoutOnly) => {
    const fits = ${codeInputInLayoutCode};
    if (!(element instanceof HTMLInputElement) || (layoutOnly && !fits(element)) || element.value.length === 0) return;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(element, "");
    element.dispatchEvent(new Event("input", { bubbles: true }));
  };
  // A row of code boxes that still holds a refused code is emptied first, last box first, without
  // moving focus or pressing a key. Lengths only, never a value.
  for (const box of ${JSON.stringify([...(call.emptyBoxes ?? [])].reverse())})
    await fields[box].locator.evaluate(clearInput, undefined, { timeout: ${elementReadMs} }, true);
  // Emptied only when it holds something: Playwright clears visible fields with a Delete key. A field
  // that still holds something then, or once it took the focus, as one whose page puts back what it
  // held (a remembered username, a refused password or code), takes no typing: the host never types
  // a value after what a field holds (\`emptiedFields\`). Whether it holds something, never a value.
  const holding = (rule) => field.evaluate((element, rule) => typeof element.value === "string" && (rule === "mask" ? /[\\p{L}\\p{N}]/u.test(element.value) : element.value.length > 0), rule, { timeout: ${elementReadMs} });
  const emptied = emptiedFields[${call.index}];
  const notEmptied = { focused: false, unfocused: { emptied: false }, located: fieldLocated, url: primary.url() };
  if (await holding("any")) {
    if (layoutOnly) await field.evaluate(clearInput, true, { timeout: ${elementReadMs} }, true);
    else await field.fill("", { timeout: 5000 });
    if (emptied !== null && (await holding(emptied))) return notEmptied;
  }
  const focus = () => field.focus({ timeout: 5000 });
  const takeFocus = ${call.row === undefined ? "focus" : "() => layoutOnly ? focus() : field.click({ timeout: 5000 })"};
  await takeFocus();
  if (emptied !== null && (await holding(emptied))) return notEmptied;
  // Keep this original-node binding in Patchright's isolated world, inaccessible to page code.
  // The tag of the element that holds the focus instead, if another does: the deepest one, read
  // through open shadow roots; a closed root shows only its host. A look \`again\` binds only the
  // very node, in the very document, that the first look found.
  const look = (again) => field.evaluate((element, [key, questionRequired, mark, again, layoutOnly]) => {
    const holdsFocus = ${holdsFocusCode};
    const fits = ${codeInputInLayoutCode};
    const seen = key + ":seen";
    if ((layoutOnly && !fits(element)) || !holdsFocus(element) || (again && element[seen] !== element.ownerDocument)) {
      if (!again) Object.defineProperty(element, seen, { value: element.ownerDocument, configurable: true });
      let active = element.ownerDocument.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active === null ? "none" : active.tagName.toLowerCase();
    }
    const binding = { document: element.ownerDocument, frame: element.ownerDocument.defaultView, questionRequired };
    Object.defineProperty(element, key, { value: binding, configurable: true });
    if (mark !== null) Object.defineProperty(element, mark, { value: element.ownerDocument, configurable: true });
    // Transfer the guard through this frame's isolated world; no value is involved.
    if (questionRequired) Object.defineProperty(element.ownerDocument.defaultView, key, { value: binding, configurable: true });
    element.setAttribute(key, "");
    return null;
  }, [${JSON.stringify(call.bindingKey)}, question !== undefined, ${JSON.stringify(call.mark ?? null)}, again, layoutOnly], { timeout: ${elementReadMs} }, true);
  let activeTag = await look(false);
  // A field the focus did not stay in, as on a screen still moving in, is focused once more when
  // it is editable, visible and stable, within 5 s, and checked as before: what it holds, then the
  // focus, by that look again. Otherwise it stays refused as first found.
  const ready = async () => {
    const until = Date.now() + 5000;
    const handle = await field.elementHandle({ timeout: 5000 });
    try {
      for (const state of ["visible", "editable", "stable"])
        await handle.waitForElementState(state, { timeout: Math.max(1, until - Date.now()) });
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  };
  if (!layoutOnly && activeTag !== null && (await ready().then(() => true, () => false))) {
    await takeFocus().catch(() => undefined);
    const held = emptied === null ? false : await holding(emptied).catch(() => undefined);
    if (held === true) return notEmptied;
    if (held === false && (await look(true).catch(() => activeTag)) === null) activeTag = null;
  }
  // The row's other boxes, each bound as the first was, but whether or not it holds the focus.
  if (activeTag === null)
    for (const { index, bindingKey } of ${JSON.stringify(call.row ?? [])})
      await fields[index].locator.evaluate((element, key) => {
        Object.defineProperty(element, key, {
          value: { document: element.ownerDocument, frame: element.ownerDocument.defaultView, questionRequired: false },
          configurable: true,
        });
        element.setAttribute(key, "");
      }, bindingKey, { timeout: ${elementReadMs} }, true);
  if (activeTag === null && question !== undefined) {
    await question.locator.evaluate((element, { key, text }) => {
      const scope = element.ownerDocument.defaultView;
      const binding = scope[key];
      delete scope[key];
      if (!binding) throw new Error("Question binding unavailable");
      const readQuestionText = ${questionTextCode};
      binding.checkQuestion = () => readQuestionText(element) === text;
    }, { key: ${JSON.stringify(call.bindingKey)}, text: question.text }, { timeout: ${elementReadMs} }, true);
  }
  return activeTag === null
    ? { focused: true, located: fieldLocated, url: primary.url(), document: await documentStart() }
    : { focused: false, unfocused: { activeTag }, located: fieldLocated, url: primary.url() };
} catch (error) {
  const focusError = error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : "unknown";
  return { focused: false, unfocused: { focusError }, located: fieldLocated, url: primary.url() };
} finally {
  if (question !== undefined) await field.evaluate((element, key) => {
    delete element.ownerDocument.defaultView[key];
  }, ${JSON.stringify(call.bindingKey)}, { timeout: 1000 }, true).catch(() => undefined);
}`;
  if (call.kind === "untick")
    return `try {
  // Each checkbox named as one of the choices ends unticked, however the page shows it now: under
  // an overlay, hidden from the accessibility tree or disabled. One still ticked is clicked through
  // its label, as a person clicks the picture over a hidden box, else clicked in the page, which no
  // overlay catches, and a disabled box is unticked in place with the events a click fires.
  const { field, bound, origin } = await boundChoiceField(0);
  const boxes = await field.evaluateHandle(${choiceBoxesCode}, ${JSON.stringify(call.choices)});
  const ticked = () => boxes.evaluate((all) => all.map((box) => box instanceof HTMLInputElement ? box.checked : box.getAttribute("aria-checked") === "true"));
  for (const [place, on] of (await ticked()).entries()) {
    if (!on) continue;
    const label = (await boxes.evaluateHandle((all, place) => {
      const box = all[place];
      return box instanceof HTMLInputElement && !box.disabled && box.labels?.length ? box.labels[0] : null;
    }, place)).asElement();
    if (label !== null) await (await bound(label)).click({ timeout: 1000 }).catch(() => undefined);
    await boxes.evaluate((all, { place, origin }) => {
      const box = all[place];
      if (!box.isConnected || box.ownerDocument !== document || self.origin !== origin)
        throw new Error("The choice or its document changed");
      if (box instanceof HTMLInputElement ? !box.checked : box.getAttribute("aria-checked") !== "true") return;
      if (!(box instanceof HTMLInputElement && box.disabled)) return box.click();
      box.checked = false;
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new Event("change", { bubbles: true }));
    }, { place, origin });
  }
  return (await ticked()).some((on) => on)
    ? { chosen: false, url: primary.url() }
    : { chosen: true, url: primary.url(), document: await documentStart() };
} catch {
  return { chosen: false, url: primary.url() };
}`;
  if (call.kind === "choose")
    return `try {
  // The checkboxes as found now, each picked by its own name; a name no checkbox or several hold
  // picks nothing. Each ends ticked when the code names it and unticked otherwise. One with a label
  // is clicked through it, as a person clicks the picture over a hidden box. Its failure says
  // nothing more.
  const { field, bound } = await boundChoiceField(${call.index});
  const found = await field.evaluateHandle(${choicesCode});
  const names = await found.evaluate((read) => read?.names ?? null);
  const picked = ${JSON.stringify(call.names)};
  const at = picked.map((pick) => (names?.indexOf(pick) === names?.lastIndexOf(pick) ? (names?.indexOf(pick) ?? -1) : -1));
  if (names === null || at.includes(-1)) return { chosen: false, url: primary.url() };
  const ticked = () => found.evaluate((read) => read.choices.map((choice) => choice instanceof HTMLInputElement ? choice.checked : choice.getAttribute("aria-checked") === "true"));
  const wanted = names.map((_, place) => at.includes(place));
  for (const [place, on] of (await ticked()).entries()) {
    if (on === wanted[place]) continue;
    const target = await found.evaluateHandle((read, place) => {
      const choice = read.choices[place];
      return choice instanceof HTMLInputElement && choice.labels?.length ? choice.labels[0] : choice;
    }, place);
    await (await bound(target.asElement())).click({ timeout: 5000 });
  }
  const after = await ticked();
  if (after.some((on, place) => on !== wanted[place])) return { chosen: false, url: primary.url() };
  return { chosen: true, url: primary.url(), document: await documentStart() };
} catch {
  return { chosen: false, url: primary.url() };
}`;
  if (call.kind === "option") return optionCode(call.index, call.at, call.digest);
  if (call.kind === "date")
    return `try {
  // A date goes into whatever date control the page has, in the format the field takes.
  const { field, bound } = await boundChoiceField(${call.index});
  await fillDate(field, ${JSON.stringify(call.iso)}, ${JSON.stringify(call.format)}, {
    timeout: 5000,
    bindOption: async (option) => bound(await option.elementHandle({ timeout: 5000 })),
  });
  return { dated: true, url: primary.url(), document: await documentStart() };
} catch {
  return { dated: false, url: primary.url() };
}`;
  return `${call.look === true ? "return { submit: \"none\", url: primary.url() };\n" : ""}if (submit === null) return { submit: "none", url: primary.url() };
// Disabled as Playwright's own click judges it, read where page code cannot redefine the answer,
// or inert, which a page may lift once the fields hold input as it may enable a disabled one.
if (submit.inert || (await submit.locator.isDisabled({ timeout: 5000 })))
  return { submit: "disabled", url: primary.url() };
const guardKey = ${JSON.stringify(call.guardKey)};
const guardCall = ${JSON.stringify(call.guardCall)};
const secretMatch = ${JSON.stringify(call.secretMatch)};
const fieldGet = ${JSON.stringify(call.fieldGet)};
// None once the page lost them: then a secret any action holds is refused, as if none held it before.
const exempt = ${JSON.stringify(call.exempt)};
const inspected =
  exempt ?? (await kept(${JSON.stringify(call.inspection ?? null)}))?.destinations ?? [];
const actionOrigins = [judged.submit, ...judged.fields].flatMap((target) =>
  (target?.actions ?? []).flatMap((action) => {
    const origin = URL.parse(action)?.origin;
    return origin === undefined || origin === "null" ? [] : [origin];
  }),
);
const submitHandle = await submit.locator.elementHandle({ timeout: 5000 });
const submitFrame = await submitHandle.ownerFrame();
const guarded = [];
for (const [index, field] of fields.entries()) {
  const handle = await field.locator.elementHandle({ timeout: 5000 });
  // Only the form the host's click submits, judged GET, submits by GET: the
  // methods as judged, not as read now, which page code could have changed since the recheck.
  const guarding = await handle.evaluate(${submissionGuardCode}, {
    key: guardKey,
    call: guardCall,
    actions: inspected,
    actionOrigins,
    match: secretMatch[index] ?? null,
    submit: (await handle.ownerFrame()) === submitFrame ? submitHandle : null,
    submitInForm: ${JSON.stringify(call.submitInForm)},
    submitGet: ${JSON.stringify(call.submitGet)},
    fieldGet: fieldGet[index] === true,
    scriptSubmit: ${JSON.stringify(call.scriptSubmit === true)},
  });
  if (guarding) guarded.push(handle);
}
// Read through the same handles, so in the guard's own world; a document that left has none.
const refusedSubmission = async () => {
  for (const handle of guarded) {
    const refused = await handle
      .evaluate((field, { key, call }) => {
        const guard = field.ownerDocument.defaultView[key];
        return guard?.call === call ? guard.refused : null;
      }, { key: guardKey, call: guardCall })
      .catch(() => null);
    if (refused) return refused;
  }
  return null;
};
${pageControlsCode}
const words = (text) => text.replace(/\\s+/g, " ").trim();
const hasAlert = (alerts, text) => alerts.some((alert) => words(alert) === words(text));
// The alert text the page shows before the click, so the host counts only what the submit brought:
// read only for a host that counts, and never past a short bound, so no frame holds the click back.
const alertsBefore = ${
    call.alertsBefore === true
      ? `await Promise.race([
  pageControls(true).then((found) => found.alerts, () => null),
  new Promise((resolve) => setTimeout(() => resolve(null), ${alertsBeforeMs})),
])`
      : "null"
  };
// Short text nothing marks as an alert, in the main frame and the submit's own: for the same hosts,
// and started only once that read is done, which a slow page would otherwise lose. A watch that
// starts too late names nothing and is ended as it starts.
let passingTexts = [];
const endWatches = (watches) =>
  Promise.all(watches.map((watch) => watch.evaluate((text) => text.end()).catch(() => []).finally(() => watch.dispose().catch(() => undefined))));
// Ends the watches and returns the text that passed, waiting only so long for a frame that is slow.
const endPassing = async () => {
  const watches = passingTexts;
  passingTexts = [];
  if (watches.length === 0) return [];
  const ended = await Promise.race([endWatches(watches), new Promise((resolve) => setTimeout(() => resolve([]), ${passedUnmarkedMs}))]);
  return ended.flat();
};
${
    call.alertsBefore === true
      ? `if (alertsBefore !== null) {
  const starting = Promise.all([...new Set([primary.mainFrame(), submitFrame])].map((frame) =>
    frame.evaluateHandle(${watchPassingTextCode(3 * call.settleMs + 30_000)}, frame === submitFrame ? submitHandle : null).catch(() => null)))
    .then((watches) => watches.filter((watch) => watch !== null));
  const started = await Promise.race([starting, new Promise((resolve) => setTimeout(() => resolve(null), ${passingBeforeMs}))]);
  if (started === null) void starting.then(endWatches);
  else passingTexts = started;
}`
      : ""
  }
// The alert text the page did not show before the click and showed while the host waited for it to
// settle, since a message may be gone again by then: read beside that wait, which it never
// lengthens, and only for a host that counts and whose read before the click finished. Newest
// last, and only the newest, as a progress text that keeps changing shows many.
const shownMeanwhile = [];
const clickedIn = alertsBefore === null ? undefined : await documentStart();
let settling = clickedIn !== undefined;
const watchAlerts = async () => {
  while (settling) {
    const found = await pageControls(true).catch(() => null);
    if (!settling) return;
    for (const text of found?.alerts ?? [])
      if (!hasAlert(alertsBefore, text) && !hasAlert(shownMeanwhile, text)) shownMeanwhile.push(text);
    if (shownMeanwhile.length > ${shownMeanwhileLimit}) shownMeanwhile.splice(0, shownMeanwhile.length - ${shownMeanwhileLimit});
    await new Promise((resolve) => setTimeout(resolve, ${alertsEveryMs}));
  }
};
const watchPassing = async () => {
  while (settling && passingTexts.length > 0) {
    await Promise.all(passingTexts.map((watch) => watch.evaluate((text) => text.look()).catch(() => undefined)));
    if (settling) await new Promise((resolve) => setTimeout(resolve, ${alertsEveryMs}));
  }
};
const nextNavigation = () =>
  primary
    .waitForEvent("framenavigated", { predicate: (frame) => frame === primary.mainFrame(), timeout: ${call.settleMs} })
    .then(() => true, () => false);
let navigated = nextNavigation();
// Whether a request for a navigation of the main frame went out from the click on, as a form's
// submission sends, and whether such a navigation committed since.
let requested = false;
let committed = false;
const noteRequest = (request) => {
  try {
    if (request.isNavigationRequest() && request.frame() === primary.mainFrame()) requested = true;
  } catch {}
};
const noteCommit = (frame) => {
  if (frame === primary.mainFrame()) committed = true;
};
// The origin of each navigation of the main frame from the click until the page settled, in order,
// server redirects included, and the page's address at the click: where the page went on its own
// from the host's submit, and from where.
const clickedFrom = primary.url();
const hops = [];
const noteHop = (request) => {
  try {
    if (request.isNavigationRequest() && request.frame() === primary.mainFrame())
      hops.push(new URL(request.url()).origin);
  } catch {}
};
// Whether a request other than a navigation, a fetch, an XHR or a POST, left the page from the
// press of a submit key until the page settled, as a page's own script sends a code on a key.
let requestSent = false;
const noteSent = (request) => {
  try {
    if (!request.isNavigationRequest() && (request.method() === "POST" || ["fetch", "xhr"].includes(request.resourceType())))
      requestSent = true;
  } catch {}
};
// An answer the call returns before the page settled, once it stopped noting navigations and
// watching the page's text.
const unwatched = async (answer) => {
  primary.off("request", noteHop);
  primary.off("request", noteSent);
  await endPassing();
  return answer;
};
primary.on("request", noteRequest);
primary.on("request", noteHop);
if (submitKey !== null) primary.on("request", noteSent);
primary.on("framenavigated", noteCommit);
let late = false;
// "keyboard" once the host pressed Enter on the submit itself, which activates it as a click does
// and which no element over it can catch; "click_layer" once it clicked the site's own control
// over the submit as the submit; "behind_consent" once its script's click reached a submit under a
// consent platform's banner.
let via = null;
// Presses the submit from the keyboard only once focus landed on that same element; false, having
// pressed nothing, when focus went anywhere else.
const pressSubmit = async () => {
  const focused = await submitHandle
    .evaluate((element) => {
      element.focus({ preventScroll: true });
      let active = element.ownerDocument.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active === element;
    })
    .catch(() => false);
  if (!focused) return false;
  via = "keyboard";
  navigated = nextNavigation();
  await submitHandle.press("Enter", { timeout: 5000 });
  return true;
};
// Clicks the submit by script when a consent platform's banner alone sits over it; false, having
// clicked nothing, otherwise (behindConsentCode). Throws for a click the page stopped before the
// submit, or whose call lost its answer, with "scripted" set: page code may have acted on it, so the
// submit is neither clicked nor surely unsent. Only a submit in the main frame, where the banner is.
let scripted = false;
const clickBehindConsent = async () => {
  if (submitFrame !== primary.mainFrame()) return false;
  await submitHandle.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
  const navigates = nextNavigation();
  scripted = true;
  const clicked = await submitHandle.evaluate(${behindConsentCode});
  if (clicked === null) {
    scripted = false;
    return false;
  }
  if (clicked === "stopped") throw new Error("The page stopped the click before the submit.");
  via = "behind_consent";
  navigated = navigates;
  return true;
};
// Clicks the submit's centre as a person's pointer does, only when the site's own control with the
// submit's name sits there, in the submit's form or dialog (clickLayerCode); false, having
// clicked nothing, otherwise. Only a submit in the main frame: the check reads the submit's own
// frame, and a parent page's element over that frame would take a mouse click there instead.
const clickLayer = async () => {
  if (submitFrame !== primary.mainFrame()) return false;
  await submitHandle.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
  const layered = await submitHandle.evaluate(${clickLayerCode}).catch(() => false);
  const box = layered ? await submitHandle.boundingBox().catch(() => null) : null;
  if (box === null) return false;
  via = "click_layer";
  navigated = nextNavigation();
  await primary.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  return true;
};
try {
  // A method chosen from a native select: the browser's own select action, which fires the page's
  // change handler.
  if (submitOption !== null) await submit.locator.selectOption({ value: submitOption }, { timeout: 5000 });
  // A submit key goes to the last field, which stands as the submit and submits its own form.
  else if (submitKey !== null) await submit.locator.press(submitKey, { timeout: 5000 });
  else if (
    !(
      (submitVia === "keyboard" && (await pressSubmit())) ||
      (submitVia === "click_layer" && (await clickLayer()))
    )
  )
    await submit.locator.click({ timeout: 5000 });
} catch (error) {
  // Playwright's click waits, inside its own timeout, for the navigation it started to commit, which
  // a slow chain of redirects can outlast. One whose request for the main frame went out reached
  // the page, whatever the site answered: the host goes on as after any click, never to click again.
  if (requested) late = true;
  else {
    // Playwright names an element that intercepts pointer events when another sits over the
    // submit, and never dispatches the click then: blocked, by the element at the submit's centre.
    const intercepted =
      submitKey === null && via === null && error instanceof Error && error.message.includes("intercepts pointer events");
    const blockedBy = intercepted
      ? await submit.locator.evaluate(${coveringCode}, undefined, { timeout: ${elementReadMs} }).catch(() => null)
      : null;
    if (blockedBy === null) return unwatched({ submit: "failed", url: primary.url() });
    // The site's own control over the submit, with its name, in its form or dialog, is clicked as
    // the submit on any call. Otherwise, for a host that asks, one a consent platform's banner
    // alone covers is clicked by script; and, on a click again, the covered submit is pressed from
    // the keyboard. The element over it is never clicked. Any other call reports it blocked, so a
    // covering notice is dismissed first.
    try {
      if (
        !(await clickLayer()) &&
        (!${JSON.stringify(call.clickBehindConsent === true)} || !(await clickBehindConsent())) &&
        (!${JSON.stringify(call.pressCovered === true)} || !(await pressSubmit()))
      )
        return unwatched({ submit: "blocked", blockedBy, url: primary.url() });
    } catch {
      if (!requested) return unwatched({ submit: "failed", ...(scripted ? { clicked: true } : {}), url: primary.url() });
      late = true;
    }
  }
} finally {
  primary.off("request", noteRequest);
  primary.off("framenavigated", noteCommit);
}
// Such a click's navigation gets the settle wait from here to commit, as a click's own gets.
const lateCommit = !late
  ? false
  : committed ||
    primary
      .waitForEvent("framenavigated", { predicate: (frame) => frame === primary.mainFrame(), timeout: ${call.settleMs} })
      .then(() => true, () => false);
let submission = await refusedSubmission();
if (submission === null) {
  void watchAlerts();
  void watchPassing();
}
const moved = submission === null && ((await navigated) || (await lateCommit));
settling = false;
if (moved)
  await primary.waitForLoadState("domcontentloaded", { timeout: ${call.settleMs} }).catch(() => undefined);
primary.off("request", noteHop);
primary.off("request", noteSent);
submission ??= await refusedSubmission();
if (submission !== null) {
  await endPassing();
  return { submission, url: primary.url() };
}
const settled = await documentStart();
const settledTitle = await primary.title().catch(() => undefined);
// What the page shows once the submit settled, never a value, for the minter's next step.
const controls = await pageControls().catch(() => null);
const newAlerts =
  controls === null || alertsBefore === null ? null : controls.alerts.filter((text) => !hasAlert(alertsBefore, text)).length;
// The messages that showed and went again while the main frame kept the document it had at the
// click: a new one there, at any time before the controls were read, names none. A sign-in form in
// an iframe may load a new document with the main frame's unchanged, so a message of the frame's
// earlier document may still be named. A full list may leave out one that still shows, so none is named
// beside it.
const passed = controls === null || controls.alerts.length >= ${pageAlertsLimit} ? [] : shownMeanwhile.filter((text) => !hasAlert(controls.alerts, text));
const passedAlerts = passed.length > 0 && (await documentStart()) === clickedIn ? passed.slice(-${passedAlertsLimit}) : [];
// Kept in each document itself, so one that left names none, and neither does any beside a new main
// document. A frame that answers late names none either, and words an alert still shows aren't gone.
const unmarked = (await endPassing()).filter((text) => controls !== null && !controls.alerts.some((alert) => words(alert).includes(words(text))));
const passedUnmarked = unmarked.length > 0 && (await documentStart()) === clickedIn ? unmarked.slice(-${passedUnmarkedLimit}) : [];
return {
  submit: "clicked",
  ...(via === null ? {} : { via }),
  ...(requestSent ? { requestSent: true } : {}),
  url: primary.url(),
  navigated: {
    clicked: clickedFrom,
    origins: hops,
    ...(settled === undefined ? {} : { document: settled }),
    ...(typeof settledTitle === "string" ? { title: settledTitle } : {}),
  },
  ...(controls === null
    ? {}
    : {
        controls: {
          ...controls,
          ...(newAlerts === null ? {} : { newAlerts }),
          ...(passedAlerts.length === 0 ? {} : { passedAlerts }),
          ...(passedUnmarked.length === 0 ? {} : { passedUnmarked }),
        },
      }),
};`;
};

/**
 * Page code: `keySubmit` stands a step's last field in as its submit when the step submits with a
 * key: the field's own place and destinations (its form's action and method, every form action and
 * method its controls could submit with), described for Guardian as that form, by its own name,
 * id and label and its method, never a value; how many submit controls the form shows; and how
 * many fields hold a value, shown or not (`filled`), in the outermost document its page can read
 * and each frame and open shadow root in it: a box that takes typing, an editable element with text,
 * or a select whose choice is not the page's own default; and how many of those are password boxes
 * (`passwords`). A field in no form submits nothing (`submitMethod` null), which the host refuses
 * but for a replay's key in a code box (`codeKey`).
 */
const keySubmitCode = `const othersFilled = ({ filled, passwords, target: { documentOrigin } }) => {
  const own = fields.filter(({ target }) => target.empty === false && target.documentOrigin === documentOrigin);
  return {
    otherFilled: filled > own.length,
    otherPassword: passwords > own.filter(({ described }) => described.type === "password").length,
  };
};
const keySubmit = async (field) => {
  const { filled, passwords, form } = await field.locator.evaluate((element) => {
    let outer = element.ownerDocument.defaultView;
    while (outer.parent !== outer) {
      try { if (!outer.parent.document) break; } catch { break; }
      outer = outer.parent;
    }
    const untyped = ["hidden", "submit", "button", "checkbox", "radio", "file", "image", "reset", "range", "color"];
    const changed = (select) => {
      const options = [...select.options];
      const marked = options.filter((option) => option.defaultSelected);
      const first = options.find((option) => !option.disabled && option.parentElement?.disabled !== true);
      const usual = select.multiple ? marked : marked.length > 0 ? marked.slice(-1) : select.size > 1 || !first ? [] : [first];
      const chosen = options.filter((option) => option.selected);
      return chosen.some((option) => !usual.includes(option));
    };
    const holds = (box) => {
      if (box.localName === "select") return changed(box);
      if (box.localName === "input" || box.localName === "textarea")
        return !untyped.includes(box.type) && (box.value !== "" || box.matches(":autofill"));
      const edited = box.hasAttribute("contenteditable") ||
        (box.localName === "body" && box.ownerDocument.designMode === "on");
      return edited && box.isContentEditable && box.textContent.trim() !== "";
    };
    let filled = 0;
    let passwords = 0;
    const roots = [outer.document];
    for (const root of roots)
      for (const box of root.querySelectorAll("*")) {
        if (holds(box)) {
          filled += 1;
          if (box.localName === "input" && box.type === "password") passwords += 1;
        }
        if (box.shadowRoot) roots.push(box.shadowRoot);
        if ((box.localName === "iframe" || box.localName === "frame") && box.contentDocument) roots.push(box.contentDocument);
      }
    const associated =
      "form" in element && element.form instanceof HTMLFormElement ? element.form : element.closest("form");
    if (associated === null) return { filled, passwords, form: null };
    const controls = Array.from(
      Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(associated),
    );
    const submitter = (control) =>
      (control instanceof HTMLButtonElement && control.type === "submit") ||
      (control instanceof HTMLInputElement && ["submit", "image"].includes(control.type));
    const shows = (control) => {
      const box = control.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && control.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    };
    return { filled, passwords, form: {
      name: associated.getAttribute("name"),
      id: associated.getAttribute("id"),
      ariaLabel: associated.getAttribute("aria-label"),
      submitControls: controls.filter((control) => submitter(control) && shows(control)).length,
    } };
  }, undefined, { timeout: ${elementReadMs} });
  return {
    ...field,
    submitControls: form?.submitControls ?? 0,
    filled,
    passwords,
    described: {
      tag: "form",
      role: null,
      formMethod: field.target.submitMethod,
      type: null,
      name: clip(form?.name ?? null),
      id: clip(form?.id ?? null),
      autocomplete: null,
      inputmode: null,
      label: null,
      placeholder: null,
      ariaLabel: clip(form?.ariaLabel ?? null),
      text: null,
    },
  };
};`;

/**
 * Page code for a fill call: when the primary page's document began loading, which tells one
 * document from the next. A new document changes it; a pushState, a redraw or a reload of a frame
 * never does. Undefined when the page cannot say, as while it loads.
 */
const documentStartCode = `const documentStart = () =>
  primary.mainFrame().evaluate(() => performance.timeOrigin).catch(() => undefined);`;

/**
 * Page code: the pages `opener` opened that are still open on an origin of `origins`, page code for
 * an array of origins, oldest first, as `name`.
 */
export const openPopupsCode = (opener: string, origins: string, name: string) => `const ${name} = [];
for (const candidate of context.pages()) {
  if (candidate === ${opener} || candidate.isClosed()) continue;
  if (await candidate.opener() !== ${opener}) continue;
  let origin;
  try { origin = new URL(candidate.url()).origin; } catch { continue; }
  if (${origins}.includes(origin)) ${name}.push(candidate);
}`;

/** Resolves only a real child of the stable primary opener, on the recorded origin. */
export const autofillPageCode = (targetId: string, popup: AutofillPopup | undefined) =>
  popup === undefined
    ? primaryPageCode(targetId)
    : `${pageCode(targetId, "opener")}
const popupOrigin = ${JSON.stringify(popup.origin)};
${openPopupsCode("opener", "[popupOrigin]", "matches")}
if (matches.length !== 1) return {
  error: matches.length === 0 ? "popup_missing" : "popup_ambiguous", target: "popup"
};
const primary = matches[0];
`;

/**
 * The question selector a step call reads for a field: a private answer's question, which every
 * call reads and the fill checks has not changed before it types the answer, and, at inspection
 * only, a code's instruction, which the host puts in the code question and never checks again,
 * since a screen may count down its time in it.
 */
const questionRead = (
  field: { readonly slot?: string | undefined; readonly questionSelector?: string | undefined },
  inspection: boolean,
) =>
  field.slot === "private_answer" || (inspection && field.slot === "code")
    ? (field.questionSelector ?? null)
    : null;

/**
 * Inspection page code, with `selectors` bound, once every control was found: each field at
 * `checked`, the ones a host's own card fill types, must be a CSS selector that matches exactly one
 * editable input or select across the tab's frames, itself or inside an element it matches, as
 * that fill finds it. The first that isn't is `hostFillUnsupported`, which the host refuses after
 * its own checks. It only reads each frame's document.
 */
const hostFillSelectorsCode = (checked: readonly number[]) =>
  checked.length === 0
    ? ""
    : `const cssFields = ${JSON.stringify(checked)};
// Each field's editable matches across the frames so far; null once a frame read it as no CSS.
const editableMatches = cssFields.map(() => 0);
for (const frame of primary.frames()) {
  let counts;
  // A frame the page took away mid-search, such as an ad slot, is skipped, as locate skips it. One
  // that navigated mid-search is read again, up to three times.
  for (let attempt = 1; counts === undefined && !frame.isDetached(); attempt++) {
    try {
      counts = await frame.evaluate((list) => list.map((selector) => {
        let matched;
        try {
          matched = document.querySelectorAll(selector);
        } catch {
          return null;
        }
        const editable = "input:read-write, select:enabled";
        const found = new Set();
        for (const element of matched) {
          if (element.matches(editable)) found.add(element);
          for (const inside of element.querySelectorAll(editable)) found.add(inside);
        }
        return found.size;
      }), cssFields.map((index) => selectors[index]));
    } catch (error) {
      if (attempt === 3 && !frame.isDetached()) throw error;
    }
  }
  if (counts === undefined) continue;
  counts.forEach((count, at) => {
    const sum = editableMatches[at];
    editableMatches[at] = count === null || sum === null ? null : sum + count;
  });
}
const hostFillUnsupported = cssFields.find((_, at) => editableMatches[at] !== 1);
`;

const cardTopCode = ({ siteOrigin, checkoutOrigins }: {
  readonly siteOrigin: string;
  readonly checkoutOrigins: readonly string[];
}) => {
  const domain = siteDomain(siteOrigin);
  const site = URL.parse(siteOrigin);
  const siteHost = site?.protocol === "https:" && site.origin === siteOrigin ? site.hostname : undefined;
  const onSite = domain === undefined
    ? `(host) => host === ${JSON.stringify(siteHost)}`
    : hostOnSiteSource(domain);
  return `const cardOnSite = ${onSite};
const checkCardTop = () => {
  const url = primary.url();
  const top = URL.parse(url);
  if (top !== null && (
    (top.protocol === "https:" && cardOnSite(top.hostname.replace(/\\.+$/, ""))) ||
    ${JSON.stringify(checkoutOrigins)}.includes(top.origin)
  )) return null;
  return { topDocumentRefused: true, url };
};
const beforeLocate = checkCardTop();
if (beforeLocate !== null) return beforeLocate;`;
};

/**
 * One host call for a step: its inspection, or with `fill`, one call of its fill. What it finds,
 * the page keeps under `observed`; a fill call compares against what it kept under `judged`. An
 * inspection also checks the selectors of the fields at `hostFilled` (`hostFillSelectorsCode`).
 */
export const autofillStepCode = (
  targetId: string,
  step: {
    readonly fields: readonly {
      readonly selector: string;
      readonly slot?: string | undefined;
      readonly accepts?: readonly string[] | undefined;
      readonly questionSelector?: string | undefined;
    }[];
    readonly submit?: string | undefined;
    readonly submitKey?: string | undefined;
    readonly codeKey?: string | undefined;
    readonly submitVia?: string | undefined;
    readonly option?: string | undefined;
    readonly popup?: AutofillPopup | undefined;
    readonly dismiss?: string | undefined;
  },
  observed: string,
  fill?: {
    readonly popupTargetId?: string | undefined;
    readonly call: AutofillFillCall;
    readonly judged: string | undefined;
    /** The fields the host typed that must still hold something before the call acts. */
    readonly check: readonly number[];
    /** The fill's id for where the page was as each field was typed. */
    readonly typedAt: string;
    readonly cardTop?: {
      readonly siteOrigin: string;
      readonly checkoutOrigins: readonly string[];
    } | undefined;
  },
  hostFilled: readonly number[] = [],
  requiredLeftOf?: number,
) => `${autofillPageCode(targetId, step.popup)}
let popupTargetId;
${
  step.popup === undefined
    ? ""
    : `const authTargetSession = await context.newCDPSession(primary);
try { popupTargetId = (await authTargetSession.send("Target.getTargetInfo")).targetInfo.targetId; }
finally { await authTargetSession.detach(); }
${fill === undefined ? "" : `if (popupTargetId !== ${JSON.stringify(fill.popupTargetId)}) return {error:"target_changed", target:"popup"};`}`
}
${formControlsCode}
${locateCode}
${documentStartCode}
${fill?.cardTop === undefined ? "" : cardTopCode(fill.cardTop)}
const observed = ${JSON.stringify(observed)};
const selectors = ${JSON.stringify(step.fields.map((field) => field.selector))};
const questionSelectors = ${JSON.stringify(step.fields.map((field) => questionRead(field, fill === undefined)))};
const codeSlots = ${JSON.stringify(step.fields.map((field) => field.slot === "code"))};
// What a field may hold once emptied and focused, before the host types into it: a phone field
// its own mask, such as a calling code, which its typing allows for (null); a password or private
// answer nothing ("any"); every other field, whose value is letters and digits, a mask with no
// letter or digit, such as "______" for a code or "__ / __" for a card expiry, which a mask script
// may write once the field takes the focus and which holds no earlier value ("mask"). A mask with
// letters, such as "mm/yy", counts as a value.
const emptiedFields = ${JSON.stringify(step.fields.map((field) => (phoneSlots.has(field.slot) ? null : strictSlots.has(field.slot ?? "") ? "any" : "mask")))};
const submitSelector = ${JSON.stringify(step.submit ?? null)};
const submitKey = ${JSON.stringify(step.codeKey ?? step.submitKey ?? null)};
const submitVia = ${JSON.stringify(step.submitVia ?? null)};
const submitOption = ${JSON.stringify(step.option ?? null)};
const dismissSelector = ${JSON.stringify(step.dismiss === undefined || frameCrossing(step.dismiss) || (fill !== undefined && fill.call.kind !== "dismiss") ? null : step.dismiss)};
// Whether the step's dismiss shows now, read once, only for a control not found (\`locate\`).
// Only inspection and the dismiss call itself look under it: typing and the submit never do.
let dismissShows;
const covered =
  dismissSelector === null ? undefined : async () => (dismissShows ??= !("error" in (await locate(dismissSelector))));
// Every control is found first, then read in one pass (readControls). A control that is not found
// ends the call at once, after the no-wait read of the ones found before it (checkReads).
const foundFields = [];
for (let index = 0; index < selectors.length; index++) {
  const foundField = await locate(selectors[index], questionSelectors[index], undefined, covered, codeSlots[index]);
  if ("error" in foundField) {
    await checkReads(foundFields);
    return { ...foundField, target: index, url: primary.url()${fill?.call.kind === "submit" ? ", document: await documentStart()" : ""} };
  }
  foundFields.push(foundField);
}
const foundSubmit =
  (submitKey !== null && foundFields.length > 0) || submitSelector === null
    ? null
    : await locate(submitSelector, undefined, foundFields, covered);
if (foundSubmit !== null && "error" in foundSubmit) {
  await checkReads(foundFields);
  return { ...foundSubmit, target: "submit", url: primary.url()${fill?.call.kind === "submit" ? ", document: await documentStart()" : ""} };
}
const readFound = await readControls(foundSubmit === null ? foundFields : [...foundFields, foundSubmit]);
const fields = readFound.slice(0, foundFields.length);
${codeChoicesCode}
${keySubmitCode}
const submit =
  submitKey !== null && fields.length > 0
    ? await keySubmit(fields[fields.length - 1])
    : foundSubmit === null
      ? null
      : readFound[foundFields.length];
// A method chosen from a native select: the select must list its option, or nothing is chosen.
if (
  submitOption !== null &&
  submit !== null &&
  !(await submit.locator
    .evaluate((element, value) => element instanceof HTMLSelectElement && Array.from(element.options).some((option) => option.value === value), submitOption, { timeout: ${elementReadMs} })
    .catch(() => false))
)
  return { error: "not_found", target: "submit", located: submit.located, url: primary.url() };
const located = { fields: fields.map((field) => field.located), submit: submit === null ? null : submit.located };
${fill === undefined ? `${hostFillSelectorsCode(hostFilled)}${inspectCode(hostFilled.length > 0, step.fields.map(takesPhone), requiredLeftOf)}` : fillCallCode(fill.call, fill.judged, fill.check, fill.typedAt, fill.cardTop !== undefined)}`;

/** What named a control when the host inspected it, each as `clip` keeps it. */
export interface ControlIdentity {
  readonly label: string | null;
  readonly ariaLabel: string | null;
  readonly placeholder: string | null;
  readonly type: string | null;
  readonly autocomplete: string | null;
  readonly name: string | null;
  readonly id: string | null;
}

/**
 * Page code: `firstShowing(frames, shows)`, the first of the frames, in their order, that `shows`
 * answers true for, or null. A frame in the page whose read throws, as one that detaches or
 * navigates as the host reads it, such as an ad's, shows nothing, and the next frame is read. The
 * page's own document fails the read as before.
 */
export const firstShowingCode = `
const firstShowing = async (frames, shows) => {
  for (const frame of frames) {
    try {
      if (await shows(frame)) return frame;
    } catch (error) {
      if (frame.parentFrame() === null) throw error;
    }
  }
  return null;
};`;

/** What `autofillSignedInCode` answers. */
export const SignedInPage = Schema.Struct({
  url: Schema.String,
  indicator: Schema.NullOr(Schema.Boolean),
  passwordVisible: Schema.Boolean,
  challengeFormVisible: Schema.Boolean,
  signInPopupOpen: Schema.optional(Schema.Literal(true)),
});

/**
 * Page code: whether a recorded challenge field still asks. A selector counts only where it
 * matches the same control the host inspected (`sameControl`), one that shows and takes typing, in
 * a frame on the site or a configured sign-in origin whose every frame above it shows. A control
 * or frame the host cannot read in time, such as one that detaches during the check, shows nothing.
 */
const signedInChallengeFormCode = `
${clipCode}
/** How long the host waits to read one control's naming. */
const namingLimitMs = 1500;
// A call that does not answer within the limit fails, whether it waits for a control that
// detached or the page keeps it busy.
const withinLimit = (call) => {
  let timer;
  const expiry = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out")), namingLimitMs);
  });
  return Promise.race([call, expiry]).finally(() => clearTimeout(timer));
};
// The same words name it as named the recorded field, with its type, autocomplete, name and id
// where inspection recorded one. An id or name generated on each render, such as ":r3:" or
// "mat-input-3", differs once the page renders the control again, so that control shows nothing.
const sameControl = async (control, identity) => {
  const named = await withinLimit(control.evaluate((element) => {
    ${controlNamingCode}
    return controlNaming(element);
  }, undefined, { timeout: namingLimitMs }));
  const found = Object.fromEntries(Object.entries(named).map(([key, value]) => [key, clip(value)]));
  return ["label", "ariaLabel", "placeholder"].every((key) => found[key] === identity[key]) &&
    ["type", "autocomplete", "name", "id"].every((key) => identity[key] === null || found[key] === identity[key]);
};
// A frame's own address, or for an about:blank or about:srcdoc frame, the first one above it with
// a real address, as locate reads where a control sits.
const frameAddress = (frame) => {
  let scope = frame;
  while (scope !== null && ["about:blank", "about:srcdoc"].includes(scope.url())) scope = scope.parentFrame();
  return scope === null ? "" : scope.url();
};
const challengeOrigin = (frame) => {
  let url;
  try {
    url = new URL(frameAddress(frame));
  } catch {
    return false;
  }
  return onSiteHost(url.hostname) || authenticationOrigins.includes(url.origin);
};
// The frame and every frame above it show, as a question's frames are read.
const frameShows = async (frame) => {
  for (let scope = frame; scope.parentFrame() !== null; scope = scope.parentFrame())
    if (!(await (await scope.frameElement()).isVisible())) return false;
  return true;
};
// A read-only or disabled control takes no typing, and one that is no form control throws.
const takesTyping = (control) => control.isEditable({ timeout: 1000 }).catch(() => false);
// A control the host cannot read shows nothing: a check that cannot tell does not fail.
const stillAsks = async (control, identity) => {
  try {
    return (await control.isVisible()) && (await takesTyping(control)) && (await sameControl(control, identity));
  } catch {
    return false;
  }
};
const recordedChallengeVisible = async (fields) => {
  if (fields.length === 0) return false;
  for (const frame of primary.frames()) {
    try {
      if (!challengeOrigin(frame) || !(await frameShows(frame))) continue;
      for (const { selector, identity } of fields) {
        const located = frame.locator(selector);
        const count = Math.min(await located.count(), 100);
        for (let index = 0; index < count; index++)
          if (await stillAsks(located.nth(index), identity)) return true;
      }
    } catch {
      // A frame the host cannot read, such as one that detaches during the check, shows nothing.
      continue;
    }
  }
  return false;
};`;

/**
 * One host call: the page URL, whether the indicator is visible in a frame on the site (its host
 * `siteHost` or a subdomain of it on the same site, as `hostOnSiteSource` reads it), and whether a
 * password field of the sign-in's own shows in any frame: one of its fields (`signInFields`, by
 * selector), or one in the form of a visible one. With a `selector`, while the indicator does not
 * show, only frames on the site or one of `authenticationOrigins` are read for it, as a recorded
 * challenge is. Another form's password field, such as a change-password form or an inner
 * service's login,
 * does not count unless one of those selectors matches in it. A hidden match, such as the username
 * a change-password form keeps for password managers, is no sign-in form showing. With no
 * `signInFields`, any visible password field counts. A recorded challenge field
 * (`challengeFields`, each with the identity the host inspected) still asks as
 * `signedInChallengeFormCode` reads it, on the site or one of `authenticationOrigins`. Both come
 * after `popups` and default to none, so a caller that passes no challenge fields gets no
 * challenge check. A page the primary page opened that is still open on one of `popups`' origins
 * answers `signInPopupOpen` while it shows one of `popupFields` (by selector), or any password
 * field when they are none; otherwise its frames on the site count for the indicator too. Once
 * the indicator shows, on the marker's `urlPath` when it names one, the password field counts only
 * in the page's own document and in the first frame on the site that shows the indicator, and no
 * other frame is read for it. With `markerWaitMs`, the call first reads the marker alone again
 * every 50 ms, in the primary page's frames on the site and on its `urlPath`, until it shows or
 * that many milliseconds passed, and then reads all of the above once.
 */
export const autofillSignedInCode = (
  targetId: string,
  selector: string | undefined,
  siteHost: string,
  signInFields: readonly string[],
  popups: readonly AutofillPopup[] = [],
  challengeFields: readonly {
    readonly selector: string;
    readonly identity: ControlIdentity;
  }[] = [],
  authenticationOrigins: readonly string[] = [],
  popupFields: readonly string[] = [],
  urlPath?: string,
  markerWaitMs = 0,
) =>
  `${primaryPageCode(targetId)}
const popupOrigins = ${JSON.stringify(popups.map((popup) => popup.origin))};
const onSiteHost = ${hostOnSiteSource(siteHost)};
const onSite = (frame) => {
  let host = "";
  try {
    host = new URL(frame.url()).hostname;
  } catch {
    return false;
  }
  return onSiteHost(host);
};
const authenticationOrigins = ${JSON.stringify(authenticationOrigins)};
${firstShowingCode}
// The first of the scopes the selector shows in, or null when it shows in none.
const shownIn = (selector, scopes) =>
  firstShowing(scopes, async (scope) => {
    const located = scope.locator(selector);
    const count = Math.min(await located.count(), 100);
    for (let index = 0; index < count; index++)
      if (await located.nth(index).isVisible()) return true;
    return false;
  });
const visibleIn = async (selector, scopes) => (await shownIn(selector, scopes)) !== null;
${signedInChallengeFormCode}
const password = 'input[type="password"]';
// The field itself, or a control of its form as locate reads the form (its form attribute too),
// that is a password field and shows: a box with an area, and not hidden.
const passwordInForm = (element, matched) => {
  const form =
    "form" in element && element.form instanceof HTMLFormElement ? element.form : element.closest("form");
  const controls = form
    ? Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(form))
    : [element];
  return controls.some((control) => {
    const box = control.getBoundingClientRect();
    return (
      control.matches(matched) &&
      box.width > 0 &&
      box.height > 0 &&
      control.checkVisibility({ visibilityProperty: true })
    );
  });
};
const signInPasswordVisible = async (selectors, frames) =>
  (await firstShowing(frames, async (frame) => {
    for (const fieldSelector of selectors) {
      const located = frame.locator(fieldSelector);
      const count = Math.min(await located.count(), 100);
      for (let index = 0; index < count; index++) {
        const field = located.nth(index);
        if (!(await field.isVisible())) continue;
        if (await field.evaluate(passwordInForm, password)) return true;
      }
    }
    return false;
  })) !== null;
const selector = ${JSON.stringify(selector ?? null)};
const signInFields = ${JSON.stringify(signInFields)};
const challengeFields = ${JSON.stringify(challengeFields)};
const popupFields = ${JSON.stringify(popupFields)};
const urlPath = ${JSON.stringify(urlPath ?? null)};
// The marker alone, read again until it shows or the call's wait passed, so a page that draws it
// late is read as soon as it does. A read that throws, as on a frame that detaches, shows none.
const markerUntil = Date.now() + ${markerWaitMs};
const markerDrawn = async () => {
  try {
    return (urlPath === null || new URL(primary.url()).pathname === urlPath) &&
      (selector === null || (await visibleIn(selector, primary.frames().filter(onSite))));
  } catch {
    return false;
  }
};
while (Date.now() < markerUntil && !(await markerDrawn()))
  await new Promise((resolve) => setTimeout(resolve, Math.min(50, markerUntil - Date.now())));
${openPopupsCode("primary", "popupOrigins", "openPopups")}
// A sign-in pop-up still open that still asks is a sign-in under way; otherwise its frames on the
// site show the indicator as the primary page's do. One that closes as the host reads it shows
// nothing.
let popupIndicator = false;
for (const popup of openPopups) {
  try {
    for (const fieldSelector of popupFields.length === 0 ? [password] : popupFields)
      if (await visibleIn(fieldSelector, popup.frames()))
        return { url: primary.url(), indicator: false, passwordVisible: false, challengeFormVisible: false, signInPopupOpen: true };
    if (selector !== null && await visibleIn(selector, popup.frames().filter(onSite))) popupIndicator = true;
  } catch {
    continue;
  }
}
const siteFrames = primary.frames().filter(onSite);
const url = primary.url();
const markerFrame = selector === null || popupIndicator ? null : await shownIn(selector, siteFrames);
const indicator = selector === null ? null : popupIndicator || markerFrame !== null;
// Once the marker shows on its path, only the page's own document, and the frame the marker shows
// in, can still show the sign-in's form: no other frame is read for it, so the check waits for
// none still loading.
const markerShown = indicator === true && (urlPath === null || new URL(url).pathname === urlPath);
// Until then, with a marker that has to show, the sign-in's form is read only in frames on the site
// or a configured sign-in origin, as the challenge is, so the check waits for no other site's frame
// still loading, such as an ad's, a tracker's or a bot check's. A frame still loading its first
// document has no address yet, so its frame element's src, against the address above it, says
// where it loads. A marker with no selector, which nothing has to show for, still has every frame
// read.
const formFrame = async (frame) => {
  if (frame.url() !== "") return challengeOrigin(frame) ? frame : null;
  try {
    const address = new URL((await (await frame.frameElement()).getAttribute("src")) ?? "", frameAddress(frame.parentFrame()));
    return onSiteHost(address.hostname) || authenticationOrigins.includes(address.origin) ? frame : null;
  } catch {
    return null;
  }
};
const formFrames = !markerShown
  ? selector === null
    ? primary.frames()
    : (await Promise.all(primary.frames().map(formFrame))).filter((frame) => frame !== null)
  : markerFrame === null || markerFrame.parentFrame() === null
    ? [primary.mainFrame()]
    : [primary.mainFrame(), markerFrame];
return {
  url,
  indicator,
  challengeFormVisible: await recordedChallengeVisible(challengeFields),
  // With no field of the sign-in's own to go by, any password field on the page still counts.
  passwordVisible:
    signInFields.length === 0
      ? popupOrigins.length === 0 && await visibleIn(password, formFrames)
      : await signInPasswordVisible(signInFields, formFrames),
};`;

/**
 * Page code: which of `markers` show on the primary page now, all in one call, each as
 * `autofillSignedInCode` reads its marker: its selector showing in a frame on the site, of the page
 * or of a pop-up it opened on one of `popups`' origins, and its `urlPath` the page's path. It reads
 * nothing else, so a marker that shows still takes the full check. One whose read throws counts
 * as showing.
 */
export const autofillMarkersShownCode = (
  targetId: string,
  markers: readonly { readonly selector?: string | undefined; readonly urlPath?: string | undefined }[],
  siteHost: string,
  popups: readonly AutofillPopup[] = [],
) =>
  `${primaryPageCode(targetId)}
const popupOrigins = ${JSON.stringify(popups.map((popup) => popup.origin))};
const onSiteHost = ${hostOnSiteSource(siteHost)};
const onSite = (frame) => {
  let host = "";
  try {
    host = new URL(frame.url()).hostname;
  } catch {
    return false;
  }
  return onSiteHost(host);
};
${firstShowingCode}
${openPopupsCode("primary", "popupOrigins", "openPopups")}
const url = primary.url();
const frames = [primary, ...openPopups].flatMap((page) => page.frames()).filter(onSite);
const shows = async (selector) => {
  const located = (frame) => frame.locator(selector);
  return (
    (await firstShowing(frames, async (frame) => {
      const count = Math.min(await located(frame).count(), 100);
      for (let index = 0; index < count; index++) if (await located(frame).nth(index).isVisible()) return true;
      return false;
    })) !== null
  );
};
const shown = [];
for (const marker of ${JSON.stringify(markers.map((marker) => ({ selector: marker.selector ?? null, urlPath: marker.urlPath ?? null })))}) {
  try {
    shown.push(
      (marker.urlPath === null || new URL(url).pathname === marker.urlPath) &&
        (marker.selector === null || (await shows(marker.selector))),
    );
  } catch {
    shown.push(true);
  }
}
return { url, shown };`;

/** What `autofillMarkersShownCode` answers. */
export const MarkersShownPage = Schema.Struct({ url: Schema.String, shown: Schema.Array(Schema.Boolean) });
