import { Clock, Effect } from "effect";
import type { YieldableError } from "effect/Cause";
import {
  approvalNumberOf,
  type AutofillApproval,
  type AutofillPopup,
  pastedLinkPrompt,
  pastedSignInLink,
} from "../destinations/autofill-contracts.js";
import { pageMatches } from "../destinations/autofill-recipe.js";
import type { AutofillInspection } from "../destinations/autofill-step.js";
import type { SignInRecipeStep } from "../destinations/sign-in-recipe.js";
import { leftSignInScreens } from "./autofill-replay-pages.js";
import { returnedCredential, type Replay } from "./autofill-replay-session.js";
import { askOne, type AutofillReplayInput } from "./autofill-replay-steps.js";
import { type AutofillHooks, screenSubmit } from "./autofill-state.js";
import type { AutofillLogin } from "./autofill-values.js";
import type { SignInAsk } from "./input-request.js";

/**
 * The number a device approval's screen shows for the owner to pick, read once from its
 * `matchSelector` element: kept only when it is 1 to 3 digits (`approvalNumberOf`). None without a
 * selector, from a host that can't read one, or when the read fails, and nothing else of the page
 * is kept.
 */
export const approvalNumber = <E>(
  hooks: Pick<AutofillHooks<E>, "approvalNumber">,
  matchSelector: string | undefined,
  page: string,
  popup: AutofillPopup | undefined,
) => {
  const read = hooks.approvalNumber;
  if (matchSelector === undefined || read === undefined) return Effect.succeed(undefined);
  return read.call(hooks, matchSelector, page, popup).pipe(
    Effect.map(approvalNumberOf),
    Effect.orElseSucceed(() => undefined),
  );
};

/**
 * A sign-in approval's purpose (`SignInAsk`), with an emailed link's channel; a device's request
 * may have come by the site's app or a text, so its channel is unknown.
 */
export const approvalSignIn = (approval: AutofillApproval | undefined): SignInAsk =>
  approval === "email_link"
    ? { purpose: "approve_on_another_device", channel: "email" }
    : { purpose: "approve_on_another_device" };

/** A push confirm's purpose: the approval the site sent its app, by the push method picked. */
const pushSignIn: SignInAsk = { purpose: "approve_on_another_device", channel: "app" };

/** A device approval's confirmation, naming the number to pick when its screen showed one. */
export const withApprovalNumber = (prompt: string, number: string | undefined) =>
  number === undefined ? prompt : `${prompt} If it asks you to choose a number, pick ${number}.`;

/** How often an off-page approval's question looks at the page while it waits for the caller. */
const approvalLookMs = 2_000;

/** How long the page has to leave an off-page approval's screen once the caller says they approved. */
const approvalSettleMs = 90_000;

/**
 * What a look at an off-page approval's page found: the approval landed, its screen still shows, or
 * anything else, such as a page nobody recorded or one the look couldn't read.
 */
export type ApprovalLook = "landed" | "shown" | "other";

/** One look at an approval's page; a look that fails in any way finds `other`. */
const lookOnce = (look: Effect.Effect<ApprovalLook, unknown>) =>
  Effect.catchAllCause(look, () => Effect.succeed<ApprovalLook>("other"));

/**
 * One ask of an off-page approval's confirmation, for a device's request or an emailed link whose
 * waiting page moves on by itself, which closes on its own (`closesOnItsOwn`): while it is open the
 * page is looked at every `approvalLookMs`, and once `look` finds the approval landed the question
 * closes (`landed`). A look that fails, or finds anything else, waits on, so only the caller's
 * answer (true for a yes) or the question's own end ends it otherwise. A device approval names the
 * number its screen shows (`withApprovalNumber`).
 */
const askApproval = <E extends YieldableError>(
  input: Pick<AutofillReplayInput<E>, "ask" | "failures" | "site">,
  approval: AutofillApproval | undefined,
  number: string | undefined,
  look: Effect.Effect<ApprovalLook, unknown>,
) =>
  Effect.raceFirst(
    askOne(input, {
      id: "approved",
      type: "confirm",
      prompt:
        approval === "email_link"
          ? `Open the sign-in link ${input.site} emailed you. The job goes on by itself once you do.`
          : withApprovalNumber(
              `Approve the sign-in request ${input.site} sent to your device. The job goes on by itself once you do.`,
              number,
            ),
      closesOnItsOwn: true,
      signIn: approvalSignIn(approval),
    }).pipe(Effect.map((answer) => answer?.type === "confirm" && answer.value.confirmed)),
    Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(approvalLookMs);
        // A look that fails in any way, as one the page's navigation cut short, waits on.
        if ((yield* lookOnce(look)) === "landed") return "landed" as const;
      }
    }),
  );

