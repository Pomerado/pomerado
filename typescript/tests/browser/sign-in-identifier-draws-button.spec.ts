import { expect, test, type Page } from "@playwright/test";
import { Data, Effect, Either } from "effect";
import { observeSignInState } from "../../src/destinations/sign-in-state-scan.js";
import { appendSignInStates, signInStatesOf } from "../../src/destinations/sign-in-states.js";
import { makeInputAsker } from "../../src/inputs/callback.js";
import type { AutofillHooks } from "../../src/runtime/autofill-state.js";
import { typedValues } from "../../src/runtime/autofill-values.js";
import { replaySignInStates } from "../../src/runtime/sign-in-states-replay.js";
import { makeSignInBrowser } from "../../src/standalone/authentication.js";
import { hostKeyboard, hostPage } from "./autofill-host-page.js";

// A sign-in page that shows an identifier box alone and draws its Continue button only once
// something is typed, so a recording may hold the box with no submit.

const site = "https://site.example.test";
const login = { username: "owner@site.example.test", password: "synthetic-password" };
test.describe.configure({ timeout: 60_000 });

/** The page: its Continue, by `id`, drawn `lateMs` after the box takes its first input. */
const signInPage = (id: string, lateMs: number, more = "") => `<main><form id="form" method="post" action="/session">
<input id="email" name="email" type="email" aria-label="Email">${more}</form></main>
<script>
window.sends = [];
const form = document.getElementById("form");
let drawn = false;
document.getElementById("email").addEventListener("input", () => {
  if (drawn) return;
  drawn = true;
  setTimeout(() => form.insertAdjacentHTML("beforeend", '<button id="${id}">Continue</button>'), ${lateMs});
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  window.sends.push(document.activeElement.id);
  document.querySelector("main").innerHTML = '<p id="account">Signed in</p>';
});
</script>`;

class TestFailure extends Data.TaggedError("TestFailure")<{ readonly code: string }> {}

/** Replays the box recorded with no submit and, after it, the same box with `#continue`. */
const run = async (page: Page, html: string) => {
  await page.route(`${site}/**`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  const browser = await hostPage(page);
  const { keyboard } = await hostKeyboard(page);
  const signIn = makeSignInBrowser({ page: browser, keyboard, siteOrigin: site, authenticationOrigins: [], typing: { typed: false } });
  const alone = {
    top: site,
    boxes: [{ frame: site, kind: "identifier" as const, takes: "email" as const }],
    submit: false,
  };
  const step = { page: `${site}/sign-in`, fields: [{ selector: "#email", accepts: ["email" as const] }] };
  const recorded = appendSignInStates(signInStatesOf({}, []), {
    states: [
      { fingerprint: alone, step },
      { fingerprint: { ...alone, submit: true }, step: { ...step, submit: "#continue" } },
    ],
    signedIn: { selector: "#account" },
  });
  if ("refused" in recorded) throw new Error(recorded.refused);
  const failed = (code: string) => () => new TestFailure({ code });
  const hooks: AutofillHooks<TestFailure> = {
    inspect: signIn.inspect,
    fill: (input) => signIn.fill({ ...input, values: typedValues(input.step, input.values) }),
    ...(signIn.resubmit === undefined ? {} : { resubmit: signIn.resubmit }),
    check: (indicator, screens, challengeScreens) => signIn.confirm(indicator, screens, challengeScreens ?? screens),
    confirm: (indicator, _identifiers, screens, challengeScreens) =>
      signIn.confirm(indicator, screens, challengeScreens ?? screens),
    open: (url) => signIn.open(url).pipe(Effect.mapError(failed("open"))),
    markerVisible: (selector, screenPage, popup) =>
      signIn.markerVisible(selector, screenPage, popup).pipe(Effect.mapError(failed("marker"))),
  };
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await Effect.runPromise(
    Effect.either(
      replaySignInStates({
        library: recorded.library,
        observe: observeSignInState({ page: browser, siteOrigin: site, authenticationOrigins: [] }),
        hooks,
        entryUrl: `${site}/sign-in`,
        credentials: login,
        ask: makeInputAsker(() => Effect.succeed({})),
        broker: { register: () => Effect.void, registeredSecretMatches: () => Effect.succeed([]) },
        site: "site.example.test",
        correlation: undefined,
        emit: (event) => Effect.sync(() => void events.push(event)),
        failures: { unanswered: failed("unanswered"), unavailable: failed("unavailable") },
        timing: { stepWaitMs: 6_000, pollMs: 100 },
        quiet: { quietMs: 300, capMs: 2_000, enterMs: 1_500 },
        sent: { current: false },
      }),
    ),
  );
  if (Either.isLeft(ended)) throw ended.left;
  return { ended: ended.right, events, sends: await page.evaluate(() => Reflect.get(window, "sends")) };
};

test("a Continue drawn a moment after the identifier is typed is pressed, not Enter", async ({ page }) => {
  const { ended, sends, events } = await run(page, signInPage("continue", 700));
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(sends).toEqual(["continue"]);
  expect(events).toContainEqual(expect.objectContaining({ stage: "state", reason: "fuller_state" }));
});

test("Enter sends an identifier whose new Continue the recording doesn't know", async ({ page }) => {
  const { ended, sends, events } = await run(page, signInPage("renamed", 0));
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(sends).toEqual(["email"]);
  expect(events).toContainEqual({ stage: "retried", reason: "enter_after_typing" });
});

test("Enter doesn't send an identifier beside a hidden password the browser filled", async ({ page }) => {
  const hidden = '<input type="password" style="display:none" value="kept-by-the-browser">';
  const { ended, sends, events } = await run(page, signInPage("renamed", 0, hidden));
  expect(ended).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(sends).toEqual([]);
  expect(events).toContainEqual({ stage: "key_skipped", key: "Enter", reason: "other_field_filled" });
});
