import { Effect } from "effect";
import type { YieldableError } from "effect/Cause";
import type {
  AutofillInspection,
  AutofillRefusal,
  AutofillStep,
} from "../destinations/autofill-step.js";
import type { SignInRecipeStep } from "../destinations/sign-in-recipe.js";
import type { Replay } from "./autofill-replay-session.js";
import type { AutofillReplayInput } from "./autofill-replay-steps.js";
import { unrecordedCodeStep } from "./autofill-unrecorded-code.js";
import type { AutofillLogin } from "./autofill-values.js";

// A method choice whose methods are options the page selects, with one control that then sends
// the code, as a site may show where the recording's screen sent it on the method's own click.

/** An option's markup while it is selected: a ticked radio, or ARIA's checked or selected one. */
const selected = [
  'input[type="radio" i]:checked',
  ':is([role="radio" i], [role="menuitemradio" i])[aria-checked="true" i]',
  ':is([role="option" i], [role="tab" i])[aria-selected="true" i]',
].join(", ");

/** The roles whose selected state the role engine reads as `checked`, then as `selected`. */
const checkedRoles: ReadonlySet<string> = new Set(["radio", "menuitemradio"]);
const selectedRoles: ReadonlySet<string> = new Set(["option", "tab"]);

/**
 * A selector matching `selector`'s control only while it is a selectable control the page shows
 * selected: a role selector of such a role with its state, or a CSS selector within `selected`.
 * None for another engine, such as text or XPath, or another role, as a button's.
 */
const selectedOnly = (selector: string) => {
  const role = /^\s*role=([a-z]+)/iu.exec(selector)?.[1]?.toLowerCase();
  if (role !== undefined)
    return checkedRoles.has(role)
      ? `${selector.trimEnd()}[checked=true]`
      : selectedRoles.has(role)
        ? `${selector.trimEnd()}[selected=true]`
        : undefined;
  const css = selector.replace(/^\s*css=/iu, "");
  return /^\s*(?:[a-z][\w-]*=|\/|\.\.|\(|["'])/iu.test(css)
    ? undefined
    : `:is(${css}):is(${selected})`;
};

/** A button named for going on, which the replay presses only where it sits in no form. */
const goOn = "role=button[name=/^(continue|next|submit|verify)$/i]";

/**
 * The controls that send the picked option's choice, in order: a button named for requesting the
 * code, never for a new one, another one or one again, which would resend it, else, for an option
 * a CSS selector picks (`only`), the submit of the form it sits in, else `goOn`.
 */
const confirms = (only: string, role: boolean) => [
  "role=button[name=/^(?!.*\\b(new|another|again)\\b)(request|send|get)\\b.{0,30}\\bcodes?$/i]",
  ...(role
    ? []
    : [`form:has(${only}) :is(button[type="submit" i], input[type="submit" i], button:not([type]))`]),
  goOn,
];

/** Whether a look found none of the step's controls: they are absent, or their pop-up closed. */
const absent = (found: AutofillRefusal | AutofillInspection) =>
  "outcome" in found && (found.reason === "not_found" || found.reason === "popup_missing");

/**
 * A recorded code screen that never showed within its wait, right after the replay clicked a
 * method's control on a screen that lists methods, where that control is an option the page now
 * shows selected, as a radio, and neither that code screen's box nor any code box shows: the site
 * waits for the screen's own control that sends the choice, such as a Request code button, which
 * the recording never needed where the method's own click sent the code. The replay presses the
 * first of `confirms` with one visible match on the option's page that is none of the screen's
 * method controls, `goOn` only outside every form (its `submitMethod` null), once, with no value,
 * judged and clicked as a recorded submit is, and says whether it was clicked, after which the
 * code screen gets a wait of its own. Anything else presses nothing, so the replay ends as
 * before: a native select's option, a control that shows unselected, gone or ambiguous, or no
 * such press found. An option whose own click sends the code but whose code screen never shows in
 * the wait, with the option still shown selected and such a button on its page, gets that one
 * press too.
 */
export const confirmPickedMethod = <
  E extends YieldableError,
  V extends string,
  L extends AutofillLogin,
>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  awaited: AutofillStep,
) =>
  Effect.gen(function* () {
    const clicked = replay.progress.ran.at(-1);
    if (clicked === undefined || clicked.fields.length > 0 || clicked.option !== undefined)
      return false;
    const picked = clicked.submit;
    const steps: readonly SignInRecipeStep[] = input.recipe.steps;
    const methods = steps.find((recorded) =>
      recorded.methods?.some((method) => method.selector === picked && method.option === undefined),
    )?.methods;
    const only = picked === undefined ? undefined : selectedOnly(picked);
    if (methods === undefined || only === undefined) return false;
    const popup = clicked.popup === undefined ? {} : { popup: clicked.popup };
    const press = (selector: string): AutofillStep => ({ fields: [], submit: selector, ...popup });
    const option = yield* input.hooks.inspect(press(only));
    if ("outcome" in option) return false;
    const code = awaited.fields.filter((field) => field.slot === "code").slice(0, 1);
    const awaitedPopup = awaited.popup === undefined ? {} : { popup: awaited.popup };
    if (!absent(yield* input.hooks.inspect({ fields: code, ...awaitedPopup }))) return false;
    if (!absent(yield* input.hooks.inspect({ fields: unrecordedCodeStep.fields }))) return false;
    // The screen's method controls, read once a press is found.
    let controls: readonly (AutofillRefusal | AutofillInspection)[] | undefined;
    for (const selector of confirms(only, /^\s*role=/iu.test(picked ?? ""))) {
      const found = yield* input.hooks.inspect(press(selector));
      if (
        "outcome" in found ||
        found.page !== option.page ||
        found.screen.origin !== option.screen.origin ||
        (selector === goOn && found.targets.submit?.submitMethod !== null)
      )
        continue;
      controls ??= yield* Effect.forEach(methods, (method) =>
        input.hooks.inspect(press(method.selector)),
      );
      if (
        controls.some(
          (control) =>
            !("outcome" in control) &&
            JSON.stringify(control.screen.submit) === JSON.stringify(found.screen.submit),
        )
      )
        continue;
      if ((yield* replay.runStep(press(selector), found)) !== undefined) return false;
      yield* input.emit({ stage: "retried", reason: "method_confirm" });
      return true;
    }
    return false;
  });
