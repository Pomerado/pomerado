import { Clock, Effect } from "effect";
import type { YieldableError } from "effect/Cause";
import { refusalEvidence } from "../destinations/autofill-refusal-evidence.js";
import type { AutofillInspection, AutofillRefusal, AutofillStep } from "../destinations/autofill-step.js";
import { report } from "./sign-in-telemetry.js";
import { recordedRejections } from "./autofill-rejection.js";
import { enterMs, noteSubmits, pressAfterTyping, readNothing, submitsChanged } from "./autofill-replay-enter.js";
import type { AutofillReplayInput } from "./autofill-replay-steps.js";
import {
  codeBoxRow,
  codeScreenOf,
  findCodeScreen,
  onSignInOrigin,
  recordedCodeScreen,
} from "./autofill-unrecorded-code.js";
import type { Replay } from "./autofill-replay-session.js";
import type { AutofillLogin } from "./autofill-values.js";

const originOf = (page: string) => URL.parse(page)?.origin;

/** How often the marker wait looks for a code field, between its marker checks, by default. */
const codeLookMs = 1_000;

/**
 * Whether a field of `step`, a screen this replay submitted, may still show on the page: only a
 * field the page no longer has (`not_found`) is gone; a page that could not be read, or a match
 * that was not one, may still be showing it.
 */
export const stillShows = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  step: AutofillStep,
) =>
  Effect.exists(step.fields, (field) =>
    input.hooks
      .inspect({ fields: [field], ...(step.popup === undefined ? {} : { popup: step.popup }) })
      .pipe(Effect.map((found) => !("outcome" in found) || found.reason !== "not_found")),
  );

/** Whether the screen this replay last submitted is gone, none of its fields still showing. */
export const lastScreenGone = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
) => {
  const submitted = replay.progress.ran.at(-1);
  return submitted === undefined
    ? Effect.succeed(true)
    : Effect.map(stillShows(input, submitted), (shows) => !shows);
};

/**
 * Whether the page is a code screen the recipe never recorded, which no marker wait need outlast:
 * no code may have gone out yet, an empty code field shows on a recorded screen's origin, and
 * the screen this replay last submitted is gone, none of its fields still showing. That
 * screen still showing is one the site may still be checking, whatever other field it has (an
 * optional code box beside a password, a recovery code's own field), so the wait goes on, as it
 * does once a code may have gone out: a code screen shown again then waits for its marker first.
 */
const unrecordedCodeShown = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
) =>
  Effect.gen(function* () {
    let shown = false;
    yield* report.bestEffort(
      Effect.gen(function* () {
        const here = yield* findCodeScreen(input.hooks);
        if ("outcome" in here || here.inspection.targets.fields[0]?.empty !== true) return;
        const at = originOf(here.inspection.page);
        if (at === undefined || !replay.signInOrigins().has(at)) return;
        shown = yield* lastScreenGone(input, replay);
      }),
      {
        component: "worker",
        operation: "autofill.unrecordedCodeShown",
        phase: "autofill_replay",
        correlation: input.correlation,
      },
    );
    return shown;
  });

/**
 * Whether the marker wait looks for an unrecorded code screen after a check that found no marker:
 * only while no code may have gone out, on a page on a recorded screen's origin, so a page that
 * can't be one costs no read, and at most once each `codeLookMs`.
 */
const codeLookDue = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  replay: Replay<E, V, L>,
  url: string | undefined,
  now: number,
  next: number,
) => {
  const at = url === undefined ? undefined : originOf(url);
  return (
    now >= next &&
    !replay.sent.maySent.has("code") &&
    at !== undefined &&
    replay.signInOrigins().has(at)
  );
};

/**
 * Whether the marker wait ends at an unrecorded code screen, for a replay that asked to
 * (`endAtUnrecordedCode`) or whose recorded code screen never showed (`codeScreenMissing`), as
 * one the recipe never recorded may show in its place: any other replay reads nothing more than
 * its marker checks. `look` holds when the next look is due.
 */
