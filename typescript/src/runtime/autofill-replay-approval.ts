import { Effect } from "effect";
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
export const pushSignIn: SignInAsk = { purpose: "approve_on_another_device", channel: "app" };

/** A device approval's confirmation, naming the number to pick when its screen showed one. */
export const withApprovalNumber = (prompt: string, number: string | undefined) =>
  number === undefined ? prompt : `${prompt} If it asks you to choose a number, pick ${number}.`;

/** How often an off-page approval's question looks at the page while it waits for the caller. */
const approvalLookMs = 2_000;

/**
 * An off-page approval's confirmation, for a device's request or an emailed link whose waiting page
 * moves on by itself, which closes on its own (`closesOnItsOwn`): while it is open the page is
 * looked at every `approvalLookMs`, and once `landed` finds the approval landed the question closes
 * and the replay goes on as after the caller's yes. A look that fails, or finds the approval's screen
 * or any other page, waits on, so only the caller's answer or the question's own end ends the wait
 * otherwise, and a no declines. True to go on. A device approval names the number its screen shows
 * (`withApprovalNumber`).
 */
export const confirmApproval = <E extends YieldableError>(
  input: Pick<AutofillReplayInput<E>, "ask" | "failures" | "site">,
  approval: AutofillApproval | undefined,
  number: string | undefined,
  landed: Effect.Effect<boolean, unknown>,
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
        if (yield* Effect.catchAllCause(landed, () => Effect.succeed(false))) return true;
      }
    }),
  );

/**
 * Whether a recorded approval landed while its question is open (`confirmApproval`), read without
 * navigating: the page has left the approval's page (`approvalPage`) and shows the signed-in marker
 * (`checkHere`) or the next recorded screen (`next`), on its page with its controls shown. The
 * approval's page, whatever it shows, and any page nobody recorded, such as one saying the request
 * expired, is not.
 */
export const approvalLanded = <E extends YieldableError, V extends string, L extends AutofillLogin>(
  input: AutofillReplayInput<E, V, L>,
  replay: Replay<E, V, L>,
  approvalPage: string,
  next: SignInRecipeStep | undefined,
) =>
  Effect.gen(function* () {
    const here = yield* replay.checkHere;
    const { url } = here;
    if (url === undefined || pageMatches(url, { page: approvalPage })) return false;
    if (here.signedIn) return true;
    if (next === undefined || !replay.matchesRecorded(url, next)) return false;
    const shown = yield* input.hooks.inspect(
      replay.resolve({ fields: next.fields, ...screenSubmit(next) }),
    );
    return !("outcome" in shown);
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