/**
 * Whether an off-page approval's screen still shows `approvalSettleMs` after the caller's yes: the
 * page is looked at at once and every `pollMs`, as the replay looks for a screen, and the wait ends
 * as soon as a look finds it landed, or anything but the approval's screen, as every yes went on
 * before, a failed look too. It clicks and sends nothing.
 */
const stillShown = (look: Effect.Effect<ApprovalLook, unknown>, pollMs: number) =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + approvalSettleMs;
    for (;;) {
      if ((yield* lookOnce(look)) !== "shown") return false;
      const now = yield* Clock.currentTimeMillis;
      if (now >= until) return true;
      yield* Effect.sleep(Math.min(pollMs, until - now));
    }
  });

/**
 * An approval off the page, confirmed by the caller (`ask`: true for a yes, `landed` once its
 * question closed on its own). A yes goes on once the page leaves the approval's screen, since a
 * site may take the approval a while after the caller gives it: a screen still shown
 * `approvalSettleMs` after the yes (`stillShown`) has the caller asked once more, the same
 * question, whose own yes waits the same way and then goes on. A no declines. True to go on.
 */
const confirmOffPage = <E, R>(
  ask: Effect.Effect<boolean | "landed", E, R>,
  look: Effect.Effect<ApprovalLook, unknown>,
  pollMs: number,
) =>
  Effect.gen(function* () {
    for (let asks = 0; asks < 2; asks++) {
      const said = yield* ask;
      if (said !== true) return said === "landed";
      if (!(yield* stillShown(look, pollMs))) return true;
    }
    return true;
  });

/**
 * An off-page approval's confirmation (`askApproval`), which goes on at once when the page shows it
 * landed while its question is open, and otherwise as `confirmOffPage` says.
 */
export const confirmApproval = <E extends YieldableError>(
  input: Pick<AutofillReplayInput<E>, "ask" | "failures" | "site">,
  approval: AutofillApproval | undefined,
  number: string | undefined,
  look: Effect.Effect<ApprovalLook, unknown>,
  pollMs: number,
) => confirmOffPage(askApproval(input, approval, number, look), look, pollMs);

/**
 * A push the caller picked at a method choice, confirmed with a question that never closes on its
 * own: a yes waits while the page still shows what the method's press left (`look`), as an
 * approval's does (`confirmOffPage`). A no declines. True to go on.
 */
export const confirmPush = <E extends YieldableError>(
  input: Pick<AutofillReplayInput<E>, "ask" | "failures" | "site">,
  look: Effect.Effect<ApprovalLook, unknown>,
  pollMs: number,
) =>
  confirmOffPage(
    askOne(input, {
      id: "approved",
      type: "confirm",
      prompt: `Approve the sign-in request ${input.site} sent you, then confirm here.`,
      signIn: pushSignIn,
    }).pipe(Effect.map((answer) => answer?.type === "confirm" && answer.value.confirmed)),
    look,
    pollMs,
  );

/**
 * A look at a recorded approval's page (`confirmApproval`), read without navigating: the page shows
 * the signed-in marker (`checkHere`) or a later recorded screen (`later`), on its page with its
 * controls shown, which is `landed` once the page has left the approval's page (`approvalPage`).
 * On the approval's page, which a site may keep for the screens after it, that is `other`, and
 * anything else is `shown`. Any page nobody recorded, such as one saying the request expired, or one
 * the look couldn't place, is `other`.
 */
