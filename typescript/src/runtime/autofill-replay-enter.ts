import { Clock, Duration, Effect } from "effect";
import type { YieldableError } from "effect/Cause";
import { maySend, urlOrigin, withCheck } from "../destinations/autofill-refusal.js";
import type { AutofillInspection, AutofillRefusal, AutofillStep } from "../destinations/autofill-step.js";
import { settleCarried } from "./autofill-replay-fill.js";
import type { Replay } from "./autofill-replay-session.js";
import { type AutofillReplayInput, stepDiagnostic } from "./autofill-replay-steps.js";
import { type AutofillHooks, screenSubmit } from "./autofill-state.js";
import type { AutofillLogin } from "./autofill-values.js";
import { sameSite } from "./same-site.js";

// A screen typed with no submit, whose page was to send what was typed itself, as a code box that
// sends on its last digit, gets Enter and then Tab once the page held unsent (`pressAfterTyping`):
// a known state's (`enterAfterTyping` in sign-in-states-replay.ts), and a code box the recipe never
// recorded (`runFoundCodeScreen`).

/** How long a page that was to send what was typed itself gets to move before Enter is pressed. */
export const enterMs = 3_000;

/**
 * How a control's form submits, as a reading judged it, in what may put a typed value where no
 * reading judged it: whether its submission goes by GET (`submitMethod`), as the host's guard
 * judges it; whether its form or a control in it names GET (`explicitGet`), which a control that
 * never submits it may name all along; and the origins of its destinations.
 */
type Submits = { readonly get: boolean; readonly namesGet: boolean; readonly origins: string };
export const submitsBy = (target: AutofillInspection["targets"]["fields"][number] | undefined): Submits => ({
  get: target?.submitMethod === "get",
  namesGet: target?.explicitGet === true,
  origins: JSON.stringify([...new Set((target?.actions ?? []).map(urlOrigin))].sort()),
});

/**
 * What a state's readings found before typing: each box typed, by its selector, with a step that
 * reads it alone and how its form submitted before it was typed (`boxes`); how the submission of
 * the state's submit, or of its key, went before its first box was typed, where a reading found it
 * (`submit`); and when its typing began (`since`), from which a press after it asks whether the
 * page sent the code itself (`pageSentCode`).
 */
export type ReadBefore = {
  readonly boxes: Map<string, { readonly step: AutofillStep; readonly submits: Submits }>;
  submit?: Submits;
  readonly since: number;
};
export const readNothing = (since: number): ReadBefore => ({ boxes: new Map(), since });

/**
 * Notes how each box of `step` submits, as `inspection` found it, unless a reading before did, and,
 * before the first box, how its submit's submission goes, unless a reading before did.
 */
export const noteSubmits = (readBefore: ReadBefore, step: AutofillStep, inspection: AutofillInspection) => {
  const { submit } = inspection.targets;
  if (readBefore.boxes.size === 0 && readBefore.submit === undefined && submit !== null)
    readBefore.submit = submitsBy(submit);
  for (const [at, field] of step.fields.entries())
    if (!readBefore.boxes.has(field.selector))
      readBefore.boxes.set(field.selector, {
        step: { fields: [field], ...(step.popup === undefined ? {} : { popup: step.popup }) },
        submits: submitsBy(inspection.targets.fields[at]),
      });
};