export const endsAtCodeScreen = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  url: string | undefined,
  look: { next: number },
  codeScreenMissing: boolean,
) =>
  Effect.gen(function* () {
    if (input.endAtUnrecordedCode !== true && !codeScreenMissing) return false;
    // Read after the check, which may take a while, so the look keeps to its own pace.
    const now = yield* Clock.currentTimeMillis;
    if (!codeLookDue(replay, url, now, look.next)) return false;
    look.next = now + (replay.timing.codeLookMs ?? codeLookMs);
    return yield* unrecordedCodeShown(input, replay);
  });

/**
 * The last code step whose field shows again. An unrecorded code screen shows again only where it
 * was found: a code field on another screen is the site's next one, not a refusal of the code the
 * first took. One whose page was seen to send no code (`unrecordedCodeUnseen`) never shows again.
 */
export const codeShownAgain = <E extends YieldableError, V extends string, L extends AutofillLogin>(input: AutofillReplayInput<E, V, L>, replay: Replay<E, V, L>) =>
  Effect.gen(function* () {
    const shown = yield* replay.shownAgain("code");
    const unrecorded = replay.progress.unrecordedCodeScreen;
    if (shown === undefined || unrecorded === undefined) return shown;
    if (replay.progress.unrecordedCodeUnseen) return undefined;
    const here = yield* input.hooks.inspect({
      fields: shown.fields,
      ...(shown.popup === undefined ? {} : { popup: shown.popup }),
    });
    return !("outcome" in here) && codeScreenOf(here) === unrecorded ? shown : undefined;
  });

/**
 * Enter, then Tab, in a code box the recipe never recorded, with no submit, whose page sent no code
 * once the fill typed it (`pressAfterTyping`), as in a known state whose page was to send the code
 * itself: once the page held, the box still on the page it was found on and holding what was
 * typed, and no recorded error marker showing. A press where the box's form turned to GET or to
 * another origin since it was found is `credential_target_refused`, its step event saying which
 * check fired.
 */
const enterInFoundBox = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  found: { readonly step: AutofillStep; readonly inspection: AutofillInspection },
  since: number,
) => {
  const readBefore = readNothing(since);
  noteSubmits(readBefore, found.step, found.inspection);
  let refused: AutofillRefusal | undefined;
  // The box as found, on its page and holding what was typed, or why not.
  const here = (step: AutofillStep) =>
    Effect.map(input.hooks.inspect(step), (read) =>
      "outcome" in read
        ? read.reason
        : read.page !== found.inspection.page || read.targets.fields.some((field) => field.empty !== false)
          ? "screen_changed"
          : read,
    );
  const pressed = pressAfterTyping(input, replay, found.step, {
    enterMs,
    marked: Effect.map(
      recordedRejections(input.hooks, replay.resolvedSteps(), input.correlation),
      (marked) => marked === "unavailable" || marked.length > 0,
    ),
    still: Effect.map(here(found.step), (read) => typeof read !== "string"),
    shown: here,
    changed: (step, read) =>
      submitsChanged(input.hooks, readBefore, step, read, (refusal) => {
        refused = refusal;
      }),
    since,
  });
  return Effect.tap(pressed, (ended) =>
    ended === undefined || refused === undefined
      ? Effect.void
      : input.emit({ stage: "step", outcome: "refused", reason: refused.reason, ...refusalEvidence(refused) }),
  );
};