export const approvalLanded = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  approvalPage: string,
  later: readonly SignInRecipeStep[],
) =>
  Effect.gen(function* () {
    const here = yield* replay.checkHere;
    const { url } = here;
    if (url === undefined) return "other" as const;
    let moved = here.signedIn;
    for (const next of later) {
      if (moved) break;
      moved =
        replay.matchesRecorded(url, next) &&
        !(
          "outcome" in
          (yield* input.hooks.inspect(
            replay.resolve({ fields: next.fields, ...screenSubmit(next) }),
          ))
        );
    }
    if (pageMatches(url, { page: approvalPage }))
      return moved ? ("other" as const) : ("shown" as const);
    return moved ? ("landed" as const) : ("other" as const);
  });

/**
 * An email-link approval recorded with `delivery: "paste"`, whose link signs in only the browser
 * that opens it: the owner pastes the link into a protected question, the replay registers it with
 * the host's broker as `SIGN_IN_LINK` before anything opens it, and opens it on the sign-in's tab
 * through the host's `withoutRecording` where it has one, only when `pastedSignInLink` accepts it.
 * A link it doesn't accept is never opened (`approval_link_refused`), and no answer is a decline.
 * The replay's events, outcomes and recorded step leave the link out; how its copies are masked,
 * and the pages the link leads to, are the host's.
 */
export const openPastedLink = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  screen: Pick<AutofillInspection, "siteOrigin" | "authenticationOrigins">,
) =>
  Effect.gen(function* () {
    const answer = yield* askOne(input, {
      id: "sign_in_link",
      type: "secret",
      secretKind: "private_text",
      prompt: pastedLinkPrompt(input.site),
      signIn: { purpose: "other", channel: "email" },
    });
    if (answer?.type !== "secret") return "approval_declined" as const;
    const link = pastedSignInLink(answer.value, screen);
    for (const value of new Set([answer.value, answer.value.trim(), link ?? ""]))
      if (value !== "")
        yield* input.broker
          .register({ kind: "secret", entity: "SIGN_IN_LINK", value })
          .pipe(
            Effect.mapError((error) => input.failures.unavailable("broker.register", { error })),
          );
    if (link === undefined) return "approval_link_refused" as const;
    // The browser's own failure may quote the address it loaded: none of it goes on.
    const open = input.hooks
      .open(link)
      .pipe(
        Effect.mapError(() =>
          input.failures.unavailable("autofill.open", { context: { check: "pasted_link" } }),
        ),
      );
    yield* input.hooks.withoutRecording?.(open) ?? open;
    return "opened" as const;
  });

/** A page's origin, scheme, host and port; none for an opaque one, which matches nothing. */
const originOf = (page: string) => {
  const origin = URL.parse(page)?.origin;
  return origin === undefined || origin === "null" ? undefined : origin;
};

/**
 * Whether the page shown after the previous screen's submit is a recorded approval's screen, where
 * the owner approves the sign-in off the page. The recorded page is admitted as before. A site's
 * approval page often holds a code of its own in its path, and a recording may have saved the page
 * the site showed once the owner approved, so a new browser shows neither: any other page on the
 * recorded page's origin (`recordedPage`, a workspace screen's as this replay knows it) is
 * admitted too, unless it is one of the recorded screens or the entry page, shows a password field
 * or the credential screen the replay submitted again, or shows the signed-in marker already, which
 * signed the browser in with no approval (`signed_in`, which the sign-in's own check then verifies).
 * A page on any other origin is never admitted. Anything not admitted ends as before
 * (`screen_changed`).
 */
export const approvalScreen = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  recorded: SignInRecipeStep,
  recordedPage: string,
  page: string,
) =>
  Effect.gen(function* () {
    if (replay.matchesRecorded(page, recorded)) return "admitted" as const;
    const origin = originOf(recordedPage);
    if (
      origin === undefined ||
      originOf(page) !== origin ||
      !leftSignInScreens(replay.onScreens, input.entryUrl, page)
    )
      return "screen_changed" as const;
    const here = yield* replay.checkHere;
    if (here.signedIn) {
      yield* input.emit({ stage: "skipped", reason: "signed_in_indicator" });
      return "signed_in" as const;
    }
    if ("passwordFieldVisible" in here && here.passwordFieldVisible === true)
      return "screen_changed" as const;
    const returned = yield* returnedCredential({
      progress: replay.progress,
      sent: replay.sent,
      hooks: input.hooks,
    });
    return returned === undefined ? ("admitted" as const) : ("screen_changed" as const);
  });
