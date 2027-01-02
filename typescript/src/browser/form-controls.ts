import { Schema } from "effect";
import { foldChoiceText, unitAmount } from "../runtime/text.js";
import { typeKeys, typingPauses } from "../runtime/typing-pace.js";
import { fieldName } from "./field-name.js";

/**
 * The shape of a form control, as the page code reads it: a native date input, a text box, a
 * native select, or a custom ARIA dropdown (a combobox or a button that opens a listbox).
 */
export type FormControlShape = "date" | "text" | "select" | "combobox" | "other";

/**
 * An ISO `YYYY-MM-DD` date as `format` writes it, from the tokens `YYYY`, `YY`, `MMMM` and `MMM`
 * (the month's full and short name in `locale`, English when the locale is unknown), `MM`, `M`, `DD`
 * and `D`; anything else is kept as written. The page code's `formatDate` is this function, so the
 * host and a script render a date the same way. An impossible date throws `date_invalid`.
 * Self-contained: it runs in page code from its own source.
 */
export const formatDate = (iso: string, format: string, locale = "en-US"): string => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(iso);
  const [, year = "", month = "", day = ""] = match ?? [];
  const at = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (match === null || at.getUTCMonth() !== Number(month) - 1 || at.getUTCDate() !== Number(day))
    throw Object.assign(new Error("date_invalid"), { name: "FormControlFailure" });
  const named = (style: "long" | "short") => {
    try {
      return new Intl.DateTimeFormat(locale, { month: style, timeZone: "UTC" }).format(at);
      // error-reporting-allow: typed-recovery a locale the browser does not know names the month in English, as documented
    } catch {
      return new Intl.DateTimeFormat("en-US", { month: style, timeZone: "UTC" }).format(at);
    }
  };
  const tokens: Readonly<Record<string, string>> = {
    YYYY: year,
    YY: year.slice(2),
    MMMM: named("long"),
    MMM: named("short"),
    MM: month,
    M: String(Number(month)),
    DD: day,
    D: String(Number(day)),
  };
  return format.replace(/YYYY|YY|MMMM|MMM|MM|M|DD|D/gu, (token) => tokens[token] ?? token);
};

/**
 * A date-only input or output, `YYYY-MM-DD`, that is a real calendar date: `2026-02-30` fails to
 * decode, so an operation refuses it before it runs. Its JSON Schema is `format: "date"`, so a
 * caller's JSON Schema validator refuses it too. It checks the calendar with `formatDate`, the
 * check `fillDate` makes in the page, and sets no range: an earliest or latest date, a past date
 * or a range's order is the task's or the site's rule, which the operation checks itself.
 */