/**
 * A code screen the recipe never recorded, where one shows (`findCodeScreen`, `onSignInOrigin`). A
 * code field in no form with a submit is filled with no submit, so the page's own send counts
 * (`page`). A field that is the first of a row of one-character boxes takes the whole row, or
 * nothing (`codeBoxRow`). Its code comes as a recorded code screen's does: the host's own, else the
 * owner's answer to the host's question; after it refuses a code, its retries never take the host
 * generator's (see `runReplayStep`). The screen this replay last submitted still showing is the
 * site's answer to it, such as a password screen shown again or a refused recovery code, so a code
 * box on it takes no code. A fill that typed no code leaves the sign-in as it was, its step dropped
 * from the screens that ran. One that typed it into a field with no submit runs, as the page's own
 * send counts once the replay goes on, whether or not the fill saw it (`settleCarried`), so the
 * marker wait and the full check decide, as for a recorded field that sends itself; with no send
 * seen as the fill typed it, that screen showing again asks no other code (`codeShownAgain`), even
 * after the keys below, which may have sent nothing. Its page sending no code once the fill typed
 * it, it first gets Enter, then Tab, as a known state whose page was to send the code itself does
 * (`enterInFoundBox`). One that typed it behind a submit that sent nothing stops, as the code it
 * holds would count as sent there.
 * On a recorded emailed link's screen (`onLinkScreen`), the recording says the site emails, so the
 * code never comes from the host's generator, and a code nobody gave leaves the link's question to
 * ask (`link_code_unanswered`), as nothing was typed.
 * With `record`, a screen whose code went out is kept as a recorded screen too
 * (`unrecordedCodeStep`, `recordedCodeScreen`), read before the code is typed.
 * `ran` when the code went out, `none` when none shows, or why it stopped.
 */
export const runFoundCodeScreen = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  onLinkScreen = false,
  record = false,
) =>
  Effect.gen(function* () {
    const field = yield* findCodeScreen(input.hooks);
    const found = "outcome" in field ? field : yield* codeBoxRow(input.hooks, field);
    if ("outcome" in found || "outcome" in field || !onSignInOrigin(replay.signInOrigins(), found.inspection))
      return "none" as const;
    if (!(yield* lastScreenGone(input, replay))) return "none" as const;
    // The page as a recorded screen, read before the code goes in: a failed read only names none.
    const kept = record
      ? yield* Effect.orElseSucceed(recordedCodeScreen(input.hooks, field.inspection, found), () => undefined)
      : undefined;
    const screen = codeScreenOf(found.inspection);
    const earlier = replay.progress.unrecordedCodeScreen;
    replay.progress.unrecordedCodeScreen = screen;
    if (onLinkScreen) replay.progress.linkCodeScreen = screen;
    const before = replay.progress.ran.length;
    const since = yield* Clock.currentTimeMillis;
    const failed = yield* replay.runStep(found.step, found.inspection);
    // Whether the fill saw the page send the code, before any key below counts it as maybe sent.
    const seen = replay.sent.maySent.has("code");
    if (failed === "link_code_unanswered") {
      replay.progress.unrecordedCodeScreen = earlier;
      replay.progress.linkCodeScreen = undefined;
      return failed;
    }
    if (failed === undefined && found.step.submit === undefined && !seen) {
      const refused = yield* enterInFoundBox(input, replay, found, since);
      if (refused !== undefined) return refused;
    }
    // A box with no submit sends itself, maybe after the fill's look for that send: it went out
    // once the replay goes on (`settleCarried`), as a recorded one does.
    if (failed === undefined && (replay.sent.maySent.has("code") || found.step.submit === undefined)) {
      replay.progress.unrecordedCodeStep = kept;
      replay.progress.unrecordedCodeUnseen = !seen;
      return "ran" as const;
    }
    if (replay.sent.maySent.has("code") || replay.state.filled.has("code"))
      return failed ?? "sign_in_check_failed";
    replay.progress.ran.splice(before);
    if (onLinkScreen) replay.progress.linkCodeScreen = undefined;
    return "none" as const;
  });

/**
 * A code screen the recipe never recorded, after the screens: looked for once and only while no
 * code may have gone out, so the look never sends a second one (`runFoundCodeScreen`, `record` as
 * there), on a recorded emailed link's screen with its rules (`onLinkScreen`). A fill that typed no
 * code leaves the full check to decide.
 */
export const unrecordedCode = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  probed: { current: boolean },
  onLinkScreen = false,
  record = false,
) =>
  Effect.gen(function* () {
    if (probed.current || replay.sent.maySent.has("code")) return "none" as const;
    probed.current = true;
    return yield* runFoundCodeScreen(input, replay, onLinkScreen, record);
  });