/**
 * Whether a press on a reading of the page after a box was typed (`inspection`, of `step`) could
 * send what was typed where no reading judged it: a box typed before whose form now submits by
 * GET, names GET, or goes to other origins than the reading before that box was typed found, read
 * from `inspection` where `step` holds the box and read again alone, typing nothing, where it
 * doesn't; or a submit whose own submission now goes by GET where the reading of it before the
 * state's first box was typed found otherwise (`submit`), or, with no such reading, where the
 * first box typed was read otherwise, as a page that turns its form or its button to GET once a
 * box was typed; a submit in a form that went by GET all along, as a form with no method whose
 * page sends it with its own code, beside a box typed outside it, goes on. The host
 * judges each reading as it finds it, so a press on such a reading would send what was typed by
 * GET or elsewhere. A box `step` types for the first time is the host's own to judge in
 * `inspection`. A box the page no longer shows, or no longer lets be typed, has no reading again,
 * and one its reading again refuses as sitting or sending off the site counts as changed. A change
 * of where on the same origins a form posts sends nothing anywhere new, and goes on. A press so
 * refused goes to `refused`, for the step event of the replay's end: a reading again's own refusal
 * as it is, else the check `submits_changed` with the part that turned (`submit_method`,
 * `form_method` or `form_action`) and the kind of where it now sends (`destinationKind`),
 * value-free.
 */
export const submitsChanged = <E>(
  hooks: Pick<AutofillHooks<E>, "inspect">,
  readBefore: ReadBefore,
  step: AutofillStep,
  inspection: AutofillInspection,
  refused: (refusal: AutofillRefusal) => void = () => undefined,
) =>
  Effect.gen(function* () {
    const refuse = (refusal: AutofillRefusal) => {
      refused(refusal);
      return true;
    };
    const turnedTo = (part: string, siteOrigin: string, actions: readonly string[] = []) =>
      refuse(
        withCheck({ outcome: "refused", reason: "credential_target_refused" }, "submits_changed", {
          part,
          destinationKind: destinationKind(siteOrigin, actions),
        }),
      );
    const [first] = readBefore.boxes.values();
    const before = readBefore.submit ?? first?.submits;
    if (before === undefined) return false;
    const { submit } = inspection.targets;
    if (submit?.submitMethod === "get" && !before.get)
      return turnedTo("submit_method", inspection.siteOrigin, submit.actions);
    const turned = (before: Submits, now: Submits) =>
      (now.get && !before.get) || (now.namesGet && !before.namesGet)
        ? "form_method"
        : now.origins !== before.origins
          ? "form_action"
          : undefined;
    for (const [selector, typed] of readBefore.boxes) {
      const at = step.fields.findIndex((field) => field.selector === selector);
      const read = at === -1 ? yield* hooks.inspect(typed.step) : inspection;
      if ("outcome" in read) {
        if (read.reason === "credential_target_refused") return refuse(read);
        continue;
      }
      const target = read.targets.fields[at === -1 ? 0 : at];
      const part = turned(typed.submits, submitsBy(target));
      if (part !== undefined) return turnedTo(part, read.siteOrigin, target?.actions);
    }
    return false;
  });

/**
 * Where a press would send what was typed, by kind alone, for a log: another site than the one
 * the reading judged against (`other_site`), else nowhere a web origin names, such as a script or
 * no destination at all (`unverified`), else that site (`same_site`).
 */
const destinationKind = (siteOrigin: string, urls: readonly string[]) => {
  const parsed = urls.map((url) => (urlOrigin(url).includes("//") ? URL.parse(url) : null));
  if (parsed.some((url) => url !== null && !sameSite(siteOrigin, url))) return "other_site";
  return parsed.length === 0 || parsed.includes(null) ? "unverified" : "same_site";
};

/**
 * Whether the page itself sent `code`, which the replay typed and holds unsent, from `since` on,
 * as the host's own reading of the tab's requests tells right before a press after it
 * (`codeSent`); no with no code, on a host without it, or when it fails.
 */
export const pageSentCode = <E>(
  hooks: Pick<AutofillHooks<E>, "codeSent">,
  since: number,
  code: string | undefined,
) => {
  const { codeSent } = hooks;
  return code === undefined || codeSent === undefined
    ? Effect.succeed(false)
    : Effect.flatten(Effect.try(() => codeSent({ since, code }))).pipe(
        // error-reporting-allow: typed-recovery a host that can't tell whether the page sent the code leaves the press as without the hook
        Effect.orElseSucceed(() => false),
      );
};