export const CalendarDate = Schema.String.pipe(
  Schema.filter(
    (value) => {
      try {
        formatDate(value, "");
        return true;
        // error-reporting-allow: typed-recovery formatDate throws only date_invalid: the answer
      } catch {
        return false;
      }
    },
    {
      description: "a calendar date, YYYY-MM-DD",
      jsonSchema: { format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    },
  ),
);

/**
 * The global name of an optional host hook. A host that runs Kernel calls may install a function
 * under it in the global scope its calls' code runs in, such as from code it adds to each call's
 * body. Just before `blockingRequiredFields` returns, it calls the hook once, synchronously, with
 * the kind of its result: `"fields"`, `"unaskable"` or `"none"` (for `null`), never a label or
 * value. A call that throws, such as `labels_missing`, reports nothing. What the hook returns or
 * throws is ignored, a rejected promise included, and with no hook nothing is called. A host can
 * then tell which of its calls proved a click saved nothing, such as before it lets a write enter
 * the same commit step again. A script's own code could call the hook too, so it is a guard
 * against mistakes, not against a hostile script.
 */
export const blockingFieldsHook = "__pomeradoBlockingFields";

/**
 * The attribute core's pickers put on an option of a site's list before it is pressed, so a host
 * can tell their press from one of a script's own by its presence on the pressed element or an
 * element holding it, while it handles the press. Its value varies: `pickValue` and `pickValues`
 * set their own (and `-hit` on a row's button) and clear it when they end, and `chooseOption` and
 * the row `pickerMatchAddress` returns for the script to click carry it empty, left in place.
 */
export const pickedOptionMark = "data-pomerado-pick";

/** Words of a validation message, such as "Required" or "This field is required.", rather than a field's name. */
export const formControlMessageWords = /\brequired\b|\b(?:is|are) (?:missing|not valid)\b|\bthis field\b|\bplease (?:enter|select|choose|provide|fill|complete|correct)\b|\benter a valid\b|\bmust (?:be|contain|have|match)\b|\bcan(?:not|'t|’t| not) be (?:blank|empty)\b|\binvalid\b|\bist erforderlich\b|\bes (?:obligatorio|requerido)\b|\best (?:obligatoire|requis)\b/i;

/**
 * Page code for a Kernel call body, where `page` is in scope: paste it at the top of the code
 * string, then call its functions with your verified Playwright locators. Every function reads
 * back that the page took the value and throws an Error whose message is a fixed reason, never a
 * value: `date_invalid`, `format_mismatch`, `control_unsupported`, `listbox_missing`,
 * `option_missing`, `option_ambiguous`, `option_disabled`, `field_missing`, `field_ambiguous`,
 * `labels_missing` or `not_committed`.
 *
 * - `formControlShape(control, { timeout }?)`: the control's shape (`FormControlShape`).
 * - `formatDate(iso, format, locale?)`: an ISO `YYYY-MM-DD` date as `format` writes it (see
 *   the exported `formatDate`).
 * - `fillDate(control, iso, format, { timeout, commit, blur, committed }?)`: fills an ISO date
 *   into whatever date control the page has: a native date input (always ISO), a text box written
 *   in `format` (typed again character by character when an input mask rewrote it), or one part of
 *   a split date (`MM`, `DD` or `YYYY`) in a text box, a native select or a custom dropdown,
 *   matched by number or month name. It returns `{ shape }`, never the value.
 *   A box that shows the date has not always been taken by the page, as in a calendar picker that
 *   takes a typed date only on Enter or once focus leaves. For a text box or a native date input,
 *   once it shows the date, `commit: "keyboard"` presses Enter and then `blur: "tab"` presses Tab
 *   or `blur: "blur"` blurs the box. A native date input that Tab leaves focused, as Tab moves
 *   between its own parts, is then blurred. Both are `"none"` by default, since Enter in a plain
 *   form can submit it. Then the box must still show the date, and `committed`, when given, must
 *   show it too: a locator whose text, `aria-label` or value shows the whole date, as ISO
 *   (`2026-11-14`), with the month's name in the page's language (`MMM D, YYYY`, `D MMMM YYYY` and
 *   the like) or, in a text box whose `format` writes the month and day before a four-digit year,
 *   as typed, such as the picker's own "selected date is ..." button; or a function of
 *   `{ iso, text }` (`text` as typed) that returns true once the page took the date. For one part
 *   of a split date, `committed` still shows the whole date. When they still don't by the timeout,
 *   it throws `not_committed`. With none of the three, it returns as soon as the box shows the
 *   date. A split date's select or custom dropdown takes none of them: choosing its option commits
 *   it.
 * - `chooseOption(control, wanted, { timeout }?)`: chooses the one option of a native select or a
 *   custom dropdown whose label or value is one of `wanted` (a string or a list of alternate
 *   spellings, such as `["CA", "California"]`), ignoring case, accents, spacing and punctuation.
 *   A label that equals one wins over a value that does, and a value that does over a label that
 *   states the same number followed only by the same unit written another way, such as 2lb,
 *   2 lbs or 2 pounds for 2 lb, while 2 alone never takes 2 lb, and that over a label that is
 *   one of them read joined, as `rankChoices` reads names, such as Zorb150 for Zorb-150; a label
 *   that only holds it among other words is no match; two different options at the winning rank are
 *   ambiguous, while copies with one label and a value, both as read, such as a country
 *   listed twice, are one option, so the first enabled copy is chosen. A custom dropdown is
 *   opened, its own listbox found through `aria-controls` or `aria-owns` (else the one visible
 *   listbox), typed into when it filters as you type, and scrolled when it renders its options as
 *   you scroll. Returns `{ shape, label, value }`.
 * - `unfilledRequiredFields(scope, { timeout, before }?)`: the empty required fields a form shows
 *   now, in page order, such as ones it adds once an earlier answer is in. A field counts when it
 *   is visible, enabled, empty and marked `required` or `aria-required="true"`, or flagged invalid
 *   (`aria-invalid="true"`, the `is-invalid` class or the browser's own check after a submit). A
 *   control inside another one, such as a combobox's own text box, counts as that one, with its
 *   required mark, flag and value. So does a hidden required select, text area or input, other
 *   than a checkbox, radio button or file input, with no label of its own, not displayed or
 *   `aria-hidden="true"`, such as a custom drop-down's validation input beside its visible box,
 *   inside a wrapper of a visible field (its closest `[data-input-type=select]` or
 *   `[role=group]`, or the nearest element holding it and its label, each holding no other
 *   visible field), when the nearest element around the hidden control that holds any visible
 *   field holds only that one: the field is required, flagged when the hidden control is and
 *   empty while it is, and the visible box is what gets filled. A hidden control that belongs to
 *   no one field counts as before.
 *   Each is `{ label, shape, options? }`, its label from its
 *   `<label for>`, a wrapping label, `aria-labelledby` or `aria-label`. A text box, select or
 *   combobox with a label is supported, and a select or combobox listing 1 to 50 options now
 *   carries them as `{ value, label }`, ready for a site-field question. Any other field comes back
 *   `unsupported: true`: a checkbox, a date, a read-only box, one with no label, a select or
 *   combobox with two options of one label, and a card, password, one-time code or identity
 *   number field, by its `autocomplete` (`cc-…`, `current-password`, `new-password`,
 *   `one-time-code`) or by a label, name or id such as card number, card #, credit card, security
 *   code, card verification, CVV, CVN, CID, a card's expiry (next to "card", or as MM/YY or valid
 *   thru), SSN, verification, authentication or SMS code, a gate, door, access, alarm, lockbox or
 *   entry code (not one whose label is also an offer's code or a note, such as a promo, coupon,
 *   discount, presale or early access code, or instructions or notes that mention one), OTP, a
 *   6-digit code, a PIN (not a PIN code, which can be a postcode), password, passport, driver's
 *   licence, national ID or national insurance number, a TIN or EIN, IBAN, bank account, routing
 *   number or sort code, and a few of their German, Spanish and French names. With `before`,
 *   what `visibleFieldLabels(scope, { enabledOnly: true })` read before some answers were
 *   filled, it lists only the labelled fields those answers showed or enabled: none whose label,
 *   name or id is among `before`.
 * - `visibleFieldLabels(scope, { timeout, enabledOnly }?)`: every field the form shows now, by its
 *   label, as `unfilledRequiredFields` names it, and by each name and id it carries. Read them in
 *   the marked call just before the click, for `blockingRequiredFields`. With `enabledOnly: true`
 *   it leaves out disabled fields, for `unfilledRequiredFields`' `before`.
 * - `blockingRequiredFields(scope, before, { timeout, unaskable }?)`: after a click that should
 *   have saved or moved on, whether the page proves the click saved nothing. `before` is what
 *   `visibleFieldLabels` read just before the click; without it, it throws `labels_missing`. It
 *   returns `{ fields }` when the form still shows, once, and every control it flagged invalid is
 *   an empty required field a site-field question can ask, as `unfilledRequiredFields` lists
 *   them, that was not on the page before the click. Otherwise it returns `null`, such as when the
 *   form is gone, nothing is flagged, a filled or unsupported field is flagged too, or a flagged
 *   field was already showing, by its label, name or id, which a save may have cleared or the page
 *   may have flagged before. A flagged field whose label begins with a label shown before, as when
 *   the page writes its error inside the label, or reads as an error message, such as "Required"
 *   or "This field is required.", counts as one already showing. It also returns `null` when the
 *   click hid or removed a field shown before it, by its label, name or id, as a save that resets
 *   the form to another option may. A label the page only extended, as with its error, is still
 *   showing.
 *   With `unaskable: true`, when every flagged field is such a new, empty, required field with a
 *   label, but one or more are a card, password, code or identity number field as
 *   `unfilledRequiredFields` names them, which no site-field question may ask, such as a card or
 *   bank field, and every other one a question can ask, it returns `{ unaskable: true, labels }`
 *   instead of `null`, with the labels of those secret ones: the click saved nothing, and no
 *   question can fill them. A flagged field already showing, one with no label, or another
 *   unsupported one, such as a date, or a box to tick or a button to choose even when it names a
 *   card, still gives `null`, so a repair can teach the tool to fill it.
 *   Call it only once the click's wait found no confirmation and the form flagged a field, as a
 *   `{ invalid }` outcome of `waitForOutcomeResult` does.
 * - `fillRequiredField(scope, label, answer, { timeout }?)`: fills the one supported field
 *   `unfilledRequiredFields` returned with that label: a text box is filled and read back, a
 *   select or combobox chooses `answer` with `chooseOption`. Returns `{ shape }`.
 */
export const formControlsCode = String.raw`
const formControlFailure = (reason) => Object.assign(new Error(reason), { name: "FormControlFailure" });
// Playwright's own check of a locator, such as count(), past the look a call's optional screens take
// before a tool's own (optionalScreens in waitCode).
const formControlCheck = (locator, name) => (locator[name][Symbol.for("pomerado.optionalScreens.ownCheck")] ?? locator[name]).call(locator);
/** Words of a validation message, such as "Required" or "This field is required.", rather than a field's name. */
const formControlMessageWords = ${String(formControlMessageWords)};
/** Folds case, accents, spacing and punctuation, so "Joe’s Café" and "joes cafe" name the same option. */
const formControlText = ${String(foldChoiceText)};
/** A number followed only by its unit, written one way, so "2 pounds" and "2lb" state "2 lb". */
const formControlAmount = ${String(unitAmount)};
/**
 * Folded text without the spaces, hyphens, dashes and apostrophes between two letters or numbers,
 * except between two digits or before a number's minus sign, as rankChoices joins a name, so
 * "Zorb-150" and "Zorb150" name the same option while "29-59" never names "2959".
 */
const formControlJoined = (text) =>
  formControlText(text).replace(/[\s'\u2018\u2019\u02bc\-\u2010-\u2015]+/gu, (run, at, all) => {
    const before = all[at - 1] ?? "";
    const after = all[at + run.length] ?? "";
    const digits = /\p{N}/u.test(before) && /\p{N}/u.test(after);
    const sign = /^\s.*[-\u2010-\u2015]$/u.test(run) && /\p{N}/u.test(after);
    return !/[\p{L}\p{N}]/u.test(before) || !/[\p{L}\p{N}]/u.test(after) || digits || sign ? run : "";
  });
const formControlFrame = async (control, options) => {
  const handle = typeof control.ownerFrame === "function" ? control : await control.elementHandle(options);
  const frame = handle === null ? null : await handle.ownerFrame();
  return frame ?? control.page().mainFrame();
};
const formControlShape = (control, options) =>
  control.evaluate((element) => {
    const popup = element.getAttribute("aria-haspopup");
    if (element instanceof HTMLSelectElement) return "select";
    // A date picker's popup is a dialog or grid: the field still takes typing.
    if (popup === "dialog" || popup === "grid") return element instanceof HTMLInputElement ? "text" : "other";
    if (element.getAttribute("role") === "combobox" || popup === "listbox" || popup === "true" || popup === "menu")
      return "combobox";
    if (element instanceof HTMLInputElement && element.type === "date") return "date";
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable)
      return "text";
    return "other";
  }, undefined, options);
const formatDate = ${String(formatDate)};
const formControlOrdinal = (day) => {
  const number = Number(day);
  const suffix = number % 10 === 1 && number !== 11 ? "st" : number % 10 === 2 && number !== 12 ? "nd" : number % 10 === 3 && number !== 13 ? "rd" : "th";
  return number + suffix;
};
/** Every way an option can name one part of the date, the format's own first. */
const formControlDateCandidates = (iso, format, locale) => {
  const kinds = new Set((String(format).match(/YYYY|YY|MMMM|MMM|MM|M|DD|D/g) ?? []).map((token) => token[0]));
  if (kinds.size !== 1) throw formControlFailure("format_mismatch");
  const [kind] = kinds;
  const first = formatDate(iso, format, locale);
  const same = { Y: ["YYYY", "YY"], M: ["MM", "M", "MMMM", "MMM"], D: ["DD", "D"] }[kind];
  const candidates = [first, ...same.map((token) => formatDate(iso, token, locale))];
  if (kind === "M") candidates.push(...same.slice(2).map((token) => formatDate(iso, token, "en-US")));
  if (kind === "D") candidates.push(formControlOrdinal(iso.slice(8)));
  return [...new Set(candidates)];
};
/**
 * The one option a choice names, by rank: label, then value, then a label stating its number and
 * unit another way, then a label that is one once both are joined (formControlJoined), then, only
 * with words set, as for a date's part, whole words of the label.
 */
const formControlPick = (read, wanted, words = false) => {
  const options = read.map((option) => ({ ...option, label: formControlText(option.label), value: formControlText(option.value), amount: formControlAmount(option.label) }));
  const names = new Set(wanted.map(formControlText).filter((name) => name !== ""));
  const amounts = new Set(wanted.map(formControlAmount));
  const joinedNames = new Set(wanted.map(formControlJoined).filter((name) => name !== ""));
  const wordsOf = (label) => label.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const ranks = [
    (option) => names.has(option.label),
    (option) => option.value !== "" && names.has(option.value),
    (option) => option.amount !== undefined && amounts.has(option.amount),
    (option) => joinedNames.has(formControlJoined(option.label)),
    ...(words ? [(option) => [...names].some((name) => (" " + wordsOf(option.label).join(" ") + " ").includes(" " + name + " "))] : []),
  ];
  for (const rank of ranks) {
    const matched = options.filter(rank);
    if (matched.length === 0) continue;
    // Copies with one label and value as read, such as a country listed twice, are one option.
    // Options with no value are never copies: what holds them, such as a group, can tell them apart.
    const first = read[matched[0].index];
    const differs = (option) => read[option.index].label !== first.label || read[option.index].value !== first.value;
    if (matched.length > 1 && (first.value === "" || matched.some(differs))) return { failure: "option_ambiguous" };
    const option = matched.find((each) => !each.disabled);
    return option ? { option } : { failure: "option_disabled" };
  }
  return { failure: "option_missing" };
};
const formControlSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Playwright's error for a fill the page refused quotes the value, so it becomes the fixed reason. */
const formControlFill = (control, text, timeout) =>
  control.fill(text, { timeout }).catch(() => {
    throw formControlFailure("not_committed");
  });
const formControlPauses = ${String(typingPauses)};
const formControlKeys = ${String(typeKeys)};
/** Types key by key at a person's varied pace (typingPauses). */
const formControlTypeKeys = (control, keys, timeout) =>
  formControlKeys(control, keys, formControlPauses(keys), { timeout }).catch(() => {
    throw formControlFailure("not_committed");
  });
const formControlChooseNative = async (control, wanted, timeout, words) => {
  const options = await control.evaluate((select) =>
    Array.from(select.options).map((option, index) => ({
      index,
      label: option.label || option.textContent || "",
      value: option.value,
      disabled: option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled),
    })),
    undefined,
    { timeout },
  );
  const picked = formControlPick(options, wanted, words);
  if (picked.failure) throw formControlFailure(picked.failure);
  await control.selectOption({ index: picked.option.index }, { timeout });
  if ((await control.evaluate((select) => select.selectedIndex, undefined, { timeout })) !== picked.option.index)
    throw formControlFailure("not_committed");
  const chosen = options[picked.option.index];
  return { shape: "select", label: chosen.label.trim(), value: chosen.value };
};
const formControlListbox = async (control, frame, until, timeout) => {
  while (true) {
    const ids = [await control.getAttribute("aria-controls", { timeout }), await control.getAttribute("aria-owns", { timeout })]
      .filter(Boolean)
      .flatMap((value) => value.split(/\s+/).filter(Boolean));
    for (const id of ids) {
      const owned = frame.locator("[id=" + JSON.stringify(id) + "]");
      if ((await formControlCheck(owned, "count")) !== 1 || !(await formControlCheck(owned, "isVisible"))) continue;
      if ((await owned.getAttribute("role", { timeout })) === "listbox") return owned;
      const inner = owned.locator("[role=listbox]");
      if ((await formControlCheck(inner, "count")) === 1) return inner;
      return owned;
    }
    if (ids.length === 0) {
      const visible = [];
      const listboxes = frame.locator("[role=listbox]");
      const count = Math.min(await formControlCheck(listboxes, "count"), 20);
      for (let index = 0; index < count; index++)
        if (await formControlCheck(listboxes.nth(index), "isVisible")) visible.push(listboxes.nth(index));
      if (visible.length === 1) return visible[0];
      if (visible.length > 1) throw formControlFailure("listbox_missing");
    }
    if (Date.now() >= until) throw formControlFailure("listbox_missing");
    await formControlSleep(50);
  }
};
const formControlOptions = (listbox) =>
  listbox.locator("[role=option]").evaluateAll((options) =>
    options.map((option, index) => ({
      index,
      label: option.getAttribute("aria-label") || option.textContent || "",
      value: option.getAttribute("data-value") ?? option.getAttribute("value") ?? "",
      disabled: option.getAttribute("aria-disabled") === "true",
    })),
  );
const formControlChooseCustom = async (control, wanted, timeout, words, bindOption) => {
  const until = Date.now() + timeout;
  const frame = await formControlFrame(control, { timeout });
  if ((await control.getAttribute("aria-expanded", { timeout })) !== "true") await control.click({ timeout });
  const editable = await control.evaluate(
    (element) => element instanceof HTMLInputElement && !element.readOnly && !element.disabled,
    undefined,
    { timeout },
  );
  let typed = false;
  // A dropdown that filters as you type can list nothing until something is typed.
  let listbox = editable
    ? await formControlListbox(control, frame, Math.min(until, Date.now() + 500), timeout).catch((error) => {
        if (error.name !== "FormControlFailure") throw error;
        return null;
      })
    : null;
  if (listbox === null && editable) {
    await formControlFill(control, wanted[0], timeout);
    typed = true;
  }
  listbox ??= await formControlListbox(control, frame, until, timeout);
  let picked = { failure: "option_missing" };
  let options = [];
  let stuck = 0;
  while (true) {
    const before = options.length;
    options = await formControlOptions(listbox);
    if (options.length !== before) stuck = 0;
    picked = formControlPick(options, wanted, words);
    if (picked.failure !== "option_missing" || Date.now() >= until) break;
    // A dropdown that filters as you type shows its options for the typed text.
    if (editable && !typed) {
      await formControlFill(control, wanted[0], timeout);
      typed = true;
      continue;
    }
    // One that renders its options as it scrolls shows more of them further down.
    const moved = await listbox.evaluate((element) => {
      const before = element.scrollTop;
      element.scrollTop = before + Math.max(element.clientHeight, 1);
      return element.scrollTop !== before;
    }, undefined, { timeout });
    // Options the scroll asked for can take a moment to arrive; a list that stays put has no more.
    if (moved) stuck = 0;
    else if (!editable && ++stuck > 10) break;
    await formControlSleep(50);
  }
  if (picked.failure) throw formControlFailure(picked.failure);
  const located = listbox.locator("[role=option]").nth(picked.option.index);
  const option = bindOption === undefined ? located : await bindOption(located);
  await option.scrollIntoViewIfNeeded({ timeout });
  await option.evaluate((element, mark) => element.setAttribute(mark, ""), ${JSON.stringify(pickedOptionMark)}, { timeout });
  await option.click({ timeout });
  const chosen = options[picked.option.index];
  // The control shows the choice as its label or one of the wanted names, alone or as whole words
  // of its text ("Month: July"), or the option itself is marked selected.
  const phrase = (text) => " " + formControlText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ") + " ";
  const names = [chosen.label, ...wanted].map(phrase).filter((name) => name.trim() !== "");
  while (true) {
    const shown = await control.evaluate((element) =>
      element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value : element.textContent,
      undefined,
      { timeout },
    );
    const selected = await option.getAttribute("aria-selected", { timeout: 100 }).catch(() => null);
    if (names.some((name) => phrase(shown).includes(name)) || selected === "true")
      return { shape: "combobox", label: chosen.label.trim(), value: chosen.value };
    if (Date.now() >= until) throw formControlFailure("not_committed");
    await formControlSleep(50);
  }
};
const formControlChoose = async (control, wanted, options, words) => {
  const timeout = options.timeout ?? 10000;
  const choices = (Array.isArray(wanted) ? wanted : [wanted]).map(String);
  if (choices.length === 0) throw formControlFailure("option_missing");
  const shape = await formControlShape(control, { timeout });
  if (shape === "select") return formControlChooseNative(control, choices, timeout, words);
  if (shape === "combobox") return formControlChooseCustom(control, choices, timeout, words, options.bindOption);
  throw formControlFailure("control_unsupported");
};
const chooseOption = (control, wanted, options = {}) => formControlChoose(control, wanted, options, false);
/** Letters and digits only: an input mask adds or drops separators, never the date itself. */
const formControlSameText = (shown, expected) =>
  formControlText(shown).replace(/[^\p{L}\p{N}]/gu, "") === formControlText(expected).replace(/[^\p{L}\p{N}]/gu, "");
/**
 * Whether a format's text alone names the date: it writes the month, the day and then a four-digit
 * year. Numbers that start with the year or end with a two-digit one can also be read from a year
 * and a time, such as "2026, 11:14" for 2026-11-14 or "14:11:26" for 14.11.26; the ISO date and
 * the month's name still match those.
 */
const formControlWholeDate = (format) => {
  const tokens = String(format).match(/YYYY|YY|MMMM|MMM|MM|M|DD|D/g) ?? [];
  const kinds = tokens.map((token) => token[0]);
  return kinds.includes("M") && kinds.includes("D") && kinds[0] !== "Y" && tokens.includes("YYYY") && !tokens.includes("YY");
};
/**
 * Whether text shows the date: as the ISO date itself, between non-digits; as whole words of it
 * with the month's name in the page's language, such as "Nov 14, 2026" or "14 November 2026"; or
 * as typed, only when the format writes the whole date. Text typed for part of a date, such as a
 * year or "11/14", can be part of another date or a time, and so can ISO's digits read as words.
 */
const formControlShowsDate = (shown, date) => {
  for (let at = shown.indexOf(date.iso); at !== -1; at = shown.indexOf(date.iso, at + 1))
    if (!/\d/.test(shown[at - 1] ?? "") && !/\d/.test(shown[at + date.iso.length] ?? "")) return true;
  const phrase = (text) => " " + formControlText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ") + " ";
  const named = ["MMMM D YYYY", "MMM D YYYY", "D MMMM YYYY", "D MMM YYYY"].map((form) => formatDate(date.iso, form, date.locale));
  const forms = [...(date.whole ? [date.text] : []), ...named];
  return forms.some((form) => phrase(form).trim() !== "" && phrase(shown).includes(phrase(form)));
};
/** What a committed locator shows: a box's value, a select's choice, or an element's text and label. */
const formControlCommittedText = (committed, timeout) =>
  committed
    .evaluate((node) =>
      node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
        ? node.value
        : node instanceof HTMLSelectElement
          ? (node.selectedOptions[0]?.textContent ?? "") + " " + node.value
          : (node.innerText ?? node.textContent ?? "") + " " + (node.getAttribute("aria-label") ?? ""), undefined, { timeout })
    .catch(() => null);
/**
 * A date box inside a calendar picker can show a typed date the page hasn't taken, as one that
 * takes it only on Enter or once focus leaves. Once the box shows the date, commit "keyboard"
 * presses Enter, then blur "tab" presses Tab (and blurs a native date input Tab left focused) or
 * "blur" blurs the box; both are "none" by default, since Enter in a plain form can submit it.
 * Then, within the timeout, the box must show the date again and committed must agree: a locator
 * whose text shows the whole date, or a function of { iso, text } that returns true once the page
 * took it. With none of them it returns at once.
 */
const formControlCommitDate = async (control, shape, date, options, timeout) => {
  const { commit = "none", blur = "none", committed } = options;
  if (commit === "none" && blur === "none" && !committed) return { shape };
  if (commit === "keyboard")
    await control.press("Enter", { timeout }).catch(() => {
      throw formControlFailure("not_committed");
    });
  if (blur === "tab") {
    await control.press("Tab", { timeout }).catch(() => undefined);
    // Tab moves between a native date input's own parts, so one it leaves focused is blurred.
    const focused = () => control.evaluate((element) => element === element.ownerDocument.activeElement, undefined, { timeout });
    if (shape === "date" && (await focused().catch(() => false))) await control.blur({ timeout }).catch(() => undefined);
  } else if (blur === "blur") await control.blur({ timeout }).catch(() => undefined);
  const until = Date.now() + timeout;
  const left = () => Math.max(1, Math.min(1000, until - Date.now()));
  while (true) {
    // A box the page removed, as after an Enter that submitted its form, lost the date too.
    const shown = await control.inputValue({ timeout: left() }).catch(() => null);
    let kept = shown !== null && formControlSameText(shown, date.text);
    if (kept && typeof committed === "function") kept = Boolean(await committed({ iso: date.iso, text: date.text }));
    else if (kept && committed) kept = formControlShowsDate((await formControlCommittedText(committed, left())) ?? "", date);
    if (kept) return { shape };
    if (Date.now() >= until) throw formControlFailure("not_committed");
    await formControlSleep(50);
  }
};
const fillDate = async (control, iso, format, options = {}) => {
  const timeout = options.timeout ?? 10000;
  const shape = await formControlShape(control, { timeout });
  const frame = await formControlFrame(control, { timeout });
  const locale = (await frame.evaluate(() => document.documentElement.lang).catch(() => "")) || "en-US";
  if (shape === "date") {
    formatDate(iso, "YYYY-MM-DD");
    await formControlFill(control, iso, timeout);
    if ((await control.inputValue({ timeout })) !== iso) throw formControlFailure("not_committed");
    return formControlCommitDate(control, shape, { iso, text: iso, locale, whole: false }, options, timeout);
  }
  if (shape === "select" || shape === "combobox") {
    await formControlChoose(control, formControlDateCandidates(iso, format, locale), { timeout, bindOption: options.bindOption }, true);
    return { shape };
  }
  if (shape !== "text") throw formControlFailure("control_unsupported");
  const text = formatDate(iso, format, locale);
  const date = { iso, text, locale, whole: formControlWholeDate(format) };
  await formControlFill(control, text, timeout);
  if (formControlSameText(await control.inputValue({ timeout }), text))
    return formControlCommitDate(control, shape, date, options, timeout);
  // A masked field rewrites what is filled at once; it takes the date typed key by key, with or
  // without its separators.
  for (const keys of [text, text.replace(/[^\p{L}\p{N}]/gu, "")]) {
    await formControlFill(control, "", timeout);
    await formControlTypeKeys(control, keys, timeout);
    if (formControlSameText(await control.inputValue({ timeout }), text))
      return formControlCommitDate(control, shape, date, options, timeout);
  }
  throw formControlFailure("not_committed");
};
/** The controls a form's field can be, beside the inputs that are buttons or carry no value. */
const formControlFieldSelector =
  "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), select, textarea, [role=combobox], [role=textbox], [aria-haspopup=listbox], [contenteditable=true]";
/** Input types that take typed text; a password or a one-time code is never one of them. */
const formControlTextTypes = new Set(["", "text", "email", "tel", "url", "number", "search"]);
/**
 * Every visible, enabled, empty control in scope that is marked required (required,
 * aria-required="true", or flagged invalid by aria-invalid="true", the is-invalid class or the
 * browser's own check after a submit), each with its label, its supported shape or unsupported, a
 * select's or combobox's options when it lists 1 to 50 now, whether the page flagged it, and its
 * control. A control inside another one, such as a combobox's own text box, is that one, and
 * its required mark, flag and value count as that one's. A hidden required control, no box to
 * tick or file input, with no label of its own that belongs to one visible field, by that field's
 * wrappers, stands in for it: its required mark, flag and value count as that field's, and it is
 * never a field itself. Mode
 * "flagged" keeps only the flagged ones, each with its keys (its label and every name and id it
 * and its inner controls carry), and counts the flagged controls that are not empty; mode
 * "labels" returns the keys of every visible control instead, and mode "enabled labels" those of
 * every visible, enabled one.
 */
const formControlRequiredFields = async (scope, timeout, mode = "required") => {
  const candidates = scope.locator(formControlFieldSelector);
  const found = await candidates.evaluateAll((elements, mode) => {
    const words = (text) => String(text ?? "").replace(/[\s\u200b]+/g, " ").trim();
    // A card, a password, a one-time code or an identity number goes through the host's own
    // protected forms, never a site-field question.
    const secretTokens = /^(cc-.*|current-password|new-password|one-time-code)$/;
    // A PIN code or pincode is a postcode in some countries, so only a PIN alone counts.
    const secretWords = /\b(?:card ?(?:number|no)|cc ?(?:number|num)|credit card|card verification|security ?code|cvv2?|cvc2?|csc|cvn|cid|ssn|social security|verification ?code|authentication code|sms ?code|otp|\d[- ]?digit code|pass ?word|passcode|passport|driv(?:er|ing).?s? ?licen[cs]e|national ?(?:insurance|id|identity|identification)|iban|bank ?account|routing ?(?:transit )?(?:number|no)|sort ?code|card ?(?:expiry|expiration|exp)|cc ?exp(?:iry|iration)?|(?:expiry|expiration) (?:date )?(?:of|on) (?:your |the )?card|valid ?(?:thru|through)|mm ?\/ ?yy|kartennummer|n[uú]mero de tarjeta|num[eé]ro de carte|passwort|kennwort|contrase[nñ]a|mot de passe|reisepass|pasaporte|passeport|f[uü]hrerschein|(?:permiso|licencia|carn[eé]) de conducir|permis de conduire|personalausweis|ausweisnummer|documento de identidad|carte d.identit|sozialversicherung(?:snummer)?|seguridad social|s[eé]curit[eé] sociale|kontonummer|bankleitzahl|cuenta bancaria|compte bancaire)\b|\bcard ?#|\bpin\b(?! ?code)/i;
    // Short codes that are ordinary words in some languages count only in capitals.
    const secretCodes = /\b(?:EIN|TIN|DNI|NIE)\b/;
    // An access code, such as a gate or door code, unless its label shows an offer's code or a
    // note that mentions one, such as delivery instructions.
    const accessCodes = /\b(?:gate|door|access|alarm|lockbox|entry) ?code\b/i;
    const notAccessCodes = /\b(?:promo|coupon|discount|pre ?sale|early ?access|instruction|note)/i;
    const spaced = (text) => words(String(text ?? "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.[\]]+/g, " "));
    const flagMarks = '[aria-invalid="true"], .is-invalid' +
      (globalThis.CSS?.supports?.("selector(:user-invalid)") ? ", :user-invalid" : "");
    const nameOf = ${String(fieldName)};
    const isEmpty = (element) => {
      if (element instanceof HTMLInputElement) {
        if (element.type === "checkbox") return !element.checked;
        if (element.type === "radio") {
          const radios = Array.from((element.form ?? element.ownerDocument).querySelectorAll("input[type=radio]"));
          return !(element.name === "" ? [element] : radios.filter((other) => other.name === element.name)).some((other) => other.checked);
        }
        if (element.type === "file") return (element.files?.length ?? 0) === 0;
        return element.value.trim() === "";
      }
      if (element instanceof HTMLTextAreaElement) return element.value.trim() === "";
      if (element instanceof HTMLSelectElement) return element.value === "";
      return words(element.textContent) === "";
    };
    const optionsOf = (element) => {
      let labels = [];
      if (element instanceof HTMLSelectElement)
        labels = Array.from(element.options).filter((option) => !option.disabled && option.value !== "").map((option) => words(option.label || option.textContent));
      else {
        const ids = [element.getAttribute("aria-controls"), element.getAttribute("aria-owns")].filter(Boolean).flatMap((value) => value.split(/\s+/));
        const lists = ids.map((id) => element.ownerDocument.getElementById(id)).filter(Boolean);
        labels = lists.flatMap((list) => Array.from(list.querySelectorAll("[role=option]")))
          .filter((option) => option.getAttribute("aria-disabled") !== "true")
          .map((option) => words(option.getAttribute("aria-label") || option.textContent));
      }
      labels = labels.filter((label) => label !== "");
      // Two options with one label can't be told apart by an answer.
      if (new Set(labels).size < labels.length) return { duplicate: true };
      return labels.length >= 1 && labels.length <= 50 ? { options: labels.map((label) => ({ value: label, label })) } : {};
    };
    const shown = (element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
    const outer = elements.filter((element) => !elements.some((other) => other !== element && other.contains(element)));
    const partsOf = (element) => [element, ...elements.filter((other) => other !== element && element.contains(other))];
    // A field is known by its label and by each name and id it and its inner controls carry, so
    // one whose label the page rewrites when it flags it is still the same field.
    const keysOf = (element) =>
      [nameOf(element), ...partsOf(element).flatMap((part) => [part.getAttribute("name"), part.id])].filter(
        (key) => typeof key === "string" && key !== "",
      );
    const enabledOf = (element) => !element.matches(":disabled") && element.getAttribute("aria-disabled") !== "true";
    if (mode === "labels" || mode === "enabled labels")
      return { labels: outer.filter((element) => shown(element) && (mode === "labels" || enabledOf(element))).flatMap(keysOf) };
    // A hidden control the browser checks as required, such as a custom drop-down's validation
    // input beside its visible box, may stand in for that box. A box to tick, a button to choose
    // or a file to attach is a field of its own.
    const standsIn = (element) =>
      (element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement ||
        (element instanceof HTMLInputElement && !["checkbox", "radio", "file"].includes(element.type))) &&
      element.required && element.willValidate &&
      (!shown(element) || element.getAttribute("aria-hidden") === "true");
    const visibleFields = outer.filter((element) => shown(element) && !standsIn(element));
    // A field's wrappers: its select container, its group, and the nearest element holding it and
    // its label, each only while it holds no other visible field, as one holding a label far away
    // can.
    const wrappersOf = (element) => {
      const ids = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
      const labels = [
        ...Array.from(element.labels ?? []),
        ...ids.map((id) => element.ownerDocument.getElementById(id)).filter(Boolean),
      ];
      const holding = labels.map((label) => {
        let node = element;
        while (node !== null && !node.contains(label)) node = node.parentElement;
        return node;
      });
      return [element.closest("[data-input-type=select]"), element.closest("[role=group]"), ...holding]
        .filter((wrapper) =>
          wrapper !== null && visibleFields.every((other) => other === element || !wrapper.contains(other)));
    };
    // The one visible field a stand-in belongs to: the nearest element above it holding a visible
    // field holds only that one, one of its wrappers holds the stand-in, and the stand-in has no
    // label but the field's own. Otherwise it is no field's, and counts as before.
    const ownerOf = (standIn) => {
      for (let node = standIn.parentElement; node !== null; node = node.parentElement) {
        const near = visibleFields.filter((field) => node.contains(field));
        if (near.length === 0) continue;
        const [field] = near;
        const named = nameOf(standIn);
        const wrapped = wrappersOf(field).some((wrapper) => wrapper.contains(standIn));
        return near.length === 1 && wrapped && (named === "" || named === nameOf(field)) ? field : null;
      }
      return null;
    };
    const standInsOf = new Map();
    for (const standIn of outer.filter(standsIn)) {
      const owner = ownerOf(standIn);
      if (owner !== null) standInsOf.set(owner, [...(standInsOf.get(owner) ?? []), standIn]);
    }
    const claimed = new Set([...standInsOf.values()].flat());
    let flaggedFilled = 0;
    const fields = elements.flatMap((element, index) => {
      if (!outer.includes(element) || claimed.has(element)) return [];
      // A combobox's own text box, inside it, carries its required mark, flag and value. A hidden
      // stand-in beside it carries the required mark, its flag and the value.
      const parts = partsOf(element);
      const standIns = standInsOf.get(element) ?? [];
      const enabled = enabledOf(element);
      const flagged = [...parts, ...standIns].some((part) => part.matches(flagMarks));
      const required = flagged || standIns.length > 0 ||
        parts.some((part) => part.required === true || part.getAttribute("aria-required") === "true");
      if (!shown(element) || !enabled || !required) return [];
      if (standIns.length > 0 ? !standIns.some(isEmpty) : !parts.every(isEmpty)) {
        if (flagged) flaggedFilled += 1;
        return [];
      }
      const label = nameOf(element);
      const tokens = (element.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
      const texts = [label, element.getAttribute("name"), element.id].map(spaced);
      const listed = optionsOf(element);
      return [{
        index,
        label,
        options: listed.options,
        duplicate: listed.duplicate === true,
        input: element instanceof HTMLInputElement ? element.type : undefined,
        // A box to tick or a button to choose that names a card or a bank is never one itself.
        secret:
          !(element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) &&
          (tokens.some((token) => secretTokens.test(token)) ||
            texts.some((text) => secretWords.test(text) || secretCodes.test(text)) ||
            (texts.some((text) => accessCodes.test(text)) && !notAccessCodes.test(texts[0]))),
        readOnly: element.readOnly === true,
        flagged,
        keys: keysOf(element),
      }];
    });
    return { fields, flaggedFilled };
  }, mode);
  if (mode === "labels" || mode === "enabled labels") return found.labels;
  const fields = [];
  for (const field of found.fields) {
    if (mode === "flagged" && !field.flagged) continue;
    const control = candidates.nth(field.index);
    let shape = await formControlShape(control, { timeout });
    if (field.secret || (shape === "text" && ((field.input !== undefined && !formControlTextTypes.has(field.input)) || field.readOnly)))
      shape = "other";
    const supported =
      field.label !== "" &&
      (shape === "text" || ((shape === "select" || shape === "combobox") && !field.duplicate));
    fields.push({
      label: field.label,
      shape,
      ...(supported && shape !== "text" && field.options !== undefined ? { options: field.options } : {}),
      ...(supported ? {} : { unsupported: true }),
      secret: field.secret,
      keys: field.keys,
      control,
    });
  }
  return mode === "flagged" ? { fields, flaggedFilled: found.flaggedFilled } : fields;
};
const unfilledRequiredFields = async (scope, options = {}) => {
  const { before } = options;
  if (before !== undefined && !Array.isArray(before)) throw formControlFailure("labels_missing");
  // With before, only a labelled field none of whose keys it holds: one shown or enabled since.
  const seen = new Set((before ?? []).map(String));
  return (await formControlRequiredFields(scope, options.timeout ?? 10000))
    .filter((field) => before === undefined || (field.label !== "" && !field.keys.some((key) => seen.has(key))))
    .map(({ control, keys, secret, ...field }) => field);
};
const visibleFieldLabels = async (scope, options = {}) =>
  formControlRequiredFields(scope, options.timeout ?? 10000, options.enabledOnly === true ? "enabled labels" : "labels");
// A host's hook, when one is installed, learns the kind of result each call got, never a label.
const formControlBlockingReport = (result) => {
  try {
    const returned = globalThis[${JSON.stringify(blockingFieldsHook)}]?.(result === null ? "none" : result.unaskable === true ? "unaskable" : "fields");
    if (typeof returned?.then === "function") returned.then(undefined, () => {});
  } catch {}
  return result;
};
const formControlBlockingFields = async (scope, before, options) => {
  if (!Array.isArray(before)) throw formControlFailure("labels_missing");
  const timeout = options.timeout ?? 10000;
  if ((await formControlCheck(scope, "count")) !== 1 || !(await formControlCheck(scope, "isVisible"))) return null;
  const { fields, flaggedFilled } = await formControlRequiredFields(scope, timeout, "flagged");
  // A field the page already showed before the click, by its label, name or id, may have been
  // cleared or flagged by a save. So may one whose label begins with a label shown before, as
  // when the page writes its error inside the label, or whose label reads as an error message.
  const seen = new Set(before.map(String));
  const extendsKey = (label, key) =>
    label.length > key.length && label.startsWith(key) && !/[\p{L}\p{N}]/u.test(label.charAt(key.length));
  const extended = (label) => [...seen].some((key) => extendsKey(label, key));
  const stale = (field) =>
    field.keys.some((key) => seen.has(key)) || extended(field.label) || formControlMessageWords.test(field.label);
  if (fields.length === 0 || flaggedFilled > 0 || fields.some(stale)) return null;
  // A click that hid or removed a field the form showed before may be a save that reset the
  // form, so it proves nothing. A label the page only extended, as with its error, is kept.
  const after = await formControlRequiredFields(scope, timeout, "labels");
  if ([...seen].some((key) => !after.some((shown) => shown === key || extendsKey(shown, key)))) return null;
  const unasked = fields.filter((field) => field.unsupported);
  if (unasked.length === 0) return { fields: fields.map(({ control, keys, secret, ...field }) => field) };
  // The click still saved nothing, but no site-field question may ask a secret, such as a card
  // number. Any other kind, such as a date, is left to a repair that can teach the tool to fill
  // it. Only a labelled field can be told apart from one shown before, and named.
  if (options.unaskable !== true || unasked.some((field) => field.label === "" || !field.secret)) return null;
  return { unaskable: true, labels: unasked.map((field) => field.label) };
};
const blockingRequiredFields = async (scope, before, options = {}) =>
  formControlBlockingReport(await formControlBlockingFields(scope, before, options));
const fillRequiredField = async (scope, label, answer, options = {}) => {
  const timeout = options.timeout ?? 10000;
  const matched = (await formControlRequiredFields(scope, timeout)).filter((field) => field.label === label && !field.unsupported);
  if (matched.length === 0) throw formControlFailure("field_missing");
  if (matched.length > 1) throw formControlFailure("field_ambiguous");
  const [field] = matched;
  const text = String(answer);
  if (field.shape !== "text") {
    await chooseOption(field.control, text, { timeout });
    return { shape: field.shape };
  }
  await formControlFill(field.control, text, timeout);
  const shown = await field.control.evaluate(
    (element) => ("value" in element ? element.value : element.textContent),
    undefined,
    { timeout },
  );
  if (!formControlSameText(shown, text)) throw formControlFailure("not_committed");
  return { shape: "text" };
};
`;