/** Where a press after typing reads the page, as its caller knows the screen typed. */
export interface PressAt<E> {
  /** The screen's own submit or submit key in place of Enter, and no Tab after it (`pageSends`). */
  readonly own?: boolean;
  /** How long the page holds before Enter (`enterMs`). */
  readonly enterMs: number;
  /** Whether a recorded error marker shows, or the markers could not be read. */
  readonly marked: Effect.Effect<boolean, E>;
  /**
   * Whether the page still looks as it did once typed, each box typed still holding something; or
   * `taken` where the caller presses a control of its own instead, so nothing is pressed here.
   */
  readonly still: Effect.Effect<boolean | "taken", E>;
  /**
   * Why Enter does not go, on that reading, or undefined where it may, asked before any Enter;
   * absent, it never goes in a form that shows a submit control (`submit_control`).
   */
  readonly refusesEnter?: (inspection: AutofillInspection) => Effect.Effect<string | undefined, E>;
  /** Why Enter does not go, asked last, right before it, in a form that shows a submit control. */
  readonly unsentCheck?: Effect.Effect<string | undefined, E>;
  /** The press's controls found and admitted where the screen was typed, or why not. */
  readonly shown: (step: AutofillStep) => Effect.Effect<AutofillInspection | string, E>;
  /** Whether a press on that reading could send what was typed by GET or elsewhere (`submitsChanged`). */
  readonly changed: (step: AutofillStep, inspection: AutofillInspection) => Effect.Effect<boolean, E>;
  /** When the typing began (`pageSentCode`). */
  readonly since: number;
  /** A code typed again: the Enter that may have gone out counts as one try of the code retry bound. */
  readonly retry?: boolean;
  /** What else a press that may have gone out counts, by the reading it pressed on. */
  readonly sent?: (inspection: AutofillInspection) => void;
}

/**
 * After typing a screen that names no submit nor submit key, whose page was to send what was typed
 * itself, as a code box that sends on its last digit, while what it typed is still held unsent:
 * once the page held, `enterMs` from the typing, looking as it did then (`still`) with no recorded
 * error marker showing (`marked`), Enter in the last field, once, by the host's click again, which
 * types nothing (`resubmit`), as a keyed step's would. A fill that may have sent what it typed gets
 * none; nor does one whose code the page sent itself since the typing began, as the host's reading
 * of the tab's requests right before the press tells (`pageSentCode`); nor does a page that moved,
 * or could not be read, at once. Never where the host refuses the key, nor where the field's form
 * shows a submit control, unless the caller lets it (`refusesEnter`), nor on a host with no click
 * again. On a host that tells a code the page sent itself (`checksCodeSent`), a step whose every field takes a code gets its Enter even in a
 * box in no form, whose page's own script may listen for it (`codeKey`), and when no request left
 * the page from that Enter until it settled (`requestSent`) and the page then held once more, Tab
 * in that box, once, for a page that sends the code as the focus leaves the box: Tab types nothing
 * and repeats no key a page may already have sent the code on. Another host presses no key in a
 * code box in no form. A press that may have gone out is heard as `retried`, and one not made as
 * `key_skipped`, with why: the page's own send, the host's refusal, a submit control, a host that
 * can't tell a code the page sent, a request the Enter sent, an error marker that shows, or a page
 * that moved. The Enter that may have gone out
 * sends what was typed, and after a code typed again (`retry`) counts as one try of the code retry
 * bound, as a submit would; the Tab counts nothing more. A screen whose page sent what was typed
 * itself as it was recorded (`own`) gets its own submit or submit key in place of Enter, under the
 * same holds, and no Tab after it, but only on a host that tells a code the page sent itself:
 * another host presses nothing there. Neither key, nor that submit, goes where the reading for it
 * could send what was typed by GET or elsewhere (`changed`): that is `credential_target_refused`,
 * which ends the replay.
 */
export const pressAfterTyping = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  step: AutofillStep,
  at: PressAt<E>,
) =>
  Effect.gen(function* () {
    const { resubmit } = input.hooks;
    if (resubmit === undefined) return;
    const own = at.own === true;
    const skipped = (key: "Enter" | "Tab" | "submit", reason: string) =>
      input.emit({ stage: "key_skipped", key, reason });
    const held = Effect.gen(function* () {
      const since = yield* Clock.currentTimeMillis;
      for (;;) {
        if (yield* at.marked) return "error_shown";
        if ((yield* Clock.currentTimeMillis) - since >= at.enterMs) return "held";
        yield* Effect.sleep(Duration.millis(replay.timing.pollMs));
        const still = yield* at.still;
        if (still !== true) return still === "taken" ? still : "page_moved";
      }
    });
    const first = yield* held;
    if (first === "taken") return;
    if (first !== "held") return yield* skipped(own ? "submit" : "Enter", first);
    const codeOnly = step.fields.every((field) => field.slot === "code");
    const keyed: AutofillStep = own
      ? { fields: step.fields, ...screenSubmit(step) }
      : {
          fields: step.fields,
          ...(step.popup === undefined ? {} : { popup: step.popup }),
          submitKey: "Enter",
          ...(codeOnly ? { codeKey: "Enter" as const } : {}),
        };
    const here = yield* at.shown(keyed);
    if (typeof here === "string") return yield* skipped(own ? "submit" : "Enter", here);
    const overSubmit = !own && (here.screen.submitKey?.submitControls ?? 0) > 0;
    if (!own) {
      const why =
        at.refusesEnter !== undefined ? yield* at.refusesEnter(here) : overSubmit ? "submit_control" : undefined;
      if (why !== undefined) return yield* skipped("Enter", why);
    }
    // Nothing else shows that a page sent its code itself, or that a box in no form did: a host
    // that can't tell presses nothing.
    const checked = input.hooks.checksCodeSent === true;
    if (!checked && (own || (codeOnly && (here.targets.submit?.submitMethod ?? null) === null)))
      return yield* skipped(own ? "submit" : "Enter", "no_code_sent_check");
    if (yield* at.changed(keyed, here)) return "credential_target_refused" as const;
    if (yield* pageSentCode(input.hooks, at.since, replay.state.filled.get("code")))
      return yield* skipped(own ? "submit" : "Enter", "page_sent");
    const sentAlready = overSubmit ? yield* at.unsentCheck ?? Effect.succeed(undefined) : undefined;
    if (sentAlready !== undefined) return yield* skipped("Enter", sentAlready);
    if (keyed.submitKey !== undefined) replay.progress.entered = true;
    const pressed = yield* resubmit({ step: keyed, inspection: here });
    const sent = maySend(pressed);
    if (sent) yield* input.emit({ stage: "retried", reason: own ? "submit_after_typing" : "enter_after_typing" });
    yield* input.emit(stepDiagnostic(keyed, pressed));
    if (!sent) return;
    settleCarried(replay);
    replay.progress.anythingSent = true;
    input.sent.current = true;
    at.sent?.(here);
    if (at.retry === true && step.fields.some((field) => field.slot === "code")) replay.codeAttempts.current += 1;
    // A press whose answer was lost may have had the page send the code, as one a request left on.
    if (own || !codeOnly || !checked || pressed.outcome !== "filled") return;
    if (pressed.requestSent === true) return yield* skipped("Tab", "request_sent");
    if ((yield* held) !== "held") return;
    const tabbed: AutofillStep = { ...keyed, codeKey: "Tab" };
    const shown = yield* at.shown(tabbed);
    if (typeof shown === "string") return yield* skipped("Tab", shown);
    if (yield* at.changed(tabbed, shown)) return "credential_target_refused" as const;
    const nudged = yield* resubmit({ step: tabbed, inspection: shown });
    if (maySend(nudged)) yield* input.emit({ stage: "retried", reason: "tab_after_enter" });
    yield* input.emit(stepDiagnostic(tabbed, nudged));
  });
