import { inspect } from "node:util";
import { Clock, Data, Duration, Effect, Either, Fiber, Option, TestClock, TestContext } from "effect";
import { expect, it } from "vitest";
import type { AutofillRecipeStep } from "../../src/destinations/autofill-recipe.js";
import { withCheck } from "../../src/destinations/autofill-refusal.js";
import type {
  AutofillInspection,
  AutofillRefusal,
  AutofillSignedIn,
  AutofillSignedInCheck,
  AutofillStepReport,
} from "../../src/destinations/autofill-step.js";
import {
  appendSignInStates,
  type BoxKind,
  type BoxTakes,
  containsFingerprint,
  decodeSignInStateEntries,
  decodeSignInStateEntry,
  maximumStates,
  noteSignInState,
  type ObservedState,
  observedSignInOf,
  sameBoxes,
  sameFingerprint,
  signInStateEntryText,
  type SignInStates,
  type SignInStatesChoices,
  signInStatesOf,
  signInStatesToRetire,
  type StateEntry,
  type StateFingerprint,
  stateEntry,
  withOpenerLook,
} from "../../src/destinations/sign-in-states.js";
import { statesPopup } from "../../src/destinations/sign-in-state-scan.js";
import { makeInputAsker } from "../../src/inputs/callback.js";
import type { HostedSignIn, SiteAnswer } from "../../src/runtime/autofill-replay-steps.js";
import type { AutofillHooks } from "../../src/runtime/autofill-state.js";
import { codeRowFields } from "../../src/runtime/autofill-unrecorded-code.js";
import type { InputAnswers } from "../../src/runtime/input-request.js";
import {
  replaySignInStates,
  type SignInStatesReplayInput,
  type SignInStatesStop,
} from "../../src/runtime/sign-in-states-replay.js";

// A sign-in replayed from a library of states on a scripted site: the page is read as a state
// after each action, matched to a known one and handled there.

class TestFailure extends Data.TaggedError("TestFailure")<{ readonly code: string }> {}

const origin = "https://example.test";
const link = `${origin}/magic?token=abc`;

/**
 * A screen: its path, its boxes by selector and kind, a code box's role and label as the scan
 * reads them, its buttons, and its visible texts.
 */
interface Screen {
  readonly path: string;
  readonly boxes: readonly {
    readonly selector: string;
    readonly kind: BoxKind;
    readonly role?: string;
    readonly label?: string;
    readonly takes?: BoxTakes;
    /** A code row's box count, the row read as its first box. */
    readonly count?: number;
  }[];
  /** A page with boxes: its main instruction and its ways, as the scan normalizes them. */
  readonly instruction?: string;
  readonly ways?: readonly string[];
  readonly buttons?: readonly string[];
  readonly texts?: readonly string[];
  /** The origin of the frame the boxes sit in, when not the page's own. */
  readonly frame?: string;
  /** Recorded error markers the screen shows. */
  readonly errors?: readonly string[];
  /** The button labels a page with no empty box is told by, as the scan normalizes them. */
  readonly labels?: readonly string[];
  /** Boxes the inspection finds that the look never counts, as boxes drawn transparent. */
  readonly unseen?: readonly string[];
  /** Boxes the site shows filled already, as an email it kept. */
  readonly filled?: readonly string[];
}

/**
 * A scripted site on fixture hooks: `next` says the screen a click on a screen goes to; `home` is
 * signed in. `looks` counts the page reads, for a screen that draws late. With `resubmit`, the host
 * can click a screen again, typing nothing, as for a submit key pressed in its last field, and
 * tells a code the page sent itself (`checksCodeSent`).
 */
const scriptedSite = (
  screens: Readonly<Record<string, Screen | ((looks: number) => Screen)>>,
  next: (screen: string, clicked: string) => string | undefined,
  options: { readonly resubmit?: boolean } = {},
) => {
  const site = { screen: "start", looks: 0, typed: new Map<string, string>(), opened: [] as string[] };
  const clicks: string[] = [];
  const fills: string[] = [];
  const shown = (): Screen => {
    const screen = screens[site.screen];
    return typeof screen === "function" ? screen(site.looks) : (screen ?? { path: "/home", boxes: [] });
  };
  const page = () => `${origin}${shown().path}`;
  const here = (): AutofillSignedInCheck =>
    site.screen === "home"
      ? { signedIn: true, url: page() }
      : { signedIn: false, failed: "indicator_not_visible", url: page() };
  const controls = () => [...shown().boxes.map((box) => box.selector), ...(shown().unseen ?? []), ...(shown().buttons ?? [])];
  const press = (pressed: string) => {
    clicks.push(pressed);
    const to = next(site.screen, pressed);
    if (to !== undefined && to !== site.screen) {
      site.screen = to;
      site.typed.clear();
    }
  };
  const hooks: AutofillHooks<TestFailure> = {
    open: (url) =>
      Effect.sync(() => {
        if (url === link) {
          site.opened.push(url);
          site.screen = "home";
          return;
        }
        site.screen = "start";
        site.typed.clear();
      }),
    check: () => Effect.sync(here),
    confirm: () => Effect.sync(here),
    markerVisible: (selector) => Effect.sync(() => (shown().errors ?? []).includes(selector)),
    inspect: (step) =>
      Effect.sync((): AutofillInspection | AutofillRefusal => {
        const missing = step.fields.findIndex((field) => !controls().includes(field.selector));
        if (missing >= 0) return { outcome: "refused", reason: "not_found", target: missing };
        if (step.submit !== undefined && !controls().includes(step.submit))
          return { outcome: "refused", reason: "not_found", target: "submit" };
        const target = {
          ownerUrl: shown().frame ?? null,
          documentOrigin: shown().frame ?? origin,
          actions: [`${origin}/session`],
          methods: ["post"],
          editable: true,
          control: "text" as const,
        };
        return {
          url: page(),
          // As a host's inspection reads it: origin and path alone.
          page: page().split("#")[0] ?? "",
          targets: {
            fields: step.fields.map((field) => ({ ...target, empty: !site.typed.has(field.selector) })),
            submit: step.submit === undefined ? null : target,
          },
          siteOrigin: origin,
          authenticationOrigins: [],
          screen: {
            origin,
            fields: step.fields.map((field) => ({
              tag: "input",
              role: null,
              formMethod: "post",
              type: "text",
              name: null,
              id: null,
              autocomplete: null,
              inputmode: null,
              label: null,
              placeholder: null,
              ariaLabel: shown().boxes.find(({ selector }) => selector === field.selector)?.label ?? null,
              text: null,
              slot: field.slot,
            })),
            submit: null,
            buttons: [],
          },
        };
      }),
    fill: ({ step, values }) =>
      Effect.sync((): AutofillStepReport => {
        step.fields.forEach((field, index) => {
          fills.push(field.slot);
          site.typed.set(field.selector, values[index] ?? "");
        });
        // A submit gone once the boxes were typed is refused, as the host refuses it.
        const gone = step.submit !== undefined && !controls().includes(step.submit);
        const pressed = step.submit ?? (step.submitKey === undefined ? undefined : "Enter");
        if (pressed !== undefined && !gone) press(pressed);
        return {
          outcome: "filled",
          fields: step.fields.map((field) => ({ slot: field.slot, status: "filled" as const })),
          submit: step.submit === undefined ? "none" : gone ? "refused" : "clicked",
          url: page(),
        };
      }),
    ...(options.resubmit !== true
      ? {}
      : {
          checksCodeSent: true,
          resubmit: ({ step }) =>
            Effect.sync((): AutofillStepReport => {
              press(step.codeKey ?? step.submit ?? step.submitKey ?? "");
              return {
                outcome: "filled",
                fields: step.fields.map((field) => ({ slot: field.slot, status: "filled" as const })),
                submit: "clicked",
                url: page(),
              };
            }),
        }),
  };
  const observe = Effect.sync((): ObservedState => {
    site.looks += 1;
    const screen = shown();
    const boxes = screen.boxes.map((box) => ({
      ...lookOf(screen, box),
      empty: !site.typed.has(box.selector) && !(screen.filled ?? []).includes(box.selector),
      submit: true,
    }));
    const empty = boxes.filter((box) => box.empty);
    return {
      fingerprint: {
        top: origin,
        boxes: empty.map(({ empty: _empty, submit: _submit, ...box }) => box),
        submit: empty.length > 0,
        // A page with no box read apart from a dialog or notice keeps the page as read whole beside it.
        ...(empty.length > 0 ? told(screen) : { message: screen.texts?.[0] ?? "", buttons: [...(screen.labels ?? [])], ...told(screen) }),
      },
      boxes,
      texts: screen.texts ?? [],
    };
  });
  return { hooks, observe, site, clicks, fills };
};

/** A box as a look holds it. */
const lookOf = (screen: Screen, { kind, role, label, takes, count }: Screen["boxes"][number]) => ({
  frame: screen.frame ?? origin,
  kind,
  ...(count === undefined ? {} : { count }),
  ...(role === undefined ? {} : { role }),
  ...(label === undefined ? {} : { label }),
  ...(takes === undefined ? {} : { takes }),
});
/** A page with boxes as its look tells it beside them: its instruction and its ways. */
const told = (screen: Screen) => ({
  ...(screen.instruction === undefined ? {} : { instruction: screen.instruction }),
  ...(screen.ways === undefined ? {} : { ways: [...screen.ways].sort() }),
});
/** A look as one read before boxes said what they take and pages kept their instruction and ways. */
const unkinded = ({ instruction: _instruction, ways: _ways, ...fingerprint }: StateFingerprint): StateFingerprint => ({
  ...fingerprint,
  boxes: fingerprint.boxes.map(({ takes: _takes, ...box }) => box),
});

/** The fingerprint a screen shows on arrival, every box empty. */
const arrival = (screen: Screen, message?: string): StateFingerprint => ({
  top: origin,
  boxes: screen.boxes.map((box) => lookOf(screen, box)),
  submit: screen.boxes.length > 0,
  ...(message === undefined ? {} : { message }),
  ...(screen.boxes.length === 0
    ? { message: message ?? screen.texts?.[0] ?? "", buttons: [...(screen.labels ?? [])] }
    : told(screen)),
});

/** A library of recorded sign-ins, each a list of states with their steps, appended in order. */
const libraryOf = (
  ...signIns: readonly (readonly { readonly fingerprint: StateFingerprint; readonly step: AutofillRecipeStep }[])[]
): SignInStates =>
  signIns.reduce<SignInStates>((library, states) => {
    const appended = appendSignInStates(library, { states, signedIn: { selector: "#account" } });
    if ("refused" in appended) throw new Error(appended.refused);
    return appended.library;
  }, signInStatesOf({}, []));

const email = { selector: "#email", accepts: ["email" as const] };
const password = { selector: "#password", slot: "password" as const };
const code = { selector: "#code", slot: "code" as const };
const stepAt = (path: string, fields: AutofillRecipeStep["fields"], submit?: string, more: object = {}) =>
  ({ page: `${origin}${path}`, fields, ...(submit === undefined ? {} : { submit }), ...more }) as AutofillRecipeStep;

const replay = (
  // A host's read of the page may come back empty, as a scan that failed.
  site: Omit<ReturnType<typeof scriptedSite>, "observe"> & { readonly observe: Effect.Effect<ObservedState | undefined> },
  library: SignInStates,
  options: {
    readonly username?: string;
    readonly password?: string;
    readonly valueFree?: boolean;
    /** The host's read of the site's answer: a fixed answer, or one read on each call. */
    readonly siteAnswer?: SiteAnswer | ((page?: readonly string[]) => SiteAnswer | undefined);
    readonly stepWaitMs?: number;
    readonly choices?: SignInStatesChoices;
    readonly rankMethod?: SignInStatesChoices["method"];
    /** How the host says the login signs in; a code login holds no password. */
    readonly loginWay?: SignInStatesReplayInput["loginWay"];
    /** The method the host picks at a method choice. */
    readonly hostMethod?: SignInStatesChoices["method"];
    readonly events?: Readonly<Record<string, unknown>>[];
    readonly from?: SignInStatesStop;
    /** The codes the owner gives in turn, the last one again after them, else a new one each time. */
    readonly codes?: readonly string[];
    /** Each question's prompt, in order. */
    readonly prompts?: string[];
    /** The host gives every code itself, a new one each time, as from an authenticator app. */
    readonly hostCodes?: boolean;
    readonly codeRowByPlace?: boolean;
    readonly inPlace?: boolean;
    /** The replay may hand off: what the person does in the browser before marking it done. */
    readonly handOff?: () => void;
    /** What the owner does off the page before confirming an approval. */
    readonly approve?: () => void;
    /** The owner approves off the page (`approve`) and never answers the approval's question. */
    readonly silent?: boolean;
    /** How long a page holds still, and the longest it gets to. */
    readonly quietMs?: number;
    readonly capMs?: number;
  } = {},
) => {
  const asked: string[] = [];
  let codesGiven = 0;
  let hostGiven = 0;
  const ask = makeInputAsker((request) =>
    Effect.sync(
      () =>
        Object.fromEntries(
          request.questions.map((question) => {
            asked.push(question.id);
            options.prompts?.push(question.prompt);
            return [
              question.id,
              question.id === "sign_in_link"
                ? link
                : question.type === "browser_handoff"
                  ? (options.handOff?.(), { done: true })
                  : question.type === "confirm"
                  ? (options.approve?.(), { confirmed: true })
                  : question.id === "code" && options.codes !== undefined
                    ? (options.codes[Math.min(codesGiven++, options.codes.length - 1)] ?? "")
                    : String(246810 + asked.length),
            ];
          }),
        ) as InputAnswers,
    ).pipe(
      Effect.flatMap((given) => (options.silent === true && "approved" in given ? Effect.never : Effect.succeed(given))),
    ),
  );
  return Effect.runPromise(
    Effect.either(
      replaySignInStates({
        library,
        observe: site.observe,
        hooks: site.hooks,
        entryUrl: `${origin}/sign-in`,
        credentials: options.valueFree
          ? undefined
          : {
              username: options.username ?? "owner@example.test",
              ...(options.loginWay?.way === "code" ? {} : { password: options.password ?? "secret-1" }),
            },
        ask,
        broker: { register: () => Effect.void, registeredSecretMatches: () => Effect.succeed([]) },
        site: "example.test",
        correlation: undefined,
        emit: (details) => Effect.sync(() => void options.events?.push(details)),
        failures: {
          unanswered: (cause) => new TestFailure({ code: `unanswered:${String(cause)}` }),
          unavailable: () => new TestFailure({ code: "unavailable" }),
        },
        ...(options.siteAnswer === undefined && options.hostMethod === undefined && options.hostCodes !== true
          ? {}
          : {
              hosted: {
                ...(options.hostCodes === true
                  ? { code: () => Effect.sync(() => ({ slot: "code" as const, value: String(100000 + ++hostGiven) })) }
                  : {}),
                ...(options.siteAnswer === undefined
                  ? {}
                  : {
                      siteAnswer: (page?: readonly string[]) =>
                        Effect.sync(() => {
                          const said = options.siteAnswer;
                          return typeof said === "function" ? said(page) : said;
                        }),
                    }),
                ...(options.hostMethod === undefined
                  ? {}
                  : { method: (offered) => Effect.succeed(offered.find((option) => option.method === options.hostMethod)) }),
              },
            }),
        ...(options.choices === undefined ? {} : { choices: options.choices }),
        ...(options.rankMethod === undefined ? {} : { rankMethod: options.rankMethod }),
        ...(options.loginWay === undefined ? {} : { loginWay: options.loginWay }),
        timing: { stepWaitMs: options.stepWaitMs ?? 300, pollMs: 2 },
        quiet: { quietMs: options.quietMs ?? 20, capMs: options.capMs ?? 120, enterMs: 40 },
        sent: { current: false },
        ...(options.from === undefined ? {} : { from: options.from }),
        ...(options.codeRowByPlace === undefined ? {} : { codeRowByPlace: options.codeRowByPlace }),
        ...(options.inPlace === undefined ? {} : { inPlace: options.inPlace }),
        ...(options.handOff === undefined ? {} : { handOff: true }),
      }),
    ),
  ).then((outcome) => {
    if (Either.isLeft(outcome)) throw outcome.left;
    return { ...outcome.right, asked };
  });
};

const emailScreen: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue"] };
const passwordScreen: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#go"] };
const codeScreen: Screen = { path: "/verify", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
const branches = libraryOf(
  [
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ],
  [
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ],
);

it("takes the password or the code state the site shows after the same email state", async () => {
  for (const [branch, screen] of [["password", passwordScreen], ["code", codeScreen]] as const) {
    const site = scriptedSite({ start: emailScreen, [branch]: screen }, (at, clicked) =>
      at === "start" && clicked === "#continue" ? branch : clicked === "#continue" ? undefined : "home",
    );
    const ended = await replay(site, branches);
    expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, loginProved: true });
    expect(site.fills).toEqual(["email", branch]);
    expect(ended.choices?.states).toEqual(ended.visited);
  }
});

const combined: Screen = {
  path: "/",
  boxes: [{ selector: "#email", kind: "identifier" }, { selector: "#password", kind: "password" }],
  buttons: ["#continue"],
};
const emailOnly: Screen = { path: "/", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue"] };

it("acts in a state read before as identifier boxes on a page now read as a code row, as it did then", async () => {
  // A row of six one-character boxes, read before one by one as identifier boxes taking what each
  // said, and now as one code row that says so: the code is typed, then Verify pressed, once.
  const digits = Array.from({ length: 6 }, (_, at) => `#d${at}`);
  const before: Screen = {
    path: "/verify",
    boxes: digits.map((selector) => ({ selector, kind: "identifier" as const, takes: "other" as const })),
    buttons: ["#verify"],
  };
  const now: Screen = {
    ...before,
    boxes: [{ selector: "#d0", kind: "code", role: "textbox", count: 6, takes: "other" }],
    unseen: digits.slice(1),
  };
  const codes = libraryOf([
    { fingerprint: arrival(before), step: stepAt("/verify", digits.map((selector) => ({ selector, slot: "code" as const })), "#verify") },
  ]);
  const verify = scriptedSite({ start: now }, (_at, clicked) => (clicked === "#verify" ? "home" : undefined));
  const verified = await replay(verify, codes);
  expect(verified).toMatchObject({ outcome: "signed_in" });
  expect(verify.fills).toEqual(Array<string>(6).fill("code"));
  expect(verify.clicks).toEqual(["#verify"]);
  expect(verified.asked.filter((id) => id === "code")).toHaveLength(1);
});

it("never holds a code picked from checkboxes as still showing on a page with no box", async () => {
  // The code state's look also reads as a page with no box, which only matches a stored look.
  const grid: Screen = {
    path: "/verify",
    boxes: [{ selector: "#grid", kind: "code", role: "checkbox" }],
    buttons: ["#verify"],
    instruction: "pick your code",
    ways: ["~"],
  };
  const elsewhere: Screen = { path: "/oops", boxes: [], texts: ["something went wrong"], labels: ["~ again"] };
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(grid), step: stepAt("/verify", [{ selector: "#grid", slot: "code" }], "#verify") },
  ]);
  const site = scriptedSite({ start: emailScreen, code: grid, oops: elsewhere }, (at, clicked) =>
    at === "start" && clicked === "#continue" ? "code" : clicked === "#verify" ? "oops" : undefined,
  );
  const ended = await replay(site, library);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(ended.asked.filter((id) => id === "code")).toHaveLength(1);
  expect(site.clicks).toEqual(["#continue", "#verify"]);
});

it("never matches a code picked from checkboxes with a typed code box, one a look read before boxes had a role holds or a code row", () => {
  const plain: StateFingerprint = { top: origin, boxes: [{ frame: origin, kind: "code" }], submit: true };
  const picked: StateFingerprint = { ...plain, boxes: [{ frame: origin, kind: "code", role: "checkbox" }] };
  const password = { frame: origin, kind: "password" } as const;
  expect(sameFingerprint(picked, plain)).toBe(false);
  expect(sameBoxes(picked, plain, true)).toBe(false);
  expect(containsFingerprint(picked, { ...plain, boxes: [...plain.boxes, password] })).toBe(false);
  // A row of six typed boxes, beside a state whose step types its one code.
  const row: StateFingerprint = { ...plain, boxes: [{ frame: origin, kind: "code", role: "textbox", count: 6 }] };
  const state = { fingerprint: picked, step: stepAt("/verify", [{ selector: "#grid", slot: "code" }], "#verify") };
  expect(sameFingerprint(row, state)).toBe(false);
  expect(sameBoxes(row, state)).toBe(false);
  expect(sameBoxes(row, state, true)).toBe(false);
  expect(containsFingerprint(state, { ...row, boxes: [...row.boxes, password] })).toBe(false);
});

it("acts in a state recorded under a notice with the dismiss of one recorded with it, where the page read apart from the notice is both", async () => {
  const whole: Screen = { path: "/", boxes: [], buttons: ["#c", "#x"], texts: ["we use cookies"], labels: ["~", "~ all"] };
  const under: Screen = { path: "/", boxes: [], buttons: ["#c"], texts: ["welcome back"], labels: ["~"] };
  const library = libraryOf(
    [{ fingerprint: arrival(whole), step: stepAt("/", [], "#c", { dismiss: "#x" }) }],
    [{ fingerprint: arrival(under), step: stepAt("/", [], "#c") }],
  );
  // The page read apart from the notice: the page under it, with the page read whole beside it.
  const shown: Screen = { ...under, buttons: ["#c", "#x"], instruction: "we use cookies", ways: ["~", "~ all"] };
  const site = scriptedSite({ start: shown }, (_at, clicked) => (clicked === "#c" ? "home" : undefined));
  const dismissed: (string | undefined)[] = [];
  const hooks: AutofillHooks<TestFailure> = {
    ...site.hooks,
    fill: (input) => {
      dismissed.push(input.step.dismiss);
      return site.hooks.fill(input);
    },
  };
  expect(await replay({ ...site, hooks }, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#c"]);
  expect(dismissed).toEqual(["#x"]);
});

it("takes a security question's state noted without its question whatever question the page asks, and says so", async () => {
  const question: Screen = { path: "/question", boxes: [{ selector: "#answer", kind: "identifier" }], buttons: ["#go"] };
  const answer = { selector: "#answer", slot: "private_answer" as const };
  const library = libraryOf([{ fingerprint: { ...arrival(question), message: "~ ~ ~" }, step: stepAt("/question", [answer], "#go") }]);
  const site = scriptedSite({ start: question }, () => "home");
  // The page asks its question as its main message, which the state was noted without.
  const observe = Effect.map(site.observe, (read) => ({ ...read, fingerprint: { ...read.fingerprint, message: "what was your first pet" } }));
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay({ ...site, observe }, library, { events })).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["private_answer"]);
  expect(events).toContainEqual({ stage: "state", state: library.states[0]?.key, reason: "any_question" });
});

it("takes a state whose step types a box the site shows filled already, as an email it kept, only where no state has the page's look", async () => {
  const both = { fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") };
  const events: Readonly<Record<string, unknown>>[] = [];
  const kept = scriptedSite({ start: { ...combined, filled: ["#email"] } }, () => "home");
  const library = libraryOf([both]);
  expect(await replay(kept, library, { events })).toMatchObject({ outcome: "signed_in", visited: [library.states[0]?.key] });
  expect(kept.fills).toEqual(["email", "password"]);
  expect(events).toContainEqual({ stage: "state", state: library.states[0]?.key, reason: "own_controls" });
  // A known state with the page's own look is taken as before.
  const passwordHere: Screen = { path: "/", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#continue"] };
  const again = scriptedSite({ start: { ...combined, filled: ["#email"] } }, () => "home");
  await replay(again, libraryOf([both], [{ fingerprint: arrival(passwordHere), step: stepAt("/", [password], "#continue") }]));
  expect(again.fills).toEqual(["password"]);
});

it("waits before pressing in a state another known state holds, and takes the fuller one it draws", async () => {
  const library = libraryOf(
    [{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }],
    [
      { fingerprint: arrival(emailOnly), step: stepAt("/", [email], "#continue") },
      { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
    ],
  );
  // The password box draws late: the page first reads as the email-only state.
  const site = scriptedSite({ start: (looks) => (looks < 4 ? emailOnly : combined), code: codeScreen }, (_at, clicked) =>
    clicked === "#continue" ? (site.site.typed.has("#password") ? "home" : "code") : "home",
  );
  const ended = await replay(site, library);
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["email", "password"]);
  expect(site.clicks).toEqual(["#continue"]);
});

it("stops when the state it pressed in shows again, never sending the password twice", async () => {
  const library = libraryOf([
    {
      fingerprint: arrival(passwordScreen),
      step: stepAt("/password", [password], "#go", {
        rejectedMarkers: [{ selector: "#wrong", slot: "password" }],
      }),
    },
  ]);
  const repeated = scriptedSite({ start: passwordScreen }, () => "start");
  const ended = await replay(repeated, library);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(repeated.fills).toEqual(["password"]);
  expect(repeated.clicks).toEqual(["#go"]);
  // The site's error marker shows with a text of its own, as most do.
  const wrong = { ...passwordScreen, errors: ["#wrong"], texts: ["that password is not right"] };
  const marked = scriptedSite({ start: passwordScreen, wrong }, () => "wrong");
  expect(await replay(marked, library)).toMatchObject({ outcome: "unclear", reason: "password_rejected" });
  expect(marked.fills).toEqual(["password"]);
});

it("never types into a state whose box sits in a frame off its recorded origin", async () => {
  const framed: Screen = { ...emailScreen, frame: "https://auth.example.test" };
  const library = libraryOf([
    { fingerprint: arrival(framed), step: stepAt("/sign-in", [email], "#continue", { page: "https://auth.example.test/sign-in" }) },
  ]);
  const site = scriptedSite({ start: { ...framed, frame: "https://other.example.test" } }, () => "home");
  // The page reads as the recorded state, but its box's frame is on another origin.
  const observe = Effect.map(site.observe, (observed) => ({
    ...observed,
    fingerprint: arrival(framed),
  }));
  const ended = await replay({ ...site, observe }, library);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "screen_origin_changed" });
  expect(site.fills).toEqual([]);
  // The top page on the recorded origin, the box in a frame on another.
  const onTop = libraryOf([{ fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") }]);
  const inFrame = scriptedSite({ start: { ...emailScreen, frame: "https://other.example.test" } }, () => "home");
  const looksTop = Effect.map(inFrame.observe, (observed) => ({ ...observed, fingerprint: arrival(emailScreen) }));
  expect(await replay({ ...inFrame, observe: looksTop }, onTop)).toMatchObject({ reason: "screen_origin_changed" });
  expect(inFrame.fills).toEqual([]);
});

it("ends with the host's refusal of the next state's controls on a page whose top origin no state has", async () => {
  const library = libraryOf([{ fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") }]);
  const site = scriptedSite({ start: emailScreen }, () => "home");
  // The page is on an origin the scan reads nothing on, so it looks blank there.
  const observe = Effect.map(site.observe, (read) => ({
    ...read,
    fingerprint: { top: "https://example-login.test", boxes: [], submit: false },
    boxes: [],
    texts: [],
  }));
  const refusing = (reason: AutofillRefusal["reason"]) => {
    const inspected: string[] = [];
    const inspect: typeof site.hooks.inspect = (step) =>
      Effect.sync((): AutofillRefusal => {
        inspected.push(...step.fields.map((field) => field.selector));
        return { outcome: "refused", reason };
      });
    return { inspected, site: { ...site, observe, hooks: { ...site.hooks, inspect } } };
  };
  const target = refusing("credential_target_refused");
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(target.site, library, { events })).toMatchObject({
    outcome: "unsent",
    reason: "credential_target_refused",
  });
  expect(target.inspected).toEqual(["#email"]);
  expect(events).toContainEqual(expect.objectContaining({ stage: "step", outcome: "refused", reason: "credential_target_refused" }));
  // Where the host finds no such controls there, it is still a page no state shows.
  const missing = refusing("not_found");
  expect(await replay(missing.site, library)).toMatchObject({ outcome: "unsent", reason: "state_not_shown" });
  expect(site.fills).toEqual([]);
});

const www = "https://www.example.test";
/** A screen in a frame on the sign-in host, and its state recorded with the host's page on top. */
const inHostFrame = (screen: Screen): Screen => ({ ...screen, frame: auth });
const onHost = (screen: Screen, fields: AutofillRecipeStep["fields"], submit: string) => ({
  fingerprint: { ...arrival(inHostFrame(screen)), top: auth },
  step: stepAt(screen.path, fields, submit, { page: `${auth}${screen.path}` }),
});
/** A scripted site whose screens named in `pages` show on that origin's page, not the site's. */
const onPages = (site: ReturnType<typeof scriptedSite>, pages: Readonly<Record<string, string>>) => {
  const at = (address: string) => {
    const top = pages[site.site.screen];
    return top === undefined ? address : `${top}${new URL(address).pathname}`;
  };
  const observe = Effect.map(site.observe, (read) => ({
    ...read,
    fingerprint: { ...read.fingerprint, top: pages[site.site.screen] ?? read.fingerprint.top },
  }));
  const inspect: typeof site.hooks.inspect = (step) =>
    Effect.map(site.hooks.inspect(step), (shown) =>
      "outcome" in shown ? shown : { ...shown, page: at(shown.page), url: at(shown.url ?? shown.page) },
    );
  return { ...site, observe, hooks: { ...site.hooks, inspect } };
};

it("takes a state recorded on its sign-in host where the site's own page shows its form in a frame on that host", async () => {
  const library = libraryOf([onHost(combined, [email, password], "#continue")]);
  // The password box draws late, as the page may still grow into the state.
  const site = scriptedSite({ start: (looks) => inHostFrame(looks < 20 ? emailOnly : combined) }, () => "home");
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { stepWaitMs: 2_000, events })).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["email", "password"]);
  expect(events).toContainEqual({ stage: "state", state: library.states[0]?.key, reason: "own_controls" });
  // On another page of the site, where the origin rule refuses the state, the page is still unknown.
  const other = onPages(scriptedSite({ start: inHostFrame(combined) }, () => "home"), { start: www });
  expect(await replay(other, library)).toMatchObject({ reason: "unknown_state" });
  expect(other.fills).toEqual([]);
});

it("takes the framed form a sign-in learned after its host's own, and never the host's form again where the origin rule refuses it", async () => {
  const framed = { fingerprint: arrival(inHostFrame(emailScreen)), step: stepAt("/sign-in", [email], "#continue") };
  const library = libraryOf([onHost(emailScreen, [email], "#continue"), framed]);
  const screens = { start: inHostFrame(emailScreen), framed: inHostFrame(emailScreen) };
  const learned = onPages(scriptedSite(screens, (at) => (at === "start" ? "framed" : "home")), { start: auth });
  expect(await replay(learned, library)).toMatchObject({ outcome: "signed_in" });
  expect(learned.fills).toEqual(["email", "email"]);
  // The same form framed on another host of the site after the host's own is a page no state knows.
  const refused = onPages(scriptedSite(screens, () => "framed"), { start: auth, framed: www });
  expect(await replay(refused, libraryOf([onHost(emailScreen, [email], "#continue")]))).toMatchObject({ reason: "unknown_state" });
  expect(refused.fills).toEqual(["email"]);
});

it("never acts again in a screen recorded both on its sign-in host and framed on the site's page when that page comes back", async () => {
  const library = libraryOf(
    [onHost(emailScreen, [email], "#continue"), onHost(codeScreen, [code], "#verify")],
    [
      { fingerprint: arrival(inHostFrame(emailScreen)), step: stepAt("/sign-in", [email], "#continue") },
      { fingerprint: arrival(inHostFrame(codeScreen)), step: stepAt("/verify", [code], "#verify") },
    ],
  );
  const site = scriptedSite({ start: inHostFrame(emailScreen), code: inHostFrame(codeScreen) }, (_at, clicked) =>
    clicked === "#continue" ? "code" : "start",
  );
  expect(await replay(site, library)).toMatchObject({ reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["email", "code"]);
});

it("never acts again in a state recorded on its sign-in host, taken framed, when that page comes back", async () => {
  const library = libraryOf([onHost(emailScreen, [email], "#continue"), onHost(codeScreen, [code], "#verify")]);
  const site = scriptedSite({ start: inHostFrame(emailScreen), code: inHostFrame(codeScreen) }, (_at, clicked) =>
    clicked === "#continue" ? "code" : "start",
  );
  expect(await replay(site, library)).toMatchObject({ reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["email", "code"]);
});

it("reads the site's answer where a framed form recorded on its sign-in host stands with a notice beside it", async () => {
  const library = libraryOf([onHost(passwordScreen, [password], "#go")]);
  const wrong = inHostFrame({ ...passwordScreen, texts: ["that password is not right"] });
  const site = scriptedSite({ start: inHostFrame(passwordScreen), wrong }, () => "wrong");
  expect(await replay(site, library, { siteAnswer: "refused" })).toMatchObject({ reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["password"]);
});

it("never takes another login's framed look-alike of a state that a choice of account the page never shows holds back, recorded on its sign-in host or on the site's page", async () => {
  const choose: Screen = { path: passwordScreen.path, boxes: [], buttons: ["#choose"], texts: ["choose an account"], labels: ["~ ~"] };
  const onSite = (screen: Screen, fields: AutofillRecipeStep["fields"], submit: string) => ({
    fingerprint: arrival(inHostFrame(screen)),
    step: stepAt(screen.path, fields, submit),
  });
  const screens = { start: inHostFrame({ ...passwordScreen, buttons: ["#go", "#go2"] }) };
  for (const recorded of [onHost, onSite]) {
    const library = libraryOf(
      [recorded(choose, [], "#choose"), recorded(passwordScreen, [password], "#go")],
      [onHost({ ...passwordScreen, buttons: ["#go2"] }, [password], "#go2")],
    );
    const route = library.states.filter((state) => state.step.submit !== "#go2").map((state) => state.key);
    const held = scriptedSite(screens, () => "home");
    expect(await replay(held, library, { choices: { states: route } })).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
    expect(held.fills).toEqual([]);
    // A login whose own route never held the choice takes its own state.
    const own = scriptedSite(screens, () => "home");
    expect(await replay(own, library, { choices: { states: route.slice(1) } })).toMatchObject({ outcome: "signed_in" });
    expect(own.clicks).toEqual(["#go"]);
  }
});

it("presses once more a press that typed no secret when the page kept its state", async () => {
  const start: Screen = { path: "/", boxes: [], buttons: ["#sign-in"], texts: ["welcome"] };
  const library = libraryOf([
    { fingerprint: arrival(start), step: stepAt("/", [], "#sign-in") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  let presses = 0;
  const site = scriptedSite({ start, password: passwordScreen }, (at, clicked) =>
    clicked === "#sign-in" ? (++presses > 1 ? "password" : at) : "home",
  );
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#sign-in", "#sign-in", "#go"]);
  // A press that sent the email, in a state that may lead to a code, is never made again.
  const kept = scriptedSite({ start: emailScreen }, () => undefined);
  expect(await replay(kept, branches)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(kept.clicks).toEqual(["#continue"]);
  // Nor a press alone that leads to a code box beside the identifier box the next step types.
  const send: Screen = { path: "/", boxes: [], buttons: ["#send-code"], texts: ["email me a code"] };
  const confirm: Screen = {
    path: "/confirm",
    boxes: [{ selector: "#email", kind: "identifier" }, { selector: "#code", kind: "code" }],
    buttons: ["#confirm"],
  };
  const sends = libraryOf([
    { fingerprint: arrival(send), step: stepAt("/", [], "#send-code") },
    { fingerprint: arrival(confirm), step: stepAt("/confirm", [email], "#confirm") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  let sent = 0;
  const once = scriptedSite({ start: send, confirm, verify: codeScreen }, (at, clicked) =>
    clicked === "#send-code" ? (++sent > 1 ? "confirm" : at) : clicked === "#confirm" ? "verify" : "home",
  );
  expect(await replay(once, sends)).toMatchObject({ reason: "state_repeated" });
  expect(once.clicks).toEqual(["#send-code"]);
});

// A storefront with no box, told by its message and buttons, can show one label otherwise in
// another browser or place: the state that presses its control at the same address is still it.
const storefront: Screen = {
  path: "/",
  boxes: [],
  buttons: ["#log-in", "#deals"],
  texts: ["fresh groceries, fast"],
  labels: ["~ in", "~", "~ up", "~"],
};
const storefrontState = { fingerprint: arrival(storefront), step: stepAt("/", [], "#log-in") };
const typedEmail = { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") };
const typedPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
const viaStorefront = libraryOf([storefrontState, typedEmail, typedPassword]);
const storefrontNext: Readonly<Record<string, string>> = {
  "#log-in": "email",
  "#sign-in": "email",
  "#continue": "password",
  "#go": "home",
};
const toSignIn = { email: emailScreen, password: passwordScreen };

it("takes a page with no box whose label gained a word for the state whose control shows at its address", async () => {
  const relabeled = { ...storefront, labels: ["~ in", "~ ~", "~ up", "~"] };
  const site = scriptedSite({ start: relabeled, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, viaStorefront, { events })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#log-in", "#continue", "#go"]);
  expect(events).toContainEqual({ stage: "state", state: viaStorefront.states[0]?.key, reason: "own_controls" });
});

it("takes a page with no box by its control where its path is the recorded one but a per-account segment or a trailing slash", async () => {
  for (const [recorded, live, more] of [
    ["/shop/", "/shop", {}],
    ["/u/*/shop", "/u/7/shop", { anySegments: [1] }],
  ] as const) {
    const library = libraryOf([
      { fingerprint: arrival({ ...storefront, path: recorded }), step: stepAt(recorded, [], "#log-in", more) },
      typedEmail,
      typedPassword,
    ]);
    const relabeled = { ...storefront, path: live, labels: ["~ in", "~ ~", "~ up", "~"] };
    const site = scriptedSite({ start: relabeled, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
    expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual(["#log-in", "#continue", "#go"]);
  }
});

it("presses once more a state told by its control when the page kept its look", async () => {
  const relabeled = { ...storefront, labels: ["~ in", "~ ~", "~ up", "~"] };
  let presses = 0;
  const site = scriptedSite({ start: relabeled, ...toSignIn }, (at, clicked) =>
    clicked === "#log-in" && ++presses === 1 ? at : storefrontNext[clicked],
  );
  expect(await replay(site, viaStorefront)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#log-in", "#log-in", "#continue", "#go"]);
});

it("never takes a page with no box at another address for a state, though its control shows, and says why no state was the page", async () => {
  const elsewhere = { ...storefront, path: "/deals", labels: ["~ in", "~ ~", "~ up", "~"] };
  // Reads of the page that come back empty, as a scan that failed: the first two, or every one
  // once the page held still long enough to be looked for by its control, until the step wait.
  let started = 0;
  for (const [stepWaitMs, empty] of [
    [300, (count: number) => count <= 2],
    [2_500, (_count: number) => Date.now() - started > 2_000],
  ] as const) {
    const site = scriptedSite({ start: elsewhere, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
    let reads = 0;
    const observe = Effect.map(site.observe, (read) => (empty(++reads) ? undefined : read));
    const events: Readonly<Record<string, unknown>>[] = [];
    started = Date.now();
    expect(await replay({ ...site, observe }, viaStorefront, { events, stepWaitMs })).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
    expect(site.clicks).toEqual([]);
    const unmatched = events.find((event) => event["stage"] === "states_unmatched");
    expect(unmatched).toMatchObject(stepWaitMs === 300
      ? { screenKind: "no_box_action", failedChecks: expect.arrayContaining(["route", "shape"]) }
      : { screenKind: "unreadable", failedChecks: ["unreadable"] });
  }
  // A page with a state's look whose control is gone.
  const gone = libraryOf([{ fingerprint: arrival(elsewhere), step: stepAt("/deals", [], "#gone") }, typedEmail, typedPassword]);
  const looked: Readonly<Record<string, unknown>>[] = [];
  const there = scriptedSite({ start: elsewhere, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(there, gone, { events: looked })).toMatchObject({ reason: "not_found" });
  expect(looked).toContainEqual(
    expect.objectContaining({ stage: "states_unmatched", failedChecks: ["shape", "submit"] }),
  );
});

it("never takes a state on a page that shows another empty box it would leave unfilled, though its controls show", async () => {
  const grown: Screen = { ...emailScreen, boxes: [...emailScreen.boxes, { selector: "#code", kind: "code" }] };
  const site = scriptedSite({ start: grown, password: passwordScreen }, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(site, libraryOf([typedEmail, typedPassword]))).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(site.fills).toEqual([]);
  // A press alone, as a "Next" whose control shows at its address, on a page that shows a box.
  const next: Screen = { path: "/sign-in", boxes: [], buttons: ["#next"], texts: ["one more step"], labels: ["~"] };
  const boxed: Screen = { ...next, boxes: [{ selector: "#phone", kind: "identifier", takes: "phone" }] };
  const pressed = scriptedSite({ start: boxed, password: passwordScreen }, () => "password");
  const nextFirst = libraryOf([{ fingerprint: arrival(next), step: stepAt("/sign-in", [], "#next") }, typedPassword]);
  expect(await replay(pressed, nextFirst)).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(pressed.clicks).toEqual([]);
});

it("never takes a page with no box by its control alone where its press may have a code sent", async () => {
  const sendPage: Screen = { path: "/send", boxes: [], buttons: ["#send"], texts: ["we will text you a code"], labels: ["~ ~"] };
  const library = libraryOf([
    { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#send") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  const site = scriptedSite({ start: { ...sendPage, labels: ["~ ~ ~"] }, code: codeScreen }, () => "code");
  expect(await replay(site, library)).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(site.clicks).toEqual([]);
});

// Two storefront states at one address, learned in turn, each pressing its own control.
const both: Screen = { ...storefront, buttons: ["#log-in", "#sign-in"] };
const twoStorefronts = libraryOf(
  [storefrontState, typedEmail, typedPassword],
  [{ fingerprint: arrival({ ...both, labels: ["~ ~", "~"] }), step: stepAt("/", [], "#sign-in") }, typedEmail, typedPassword],
);

it("takes a state whose whole look the page shows before one told by its control alone", async () => {
  const site = scriptedSite({ start: both, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, twoStorefronts, { events })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#log-in", "#continue", "#go"]);
  expect(events).not.toContainEqual(expect.objectContaining({ reason: "own_controls" }));
});

it("orders states told by their control alone as states of one look, the login's own first", async () => {
  const relabeled = { ...both, labels: ["~"] };
  const site = scriptedSite({ start: relabeled, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(site, twoStorefronts)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#sign-in", "#continue", "#go"]);
  const own = scriptedSite({ start: relabeled, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  const route = twoStorefronts.states.filter((state) => state.step.submit !== "#sign-in").map((state) => state.key);
  expect(await replay(own, twoStorefronts, { choices: { states: route } })).toMatchObject({ outcome: "signed_in" });
  expect(own.clicks).toEqual(["#log-in", "#continue", "#go"]);
});

it("takes a state by its control alone only once the page held still, as a whole look may still draw", async () => {
  // The header's control draws first, then the rest of the storefront.
  const header: Screen = { ...both, buttons: ["#sign-in"], labels: ["~"] };
  const drawing = scriptedSite({ start: (looks) => (looks < 4 ? header : both), ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(drawing, twoStorefronts)).toMatchObject({ outcome: "signed_in" });
  expect(drawing.clicks).toEqual(["#log-in", "#continue", "#go"]);
  // A page passing by after a press, with another state's control on it, is no state to press.
  const passing: Screen = { path: "/", boxes: [], buttons: ["#sign-in"], texts: ["one moment"], labels: ["~"] };
  let pressedAt = 0;
  const moving = scriptedSite(
    { start: both, loading: (looks) => (looks < pressedAt + 4 ? passing : emailScreen), password: passwordScreen },
    (_at, clicked) => {
      if (clicked !== "#log-in") return storefrontNext[clicked];
      pressedAt = moving.site.looks;
      return "loading";
    },
  );
  expect(await replay(moving, twoStorefronts)).toMatchObject({ outcome: "signed_in" });
  expect(moving.clicks).toEqual(["#log-in", "#continue", "#go"]);
});

it("reads every marker in one call where the host can, and checks alone only one that shows", async () => {
  const signIn = [
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ];
  // Three sign-ins of the same states, each with its own marker.
  const library = ["#account", "#profile", "#avatar"].reduce<SignInStates>((built, selector) => {
    const appended = appendSignInStates(built, { states: signIn, signedIn: { selector } });
    if ("refused" in appended) throw new Error(appended.refused);
    return appended.library;
  }, signInStatesOf({}, []));
  const site = scriptedSite({ start: emailScreen, password: passwordScreen }, (_at, clicked) =>
    clicked === "#continue" ? "password" : clicked === "#go" ? "home" : undefined,
  );
  const reads: number[] = [];
  const checked: (string | undefined)[] = [];
  const hooks: AutofillHooks<TestFailure> = {
    ...site.hooks,
    // Only an older sign-in's marker draws on the signed-in page.
    markersShown: (indicators) =>
      Effect.sync(() => {
        reads.push(indicators.length);
        const home = site.site.screen === "home";
        return { url: `${origin}/home`, shown: indicators.map((indicator) => home && indicator.selector === "#profile") };
      }),
    check: (indicator, ...rest) => {
      checked.push(indicator.selector);
      return site.hooks.check(indicator, ...rest);
    },
  };
  expect(await replay({ ...site, hooks }, library)).toMatchObject({ outcome: "signed_in" });
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((count) => count === 3)).toBe(true);
  // The marker that never shows is never checked alone; the one that shows is.
  expect(checked).not.toContain("#account");
  expect(checked).toContain("#profile");
});

it("never takes another login's state by its control where the login's own state should show", async () => {
  const route = twoStorefronts.states.filter((state) => state.step.submit !== "#sign-in").map((state) => state.key);
  // The page has the login's own state's whole look, but only the other state's control.
  const ownLook = scriptedSite({ start: { ...storefront, buttons: ["#sign-in"] }, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(ownLook, twoStorefronts, { choices: { states: route } })).toMatchObject({ reason: "not_found" });
  expect(ownLook.clicks).toEqual([]);
  // No state has the page's whole look, and the login's own state's control is gone.
  const relabeled = scriptedSite({ start: { ...both, labels: ["~"], buttons: ["#sign-in"] }, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(relabeled, twoStorefronts, { choices: { states: route } })).toMatchObject({ reason: "unknown_state" });
  expect(relabeled.clicks).toEqual([]);
});

it("never takes another login's state by its control in place of the login's own that a choice of account the page never shows holds back", async () => {
  const choose: Screen = { ...storefront, buttons: ["#choose", "#log-in"], texts: ["choose an account"] };
  const library = libraryOf(
    [{ fingerprint: arrival(choose), step: stepAt("/", [], "#choose") }, storefrontState, typedEmail, typedPassword],
    [{ fingerprint: arrival({ ...both, labels: ["~ ~", "~"] }), step: stepAt("/", [], "#sign-in") }, typedEmail, typedPassword],
  );
  const route = library.states.filter((state) => state.step.submit !== "#sign-in").map((state) => state.key);
  // No state has the page's whole look, and both logins' controls show.
  const relabeled = { start: { ...both, labels: ["~"] }, ...toSignIn };
  const held = scriptedSite(relabeled, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(held, library, { choices: { states: route } })).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(held.clicks).toEqual([]);
  // A login whose own route never held the choice takes its own state.
  const own = scriptedSite(relabeled, (_at, clicked) => storefrontNext[clicked]);
  expect(await replay(own, library, { choices: { states: route.slice(1) } })).toMatchObject({ outcome: "signed_in" });
  expect(own.clicks).toEqual(["#log-in", "#continue", "#go"]);
});

it("makes at the step wait a choice of account whose control shows on the page of the state it holds back, and says so", async () => {
  const choose: Screen = { ...storefront, buttons: ["#choose", "#log-in"], texts: ["choose an account"] };
  const library = libraryOf([{ fingerprint: arrival(choose), step: stepAt("/", [], "#choose") }, storefrontState, typedEmail, typedPassword]);
  // The page has the held-back state's look, and the choice's control shows though the look leaves it out.
  const next: Readonly<Record<string, string>> = { "#choose": "chosen", ...storefrontNext };
  const site = scriptedSite({ start: { ...storefront, buttons: ["#choose", "#log-in"] }, chosen: storefront, ...toSignIn }, (_at, clicked) => next[clicked]);
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { events })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#choose", "#log-in", "#continue", "#go"]);
  expect(events).toContainEqual({ stage: "state", state: library.states[0]?.key, reason: "first_choice" });
});

// After a press, a page at the address of the state just pressed that still shows another state's
// control is that state once it settled, first one the press was learned to lead to.
const changed: Screen = { ...storefront, buttons: ["#sign-in"], labels: ["~"] };
const pressedOn = () =>
  scriptedSite({ start: both, changed, ...toSignIn }, (_at, clicked) => (clicked === "#log-in" ? "changed" : storefrontNext[clicked]));

it("takes by its own controls, on the page of a state just pressed once it settled, a state that press never led to", async () => {
  const route = twoStorefronts.states.filter((state) => state.step.submit !== "#sign-in").map((state) => state.key);
  for (const choices of [undefined, { states: route }]) {
    const site = pressedOn();
    expect(await replay(site, twoStorefronts, choices === undefined ? {} : { choices })).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual(["#log-in", "#sign-in", "#continue", "#go"]);
  }
  // A state a repair learned right after that press is taken there.
  const [first] = twoStorefronts.states;
  const learned = appendSignInStates(twoStorefronts, {
    from: first?.key,
    states: [{ fingerprint: arrival(changed), step: stepAt("/", [], "#sign-in") }, typedEmail, typedPassword],
    signedIn: { selector: "#account" },
  });
  if ("refused" in learned) throw new Error(learned.refused);
  const relabeled = { ...changed, labels: ["~ ~"] };
  const site = scriptedSite({ start: both, changed: relabeled, ...toSignIn }, (_at, clicked) =>
    clicked === "#log-in" ? "changed" : storefrontNext[clicked],
  );
  expect(await replay(site, learned.library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#log-in", "#sign-in", "#continue", "#go"]);
});

it("never takes a state by its control where an address has a hash, but does whatever the page's main message", async () => {
  const step: Screen = { path: "/app", boxes: [], buttons: ["button.go"], texts: ["one more step"], labels: ["~"] };
  const plain = libraryOf([{ fingerprint: arrival(step), step: stepAt("/app", [], "button.go") }, typedPassword]);
  // A hash route's state: the control's inspection reads the origin and path alone, so it can't
  // confirm the hash, even one the page shows when read.
  const routed = libraryOf([
    { fingerprint: arrival({ ...step, path: "/app#/stay" }), step: stepAt("/app#/stay", [], "button.go") },
    typedPassword,
  ]);
  const relabeled = { ...step, labels: ["~ ~"] };
  for (const [library, start] of [
    [plain, { ...relabeled, path: "/app#/reset" }],
    [routed, { ...relabeled, path: "/app#/reset" }],
    [routed, { ...relabeled, path: "/app#/stay" }],
    [routed, relabeled],
  ] as const) {
    const site = scriptedSite({ start, password: passwordScreen }, () => "password");
    expect(await replay(site, library)).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
    expect(site.clicks).toEqual([]);
  }
  // Nor where the host's marker check reads the address without its hash: the control's own
  // inspection reads the live address too.
  const unhashed = scriptedSite({ start: { ...relabeled, path: "/app#/reset" }, password: passwordScreen }, () => "password");
  const hooks: AutofillHooks<TestFailure> = {
    ...unhashed.hooks,
    check: (...args) =>
      Effect.map(unhashed.hooks.check(...args), (checked) =>
        checked.url === undefined ? checked : ({ ...checked, url: checked.url.split("#")[0] ?? "" } as AutofillSignedInCheck),
      ),
  };
  expect(await replay({ ...unhashed, hooks }, plain)).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(unhashed.clicks).toEqual([]);
  // Nor where the inspection reads no live address at all.
  const unread = scriptedSite({ start: relabeled, password: passwordScreen }, () => "password");
  const blind: AutofillHooks<TestFailure> = {
    ...unread.hooks,
    inspect: (...args) =>
      Effect.map(unread.hooks.inspect(...args), (inspection) => {
        if (!("targets" in inspection)) return inspection;
        const { url: _url, ...rest } = inspection;
        return rest;
      }),
  };
  expect(await replay({ ...unread, hooks: blind }, plain)).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(unread.clicks).toEqual([]);
  // The same page with one label otherwise, or another main message too, is still that state.
  for (const start of [relabeled, { ...relabeled, texts: ["sign in"] }]) {
    const site = scriptedSite({ start, password: passwordScreen }, (_at, clicked) => (clicked === "button.go" ? "password" : "home"));
    expect(await replay(site, plain)).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual(["button.go", "#go"]);
  }
});

it("takes by its control a reworded page read as a dialog over the page, as the page read before was", async () => {
  const stay: Screen = { path: "/stay", boxes: [], buttons: ["#yes", "#help"], texts: ["stay signed in"], labels: ["~", "help"] };
  const stayState = { fingerprint: arrival(stay), step: stepAt("/stay", [], "#yes") };
  // Read now as the dialog over the page: its own message and button, the page as read whole beside them.
  const dialog: Screen = { ...stay, texts: ["stay signed in on this browser"], labels: ["~"], instruction: "stay signed in on this browser", ways: ["~", "help"] };
  const next: Readonly<Record<string, string>> = { "#continue": "password", "#go": "stay", "#yes": "home" };
  const site = scriptedSite({ start: emailScreen, password: passwordScreen, stay: dialog }, (_at, clicked) => next[clicked]);
  const led = libraryOf([typedEmail, typedPassword, stayState]);
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, led, { events })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#go", "#yes"]);
  expect(events).toContainEqual({ stage: "state", state: led.states[2]?.key, reason: "own_controls" });
});

it("takes by its own controls, once the login went out, a state whose control shows at its address whatever its words, never one that presses the control just pressed", async () => {
  const stay: Screen = { path: "/stay", boxes: [], buttons: ["#yes", "#no"], texts: ["stay signed in"], labels: ["~", "~ now"] };
  const stayState = { fingerprint: arrival(stay), step: stepAt("/stay", [], "#yes") };
  const next: Readonly<Record<string, string>> = { "#continue": "password", "#go": "stay", "#yes": "home" };
  const reworded = { ...stay, texts: ["stay signed in on this browser"] };
  const relabeled = { ...stay, labels: ["~", "~ ~"] };
  const site = (shown: Screen) =>
    scriptedSite({ start: emailScreen, password: passwordScreen, stay: shown }, (_at, clicked) => next[clicked]);
  // The password state led to it: taken whatever its message, and heard as told by its controls.
  const led = libraryOf([typedEmail, typedPassword, stayState]);
  const events: Readonly<Record<string, unknown>>[] = [];
  const taken = site(reworded);
  expect(await replay(taken, led, { events })).toMatchObject({ outcome: "signed_in" });
  expect(taken.clicks).toEqual(["#continue", "#go", "#yes"]);
  expect(events).toContainEqual({ stage: "state", state: led.states[2]?.key, reason: "own_controls" });
  const apart = libraryOf([typedEmail, typedPassword], [stayState]);
  const again = libraryOf([typedEmail, typedPassword, { fingerprint: arrival(stay), step: stepAt("/stay", [], "#go") }]);
  // So is one learned after no other state, or whose buttons read as another page's may: one alone,
  // or only lone words, each masked alike.
  const notice: Screen = { path: "/stay", boxes: [], buttons: ["#yes"], texts: ["we noticed a new sign-in"], labels: ["~"] };
  const bare = (shown: Screen) =>
    libraryOf([typedEmail, typedPassword, { fingerprint: arrival(shown), step: stepAt("/stay", [], "#yes") }]);
  const oneButton = { ...notice, labels: ["~ now"] };
  const twoBare = { ...notice, buttons: ["#yes", "#skip"], labels: ["~", "~"] };
  for (const [name, library, shown] of [
    ["buttons other than its own", led, relabeled],
    ["learned after no other state, its message drifted", apart, reworded],
    ["learned after no other state, its buttons drifted", apart, relabeled],
    ["one button, another page", bare(oneButton), { ...oneButton, texts: ["add a phone number"] }],
    ["one lone-word button, another page", bare(notice), { ...notice, texts: ["add a phone number"] }],
    ["only lone-word buttons, another page", bare(twoBare), { ...twoBare, texts: ["too many attempts"] }],
  ] as const) {
    const pressed = site(shown);
    expect(await replay(pressed, library), name).toMatchObject({ outcome: "signed_in" });
    expect(pressed.clicks, name).toEqual(["#continue", "#go", "#yes"]);
  }
  // One that presses the password state's own submit, which would go out once more.
  const stopped = site({ ...reworded, buttons: ["#go", "#no"] });
  expect(await replay(stopped, again)).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(stopped.clicks).toEqual(["#continue", "#go"]);
});

it("tells, at a state no one knows, its shape and the stored ones it was told from, value-free", async () => {
  const elsewhere: Screen = {
    ...storefront,
    path: "/sign-in/owner@example.test/42/AbCd",
    texts: ["fresh groceries in 30 minutes"],
    labels: ["~ in", "~ ~"],
  };
  const site = scriptedSite({ start: elsewhere, ...toSignIn }, (_at, clicked) => storefrontNext[clicked]);
  const ended = await replay(site, viaStorefront);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(ended.unknownState?.shapes).toEqual({
    observed: {
      host: "example.test",
      path: "/sign-in/~/#/~",
      boxes: [],
      submit: false,
      message: "~ ~ ~ # ~",
      buttons: ["~ ~", "~ ~"],
    },
    stored: [
      {
        key: viaStorefront.states[0]?.key,
        host: "example.test",
        path: "/",
        boxes: [],
        submit: false,
        message: "~ ~ ~",
        buttons: ["~", "~", "~ ~", "~ ~"],
      },
    ],
  });
});

it("asks for a new code when the site refuses one, as many times as a recipe's replay does", async () => {
  const library = libraryOf([
    {
      fingerprint: arrival(codeScreen),
      step: stepAt("/verify", [code], "#verify", { rejectedMarkers: [{ selector: "#bad-code", slot: "code" }] }),
    },
  ]);
  let tries = 0;
  const site = scriptedSite(
    { start: codeScreen, refused: { ...codeScreen, errors: ["#bad-code"] } },
    () => (++tries > 1 ? "home" : "refused"),
  );
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["code", "code"]);
  const always = scriptedSite({ start: codeScreen, refused: { ...codeScreen, errors: ["#bad-code"] } }, () => "refused");
  expect(await replay(always, library)).toMatchObject({ outcome: "unclear", reason: "code_rejected" });
  expect(always.fills).toEqual(["code", "code", "code"]);
});

it.each([
  ["at its marker", true],
  ["only by its code page staying", false],
] as const)("logs whether the site showed it refused a code, %s, when it asks for a new one", async (_case, shown) => {
  const library = libraryOf([
    {
      fingerprint: arrival(codeScreen),
      step: stepAt("/verify", [code], "#verify", { rejectedMarkers: [{ selector: "#bad-code", slot: "code" }] }),
    },
  ]);
  let tries = 0;
  const site = scriptedSite(
    { start: codeScreen, refused: { ...codeScreen, errors: ["#bad-code"] } },
    () => (++tries > 1 ? "home" : shown ? "refused" : undefined),
  );
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { events })).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["code", "code"]);
  expect(events).toContainEqual({ stage: "retried", reason: "state_code", refusalShown: shown });
});

it("types the password the site emptied beside a refused code again, and ends where either may be the one refused", async () => {
  const both: Screen = {
    path: "/verify",
    boxes: [
      { selector: "#password", kind: "password" },
      { selector: "#code", kind: "code" },
    ],
    buttons: ["#verify"],
  };
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    {
      fingerprint: arrival(both),
      step: stepAt("/verify", [password, code], "#verify", { rejectedMarkers: [{ selector: "#bad-code", slot: "code" }] }),
    },
  ]);
  // The site refuses the first code and empties both boxes, then takes the password with the next.
  const site = scriptedSite({ start: emailScreen, both, refused: { ...both, errors: ["#bad-code"] } }, (at) =>
    at === "start" ? "both" : site.site.typed.has("#password") && site.site.typed.get("#code") === "222222" ? "home" : "refused",
  );
  expect(await replay(site, library, { codes: ["111111", "222222"] })).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["email", "password", "code", "password", "code"]);
  // With no code marker, an emptied password may be the half refused: no second try.
  const unmarked = scriptedSite({ start: emailScreen, both, refused: both }, (at) => (at === "start" ? "both" : "refused"));
  expect(await replay(unmarked, library, { codes: ["111111", "222222"] })).toMatchObject({
    outcome: "unclear",
    reason: "ambiguous_combined_rejection",
  });
  expect(unmarked.fills).toEqual(["email", "password", "code"]);
});

it("never types the password a third time beside a refused code, on a page that asked for it again", async () => {
  const again: Screen = {
    path: "/password",
    boxes: [
      { selector: "#password", kind: "password" },
      { selector: "#code", kind: "code" },
    ],
    buttons: ["#verify"],
  };
  const library = libraryOf([
    typedEmail,
    typedPassword,
    {
      fingerprint: arrival(again),
      step: stepAt("/password", [password, code], "#verify", {
        refills: ["password"],
        rejectedMarkers: [{ selector: "#bad-code", slot: "code" }],
      }),
    },
  ]);
  // The site asks for the password again with a code, refuses the first code and empties both
  // boxes, and would take the password with the next.
  const site = scriptedSite(
    { start: emailScreen, password: passwordScreen, again, refused: { ...again, errors: ["#bad-code"] } },
    (_at, clicked) =>
      clicked === "#continue"
        ? "password"
        : clicked === "#go"
          ? "again"
          : site.site.typed.has("#password") && site.site.typed.get("#code") === "222222"
            ? "home"
            : "refused",
  );
  const ended = await replay(site, library, { codes: ["111111", "222222"] });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "code_rejected" });
  expect(site.fills).toEqual(["email", "password", "password", "code"]);
  expect(ended.asked).toEqual(["code"]);
});

it("waits for a slow site to check a code before asking for another", async () => {
  const library = libraryOf([
    {
      fingerprint: arrival(codeScreen),
      step: stepAt("/verify", [code], "#verify", { rejectedMarkers: [{ selector: "#bad-code", slot: "code" }] }),
    },
  ]);
  const slow = scriptedSite({ start: codeScreen }, () => {
    setTimeout(() => {
      slow.site.screen = "home";
    }, 50);
    return undefined;
  });
  expect(await replay(slow, library)).toMatchObject({ outcome: "signed_in" });
  expect(slow.fills).toEqual(["code"]);
});

// A code state recorded with no button: its page was to send the code by itself.
const autoCode = (more: object = {}) =>
  libraryOf([{ fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], undefined, more) }]);
const entered = (events: readonly Readonly<Record<string, unknown>>[]) =>
  events.filter((event) => event.stage === "retried" && event.reason === "enter_after_typing").length;

it("presses Enter once in the code box of a state with no button whose page never sends the code", async () => {
  const site = scriptedSite({ start: codeScreen }, (_at, pressed) => (pressed === "Enter" ? "home" : undefined), {
    resubmit: true,
  });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, autoCode(), { events })).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(site.fills).toEqual(["code"]);
  expect(site.clicks).toEqual(["Enter"]);
  expect(entered(events)).toBe(1);
});

it("never presses Enter after a fill whose page sent the code itself, while the site checks it", async () => {
  const site = scriptedSite({ start: codeScreen }, () => "home", { resubmit: true });
  // The page sends the code on its last digit and keeps its look a while as the site checks it.
  const fill: typeof site.hooks.fill = (call) =>
    Effect.map(site.hooks.fill(call), (report) => {
      setTimeout(() => {
        site.site.screen = "home";
      }, 150);
      return report.outcome === "filled" ? { ...report, submit: "page" as const } : report;
    });
  expect(await replay({ ...site, hooks: { ...site.hooks, fill } }, autoCode())).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["code"]);
  expect(site.clicks).toEqual([]);
});

it("presses Enter once for each code typed, and still ends at the code retry bound", async () => {
  const site = scriptedSite({ start: codeScreen }, () => undefined, { resubmit: true });
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await replay(site, autoCode(), { events });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "code_rejected" });
  // The state stood through each step wait after its Enter and its one Tab: no second Enter for
  // the same code.
  expect(site.fills).toEqual(["code", "code", "code"]);
  expect(site.clicks).toEqual(["Enter", "Tab", "Enter", "Tab", "Enter", "Tab"]);
  expect(entered(events)).toBe(3);
});

it("ends at the code retry bound when the host gives each code and the page empties its box with no refusal", async () => {
  // A box that sends its code itself, on a site that empties it after a wrong code, with no error,
  // and that signs in only on a sixth code.
  const site = scriptedSite({ start: codeScreen }, () => undefined);
  const fill: typeof site.hooks.fill = (call) =>
    Effect.map(site.hooks.fill(call), (report) => {
      site.site.typed.clear();
      if (site.fills.length >= 6) site.site.screen = "home";
      return report;
    });
  const ended = await replay({ ...site, hooks: { ...site.hooks, fill } }, autoCode(), { hostCodes: true });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "code_rejected" });
  expect(site.fills).toEqual(["code", "code", "code"]);
  expect(ended.asked).toEqual([]);
});

it("never takes the same code again when the code page stays with no refusal", async () => {
  // The site keeps its code page after the first press, with no error, and signs in on the second.
  // The owner gives the same code again first, which is asked again and never typed.
  let pressed = 0;
  const site = scriptedSite({ start: codeScreen }, () => (++pressed > 1 ? "home" : undefined));
  const typed: string[] = [];
  const fill: typeof site.hooks.fill = (call) =>
    Effect.sync(() => void typed.push(...call.values)).pipe(Effect.zipRight(site.hooks.fill(call)));
  const prompts: string[] = [];
  const library = libraryOf([{ fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") }]);
  const ended = await replay({ ...site, hooks: { ...site.hooks, fill } }, library, {
    codes: ["135790", "135790", "246802"],
    prompts,
  });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(typed).toEqual(["135790", "246802"]);
  expect(prompts[1]).toMatch(/^The site refused the last code\. /u);
});

it("never types again a code the site refused, after a later code whose page stayed with no refusal", async () => {
  // The site refuses the first code at its marker, which goes once a code is typed again; the
  // second code then stays with no marker.
  const site = scriptedSite(
    {
      start: codeScreen,
      refused: () => ({ ...codeScreen, errors: site.site.typed.has("#code") ? [] : ["#bad-code"] }),
    },
    () => "refused",
  );
  const typed: string[] = [];
  const fill: typeof site.hooks.fill = (call) =>
    Effect.sync(() => void typed.push(...call.values)).pipe(Effect.zipRight(site.hooks.fill(call)));
  const prompts: string[] = [];
  const library = libraryOf([
    {
      fingerprint: arrival(codeScreen),
      step: stepAt("/verify", [code], "#verify", { rejectedMarkers: [{ selector: "#bad-code", slot: "code" }] }),
    },
  ]);
  const ended = await replay({ ...site, hooks: { ...site.hooks, fill } }, library, {
    codes: ["111111", "222222", "111111"],
    prompts,
  });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "code_rejected" });
  expect(typed).toEqual(["111111", "222222"]);
  expect(prompts[1]).toMatch(/^The site refused the last code\. /u);
  expect(prompts[2]).toMatch(/^The site refused the last code\. /u);
});

// The host's read of the site's answer at a code page that stayed, counted, with the texts it got.
const reading = (said?: SiteAnswer) => {
  const reads = { count: 0, pages: [] as (readonly string[] | undefined)[] };
  return { reads, siteAnswer: (page?: readonly string[]) => (reads.count++, reads.pages.push(page), said) };
};

it("ends at once as a locked account when the site's answer to a code that didn't sign in says so", async () => {
  const verify = { ...codeScreen, texts: ["enter the code we emailed you."] };
  const site = scriptedSite(
    { start: verify, locked: { ...verify, texts: [...verify.texts, "your account is locked."] } },
    () => "locked",
  );
  const library = libraryOf([{ fingerprint: arrival(verify), step: stepAt("/verify", [code], "#verify") }]);
  const { reads, siteAnswer } = reading("locked");
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await replay(site, library, { siteAnswer, events });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "account_locked" });
  expect(ended.asked).toEqual(["code"]);
  expect(site.fills).toEqual(["code"]);
  // One read, of what the page shows that it didn't before the code.
  expect(reads.pages).toEqual([["your account is locked."]]);
  expect(events.some((event) => event.stage === "retried")).toBe(false);
});

it("reads the site's answer once at each code page that stayed, and never on a code that signs in", async () => {
  let pressed = 0;
  const site = scriptedSite({ start: codeScreen }, () => (++pressed > 1 ? "home" : undefined));
  const library = libraryOf([{ fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") }]);
  // Any answer but a locked account asks again for a new code.
  const { reads, siteAnswer } = reading("refused");
  const prompts: string[] = [];
  expect(await replay(site, library, { siteAnswer, prompts })).toMatchObject({ outcome: "signed_in" });
  expect(prompts[1]).toMatch(/^The site refused the last code\. /u);
  expect(site.fills).toEqual(["code", "code"]);
  expect(reads.count).toBe(1);
  const quick = scriptedSite({ start: codeScreen }, () => "home");
  const normal = reading("locked");
  expect(await replay(quick, library, { siteAnswer: normal.siteAnswer })).toMatchObject({ outcome: "signed_in" });
  expect(normal.reads.count).toBe(0);
});

it("asks for a new code the site refused at its marker without reading the site's answer", async () => {
  const library = libraryOf([
    {
      fingerprint: arrival(codeScreen),
      step: stepAt("/verify", [code], "#verify", { rejectedMarkers: [{ selector: "#bad-code", slot: "code" }] }),
    },
  ]);
  const site = scriptedSite({ start: codeScreen, refused: { ...codeScreen, errors: ["#bad-code"] } }, () => "refused");
  const { reads, siteAnswer } = reading("locked");
  expect(await replay(site, library, { siteAnswer })).toMatchObject({ outcome: "unclear", reason: "code_rejected" });
  expect(site.fills).toEqual(["code", "code", "code"]);
  expect(reads.count).toBe(0);
});

it("ends a password state that stayed as it came back, whatever the site's answer says of a lock", async () => {
  const library = libraryOf([{ fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") }]);
  const site = scriptedSite({ start: passwordScreen }, () => "start");
  const ended = await replay(site, library, { siteAnswer: "locked" });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["password"]);
});

it("presses Enter in the email box when its Continue went once the email was typed", async () => {
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
  ]);
  const site = scriptedSite(
    { start: () => ({ ...emailScreen, buttons: site.site.typed.has("#email") ? [] : ["#continue"] }) },
    (_at, pressed) => (pressed === "Enter" ? "home" : undefined),
  );
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["Enter"]);
});

it("opens the link the site's own answer says it emailed when the password state shows again", async () => {
  const library = libraryOf([
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  const site = scriptedSite({ start: passwordScreen }, () => "start");
  const ended = await replay(site, library, { siteAnswer: "link" });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.site.opened).toEqual([link]);
  expect(site.fills).toEqual(["password"]);
  // The site's answer is a new page: the same box, empty again, under a notice of its own.
  const told = scriptedSite(
    { start: passwordScreen, notice: { ...passwordScreen, texts: ["check your email for a link that signs you in."] } },
    () => "notice",
  );
  expect(await replay(told, library, { siteAnswer: "link" })).toMatchObject({ outcome: "signed_in" });
  expect(told.site.opened).toEqual([link]);
  expect(told.fills).toEqual(["password"]);
});

const notice = "check your email for a sign-in link";
const linkLibrary = libraryOf([
  { fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") },
  {
    fingerprint: { ...arrival(combined), message: notice },
    step: stepAt("/", [], undefined, { approval: "email_link", delivery: "paste" }),
  },
]);

it("opens the pasted link at the same boxes with a new notice after the press, a state of its own", async () => {
  const site = scriptedSite(
    { start: combined, sent: { ...combined, texts: [notice] } },
    (_at, clicked) => (clicked === "#continue" ? "sent" : undefined),
  );
  const ended = await replay(site, linkLibrary);
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.site.opened).toEqual([link]);
  expect(ended.asked).toEqual(["sign_in_link"]);
  expect(site.clicks).toEqual(["#continue"]);
});

it("ends at a notice it does not know after the password went, sending nothing again", async () => {
  const site = scriptedSite(
    { start: combined, other: { ...combined, texts: ["we could not find that account"] } },
    (_at, clicked) => (clicked === "#continue" ? "other" : undefined),
  );
  const ended = await replay(site, linkLibrary);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(ended.unknownState).toMatchObject({ sent: true, fingerprint: { message: "we could not find that account" } });
  expect(site.fills).toEqual(["email", "password"]);
  expect(site.site.opened).toEqual([]);
  // The outcome holds no typed value, however a host logs it.
  for (const logged of [JSON.stringify(ended), inspect(ended, { depth: null })])
    expect(logged).not.toMatch(/owner@example\.test|secret-1/u);
});

it("stops when the site goes back to a state it acted in before, typing nothing again", async () => {
  const emailState = { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") };
  const passwordState = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  // A second recording of the email state, its step told apart only by a marker, looks the same.
  const twin = {
    ...emailState,
    step: stepAt("/sign-in", [email], "#continue", { rejectedMarkers: [{ selector: "#unknown", slot: "email" }] }),
  };
  for (const library of [branches, libraryOf([emailState, passwordState], [twin])]) {
    const site = scriptedSite({ start: emailScreen, password: passwordScreen }, (_at, clicked) =>
      clicked === "#continue" ? "password" : "start",
    );
    const ended = await replay(site, library);
    expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.fills).toEqual(["email", "password"]);
    expect(site.clicks).toEqual(["#continue", "#go"]);
  }
});

it("waits at a notice state's boxes after its approval until the site signs in", async () => {
  const request = "we sent a sign-in request to your phone";
  const library = libraryOf([
    { fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") },
    { fingerprint: { ...arrival(combined), message: request }, step: stepAt("/", [], undefined, { approval: "device" }) },
  ]);
  // The site's page keeps the form and its request a moment after the owner approves.
  const site = scriptedSite({ start: combined, requested: { ...combined, texts: [request] } }, (_at, clicked) => {
    if (clicked !== "#continue") return undefined;
    setTimeout(() => {
      site.site.screen = "home";
    }, 100);
    return "requested";
  });
  const ended = await replay(site, library);
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(ended.asked).toEqual(["approved"]);
  expect(site.clicks).toEqual(["#continue"]);
});

it("asks for a new code when the site refuses one from a code box that sends itself", async () => {
  const library = libraryOf([
    {
      fingerprint: arrival(codeScreen),
      step: stepAt("/verify", [code], undefined, { rejectedMarkers: [{ selector: "#bad-code", slot: "code" }] }),
    },
  ]);
  const site = scriptedSite({ start: codeScreen, refused: { ...codeScreen, errors: ["#bad-code"] } }, () => undefined);
  let typed = 0;
  // The code box sends its form on its last digit.
  const fill: typeof site.hooks.fill = (call) =>
    Effect.map(site.hooks.fill(call), (report) => {
      site.site.screen = ++typed > 1 ? "home" : "refused";
      site.site.typed.clear();
      return report;
    });
  expect(await replay({ ...site, hooks: { ...site.hooks, fill } }, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["code", "code"]);
});

it("never takes an approval, which has no control of its own, on a page of another look", async () => {
  const approval: Screen = { path: "/approve", boxes: [], texts: ["approve the sign-in on your phone"] };
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(approval), step: stepAt("/approve", [], undefined, { approval: "device" }) },
  ]);
  // A page of its recorded origin that holds a code of its own in its path, or its own recorded
  // page with an error, whether or not the login's own route names it next.
  const named: Screen = { path: "/approve/a7f3", boxes: [], texts: ["approve the sign-in on ~ ~"] };
  const error: Screen = { ...approval, texts: ["something went wrong"] };
  for (const [shown, choices] of [
    [named, undefined],
    [named, { states: library.states.map((state) => state.key) }],
    [error, undefined],
  ] as const) {
    const site = scriptedSite({ start: emailScreen, shown }, (at) => (at === "start" ? "shown" : undefined));
    expect(await replay(site, library, choices === undefined ? {} : { choices })).toMatchObject({
      outcome: "unclear",
      reason: "unknown_state",
      asked: [],
    });
  }
});

it("goes on once an approval signs the page in, with no answer", { timeout: 10_000 }, async () => {
  const approval: Screen = { path: "/approve", boxes: [], texts: ["approve the sign-in on your phone"] };
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(approval), step: stepAt("/approve", [], undefined, { approval: "device" }) },
  ]);
  const site = scriptedSite({ start: emailScreen, approval }, (at) => (at === "start" ? "approval" : undefined));
  const ended = await replay(site, library, { silent: true, approve: () => void (site.site.screen = "home") });
  expect(ended).toMatchObject({ outcome: "signed_in", asked: ["approved"] });
});

it("never picks a sign-in method a second time when the page keeps the choice", async () => {
  const choose: Screen = { path: "/method", boxes: [], buttons: ["#text-me", "#use-password"], texts: ["how should we reach you"] };
  const methods = [
    { method: "sms", selector: "#text-me" },
    { method: "password", selector: "#use-password" },
  ];
  const library = libraryOf([{ fingerprint: arrival(choose), step: stepAt("/method", [], "#text-me", { methods }) }]);
  const site = scriptedSite({ start: choose }, () => undefined);
  expect(await replay(site, library)).toMatchObject({ reason: "state_repeated" });
  expect(site.clicks).toEqual(["#text-me"]);
});

it("takes a method choice that offers this login fewer methods by its message and its methods' controls", async () => {
  // Learned where the site offered a text and a call; this login is offered the text alone.
  const offered: Screen = { path: "/method", boxes: [], buttons: ["#text-me", "#call-me"], texts: ["~ it's you"], labels: ["~ me", "~ me"] };
  const methods = [
    { method: "sms" as const, selector: "#text-me" },
    { method: "call" as const, selector: "#call-me" },
  ];
  const chooser = { fingerprint: arrival(offered), step: stepAt("/method", [], "#text-me", { methods }) };
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    chooser,
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  const fewer: Screen = { ...offered, buttons: ["#text-me"], labels: ["~ me"] };
  const site = scriptedSite({ start: emailScreen, method: fewer, code: codeScreen }, (at, clicked) =>
    at === "start" ? "method" : clicked === "#text-me" ? "code" : "home",
  );
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { hostMethod: "sms", events })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#text-me", "#verify"]);
  expect(events).toContainEqual({ stage: "state", state: keyOf(chooser), reason: "own_controls" });
  // A page with that message where none of its methods' controls shows is still no state.
  const other = scriptedSite({ start: emailScreen, method: { ...fewer, buttons: ["#help"] } }, (at) =>
    at === "start" ? "method" : undefined,
  );
  expect(await replay(other, library, { hostMethod: "sms" })).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(other.clicks).toEqual(["#continue"]);
});

it("never takes another method choice by its methods' controls once a method was picked", async () => {
  // Two choosers with one message, learned in two sign-ins: a text or an email, and a text or a call.
  const textOrEmail: Screen = { path: "/method", boxes: [], buttons: ["#text-me", "#email-me"], texts: ["how should we reach you"], labels: ["text me", "email me"] };
  const textOrCall: Screen = { ...textOrEmail, buttons: ["#text-me", "#call-me"], labels: ["text me", "call me"] };
  const sms = { method: "sms" as const, selector: "#text-me" };
  const signIn = (chooser: Screen, other: { readonly method: "email" | "call"; readonly selector: string }) => [
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(chooser), step: stepAt("/method", [], "#text-me", { methods: [sms, other] }) },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ];
  const library = libraryOf(
    signIn(textOrEmail, { method: "email", selector: "#email-me" }),
    signIn(textOrCall, { method: "call", selector: "#call-me" }),
  );
  // The chooser stays drawn after the text, its button relabelled while the site sends it.
  const sending: Screen = { ...textOrEmail, labels: ["sending", "email me"] };
  const site = scriptedSite({ start: emailScreen, method: textOrEmail, sending }, (at, clicked) =>
    at === "start" ? "method" : clicked === "#text-me" ? "sending" : undefined,
  );
  expect(await replay(site, library, { hostMethod: "sms" })).toMatchObject({ reason: "unknown_state" });
  expect(site.clicks).toEqual(["#continue", "#text-me"]);
});

it("never takes another login's method choice by its controls right after a way in was picked", async () => {
  const chooser: Screen = { path: "/method", boxes: [], buttons: ["#use-password", "#email-me"], texts: ["how should we reach you"], labels: ["use password", "email me"] };
  const emailOnly: Screen = { ...chooser, buttons: ["#email-me"], labels: ["email me"] };
  const start = { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") };
  const viaEmail = { method: "email" as const, selector: "#email-me" };
  const library = libraryOf(
    [
      start,
      { fingerprint: arrival(chooser), step: stepAt("/method", [], "#use-password", { methods: [{ method: "password", selector: "#use-password" }, viaEmail] }) },
      { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    ],
    [
      start,
      { fingerprint: arrival(emailOnly), step: stepAt("/method", [], "#email-me", { methods: [viaEmail] }) },
      { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
    ],
  );
  // The password is picked, and the chooser stays drawn while the site loads the password page.
  const loading: Screen = { ...chooser, labels: ["loading", "email me"] };
  const site = scriptedSite({ start: emailScreen, method: chooser, loading }, (at, clicked) =>
    at === "start" ? "method" : clicked === "#use-password" ? "loading" : undefined,
  );
  expect(await replay(site, library, { hostMethod: "email" })).toMatchObject({ reason: "unknown_state" });
  expect(site.clicks).toEqual(["#continue", "#use-password"]);
});

it("never signs in on a page that can't tell before the password went in", { timeout: 8_000 }, async () => {
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  const between: Screen = { path: "/next", boxes: [], texts: ["taking you to your sign-in page"] };
  const site = scriptedSite({ start: emailScreen, between, password: passwordScreen }, (_at, clicked) => {
    if (clicked !== "#continue") return "home";
    setTimeout(() => {
      site.site.screen = "password";
    }, 2_000);
    return "between";
  });
  const hooks = { ...site.hooks, startedEmpty: true, confirmCantTell: () => Effect.void };
  const ended = await replay({ ...site, hooks }, library, { stepWaitMs: 10_000 });
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(ended).not.toHaveProperty("cantTell");
  expect(site.fills).toEqual(["email", "password"]);
  // Nor at a page no state knows with nothing sent.
  const chooser = scriptedSite({ start: { path: "/choose", boxes: [], buttons: ["#here"], texts: ["pick a place"] } }, () => undefined);
  const fresh = { ...chooser.hooks, startedEmpty: true, confirmCantTell: () => Effect.void };
  expect(await replay({ ...chooser, hooks: fresh }, library)).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  // Nor, before the step wait ran out, at a page no state knows while the password's code may come.
  const coded = libraryOf([
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  const phone: Screen = { path: "/phone", boxes: [{ selector: "#phone", kind: "identifier" }], buttons: ["#ok"] };
  const asked = scriptedSite({ start: passwordScreen, phone }, () => "phone");
  const tells = { ...asked.hooks, confirmCantTell: () => Effect.void };
  expect(await replay({ ...asked, hooks: tells }, coded)).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
});

it("never presses a look-alike of a state acted in that names the same control by another selector", async () => {
  const send: Screen = { path: "/send", boxes: [], buttons: ["#send", "button.send"], texts: ["we will text you a code"] };
  const sendState = { fingerprint: arrival(send), step: stepAt("/send", [], "#send") };
  const library = libraryOf(
    [
      { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
      sendState,
      { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
    ],
    [{ ...sendState, step: stepAt("/send", [], "button.send") }],
  );
  const next: Readonly<Record<string, string>> = { "#continue": "send", "#send": "code", "#verify": "send" };
  const site = scriptedSite({ start: emailScreen, send, code: codeScreen }, (_at, clicked) => next[clicked]);
  expect(await replay(site, library)).toMatchObject({ outcome: "unclear", reason: "state_repeated" });
  expect(site.clicks).toEqual(["#continue", "#send", "#verify"]);
});

it("acts in a text-only state that reads like one acted in before but presses another control", async () => {
  const notice: Screen = { path: "/notice", boxes: [], buttons: ["#next"], texts: ["~"] };
  const remember: Screen = { path: "/remember", boxes: [], buttons: ["#yes"], texts: ["~"] };
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(notice), step: stepAt("/notice", [], "#next") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    { fingerprint: arrival(remember), step: stepAt("/remember", [], "#yes") },
  ]);
  const next: Readonly<Record<string, string>> = { "#continue": "notice", "#next": "password", "#go": "remember", "#yes": "home" };
  const site = scriptedSite({ start: emailScreen, notice, password: passwordScreen, remember }, (_at, clicked) => next[clicked]);
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#next", "#go", "#yes"]);
});

it("runs the last check at the step wait before it ends where an earlier state shows again after the code", async () => {
  // After the code an offer shows over the home page, with its Log in behind it as the first state
  // showed it. The account shows only on its own page, which the full check opens.
  const home: Screen = { path: "/", boxes: [], buttons: ["#log-in"], texts: ["home"], labels: ["log in"] };
  const emailHere: Screen = { path: "/", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue"] };
  const codeHere: Screen = { path: "/", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
  const library = libraryOf([
    { fingerprint: arrival(home), step: stepAt("/", [], "#log-in") },
    { fingerprint: arrival(emailHere), step: stepAt("/", [email], "#continue") },
    { fingerprint: arrival(codeHere), step: stepAt("/", [code], "#verify") },
  ]);
  const next: Readonly<Record<string, string>> = { "#log-in": "email", "#continue": "code", "#verify": "offer" };
  const site = scriptedSite({ start: home, email: emailHere, code: codeHere, offer: home }, (_at, clicked) => next[clicked]);
  const confirm: typeof site.hooks.confirm = (...call) =>
    site.site.screen === "offer" ? Effect.succeed({ signedIn: true, url: `${origin}/account` }) : site.hooks.confirm(...call);
  const ended = await replay({ ...site, hooks: { ...site.hooks, confirm } }, library);
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(site.clicks).toEqual(["#log-in", "#continue", "#verify"]);
});

it("signs in on a page that can't tell where a sign-in on one address settles in place", { timeout: 8_000 }, async () => {
  // A dialog that never leaves its page: after the code it closes without the remember screen a
  // sign-in met once, and no marker shows there.
  const emailHere: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue"] };
  const codeHere: Screen = { path: "/sign-in", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
  const remember: Screen = { path: "/sign-in", boxes: [], buttons: ["#remember"], texts: ["remember this device?"] };
  const closed: Screen = { path: "/sign-in", boxes: [], texts: ["welcome back"] };
  const library = libraryOf([
    { fingerprint: arrival(emailHere), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(codeHere), step: stepAt("/sign-in", [code], "#verify") },
    { fingerprint: arrival(remember), step: stepAt("/sign-in", [], "#remember") },
  ]);
  const next: Readonly<Record<string, string>> = { "#continue": "code", "#verify": "closed" };
  const site = scriptedSite({ start: emailHere, code: codeHere, closed }, (_at, clicked) => next[clicked]);
  const confirmed: string[] = [];
  const hooks = { ...site.hooks, confirmCantTell: () => Effect.sync(() => void confirmed.push("confirmed")) };
  const ended = await replay({ ...site, hooks }, library, { stepWaitMs: 5_000 });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, cantTell: true });
  expect(confirmed).toEqual(["confirmed"]);
});

it("never lands in place on a sign-in on one address whose dialog closes back to its launcher", { timeout: 8_000 }, async () => {
  // A wrong password closes the dialog back to the page's Log in, with no error marker.
  const launcher: Screen = { path: "/sign-in", boxes: [], buttons: ["#log-in"], texts: ["home"], labels: ["log in"] };
  const emailHere: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue"] };
  const passwordHere: Screen = { path: "/sign-in", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#go"] };
  const remember: Screen = { path: "/sign-in", boxes: [], buttons: ["#remember"], texts: ["remember this device?"] };
  const library = libraryOf([
    { fingerprint: arrival(launcher), step: stepAt("/sign-in", [], "#log-in") },
    { fingerprint: arrival(emailHere), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordHere), step: stepAt("/sign-in", [password], "#go") },
    { fingerprint: arrival(remember), step: stepAt("/sign-in", [], "#remember") },
  ]);
  const next: Readonly<Record<string, string>> = { "#log-in": "email", "#continue": "password", "#go": "closed" };
  const site = scriptedSite(
    { start: launcher, email: emailHere, password: passwordHere, closed: launcher },
    (_at, clicked) => next[clicked],
  );
  const confirmed: string[] = [];
  const hooks = { ...site.hooks, confirmCantTell: () => Effect.sync(() => void confirmed.push("confirmed")) };
  const ended = await replay({ ...site, hooks }, library, { stepWaitMs: 3_000 });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "state_repeated" });
  expect(confirmed).toEqual([]);
});

it("keeps the evidence of the host's refusal of a state's controls in a step event when the replay ends on it", async () => {
  const library = libraryOf([{ fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") }]);
  const site = scriptedSite({ start: emailScreen }, () => undefined);
  // The page shows two Continue buttons.
  const evidence = { framesSearched: 1, matches: `${origin} 2/2` };
  const refused = withCheck({ outcome: "refused", reason: "ambiguous_match", target: "submit" }, "ambiguous_match", evidence);
  const inspect: typeof site.hooks.inspect = (step) =>
    step.submit === "#continue" ? Effect.succeed(refused) : site.hooks.inspect(step);
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await replay({ ...site, hooks: { ...site.hooks, inspect } }, library, { events });
  expect(ended).toMatchObject({ outcome: "unsent", reason: "ambiguous_match" });
  expect(events).toContainEqual({
    stage: "step",
    outcome: "refused",
    state: library.states[0]?.key,
    reason: "ambiguous_match",
    check: "ambiguous_match",
    ...evidence,
  });
});

it("signs in on a page that can't tell once it held still, before the step wait", { timeout: 4_000 }, async () => {
  const landing: Screen = { path: "/landing", boxes: [], texts: ["welcome back"] };
  const library = libraryOf([{ fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") }]);
  const site = scriptedSite({ start: passwordScreen, landing }, () => "landing");
  const confirmed: string[] = [];
  const hooks = { ...site.hooks, confirmCantTell: () => Effect.sync(() => void confirmed.push("confirmed")) };
  const ended = await replay({ ...site, hooks }, library, { stepWaitMs: 10_000 });
  expect(ended).toMatchObject({ outcome: "signed_in", cantTell: true });
  expect(confirmed).toEqual(["confirmed"]);
});

it("signs in on an account chooser that can't tell after a password whose press may lead to a code", async () => {
  const library = libraryOf([
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  const chooser: Screen = { path: "/choose", boxes: [], texts: ["choose an account"], labels: ["~", "~ ~"] };
  const site = scriptedSite({ start: passwordScreen, chooser }, () => "chooser");
  const hooks = { ...site.hooks, confirmCantTell: () => Effect.void };
  const ended = await replay({ ...site, hooks }, library);
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, cantTell: true });
  expect(site.fills).toEqual(["password"]);
});

it("ends unclear when the press after a typed password lost its call's answer", async () => {
  const library = libraryOf([{ fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") }]);
  const site = scriptedSite({ start: passwordScreen }, () => "home");
  const fill: typeof site.hooks.fill = (call) =>
    call.step.submit === undefined
      ? site.hooks.fill(call)
      : Effect.succeed({ outcome: "uncertain", reason: "fill_call_failed", failureDetail: {} } as AutofillStepReport);
  expect(await replay({ ...site, hooks: { ...site.hooks, fill } }, library)).toMatchObject({ outcome: "unclear" });
});

it("waits out a known state the page draws in part on arrival", async () => {
  const library = libraryOf([{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }]);
  const site = scriptedSite({ start: (looks) => (looks < 30 ? emailOnly : combined) }, () => "home");
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["email", "password"]);
});

it("verifies the marker in full before a page it does not know, sent or not", async () => {
  const landing: Screen = { path: "/landing", boxes: [], texts: ["welcome back"] };
  const library = libraryOf([{ fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") }]);
  for (const start of [passwordScreen, landing]) {
    const site = scriptedSite({ start, landing }, () => "landing");
    // The marker shows only on the account page the full check opens.
    const url = `${origin}/landing`;
    const hooks = {
      ...site.hooks,
      check: () => Effect.succeed<AutofillSignedInCheck>({ signedIn: false, failed: "indicator_not_visible", url }),
      confirm: () =>
        Effect.sync(
          (): AutofillSignedInCheck =>
            site.site.screen === "landing" || start === landing
              ? { signedIn: true, url }
              : { signedIn: false, failed: "indicator_not_visible", url },
        ),
    };
    expect(await replay({ ...site, hooks }, library)).toMatchObject({
      outcome: "signed_in",
      alreadySignedIn: start === landing,
    });
  }
});

/** A site whose sign-in opens from a home page's button, and the opens of its entry URL. */
const openerSite = () => {
  const home: Screen = { path: "/", boxes: [], buttons: ["#log-in"], texts: ["welcome"] };
  const site = scriptedSite({ start: home, email: emailScreen, password: passwordScreen }, (at, clicked) =>
    at === "start" && clicked === "#log-in"
      ? "email"
      : at === "email" && clicked === "#continue"
        ? "password"
        : at === "password" && clicked === "#go"
          ? "home"
          : undefined,
  );
  const opened: string[] = [];
  const hooks = {
    ...site.hooks,
    open: (url: string) => Effect.zipRight(Effect.sync(() => opened.push(url)), site.hooks.open(url)),
  };
  const library = libraryOf([
    { fingerprint: arrival(home), step: stepAt("/", [], "#log-in") },
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  return { site: { ...site, hooks }, opened, library };
};

it("goes on with the login from where a value-free check stopped, with no open and no press again", async () => {
  const { site, opened, library } = openerSite();
  const checked = await replay(site, library, { valueFree: true });
  expect(checked).toMatchObject({ outcome: "unsent", reason: "values_needed" });
  expect(site.fills).toEqual([]);
  expect(site.clicks).toEqual(["#log-in"]);
  const from = checked.stop?.();
  expect(from?.state).toBe(checked.visited.at(-1));
  if (from === undefined) throw new Error("no stop");
  const ended = await replay(site, library, { from });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, fromStop: { continued: true } });
  expect(opened).toEqual([`${origin}/sign-in`]);
  expect(site.clicks).toEqual(["#log-in", "#continue", "#go"]);
  expect(site.fills).toEqual(["email", "password"]);
  // The states it acted in count from the check's, the opener once.
  expect(ended.visited).toEqual(library.states.map((state) => state.key));
  expect(ended.choices?.states).toEqual(ended.visited);
});

it("opens the entry URL again when the page changed while the login was read", async () => {
  const { site, opened, library } = openerSite();
  const checked = await replay(site, library, { valueFree: true });
  const from = checked.stop?.();
  if (from === undefined) throw new Error("no stop");
  site.site.screen = "start";
  const ended = await replay(site, library, { from });
  expect(ended).toMatchObject({ outcome: "signed_in", fromStop: { continued: false, reason: "page_changed" } });
  expect(opened).toEqual([`${origin}/sign-in`, `${origin}/sign-in`]);
  expect(site.clicks).toEqual(["#log-in", "#log-in", "#continue", "#go"]);
  expect(ended.visited).toEqual(library.states.map((state) => state.key));
  // Its controls gone though the page reads the same, it opens the entry URL again too.
  const again = openerSite();
  const stop = (await replay(again.site, again.library, { valueFree: true })).stop?.();
  if (stop === undefined) throw new Error("no stop");
  const refused: AutofillRefusal = { outcome: "refused", reason: "not_found", target: 0 };
  const hidden = { ...again.site, hooks: { ...again.site.hooks, inspect: () => Effect.succeed(refused) } };
  const unseen = await replay(hidden, again.library, { from: stop, stepWaitMs: 20 });
  expect(unseen).toMatchObject({ fromStop: { continued: false, reason: "not_found" } });
  expect(again.opened).toHaveLength(2);
  expect(again.site.fills).toEqual([]);
  // The same boxes on another host are no longer the state: it opens the entry URL again.
  const moved = openerSite();
  const left = (await replay(moved.site, moved.library, { valueFree: true })).stop?.();
  if (left === undefined) throw new Error("no stop");
  const elsewhere = Effect.map(moved.site.observe, (observed) => ({
    ...observed,
    fingerprint: { ...observed.fingerprint, top: "https://example-login.test" },
  }));
  let looks = 0;
  const once = Effect.flatMap(Effect.sync(() => ++looks), (look) => (look === 1 ? elsewhere : moved.site.observe));
  expect(await replay({ ...moved.site, observe: once }, moved.library, { from: left })).toMatchObject({
    outcome: "signed_in",
    fromStop: { continued: false, reason: "page_changed" },
  });
  expect(moved.opened).toHaveLength(2);
  expect(moved.site.clicks).toEqual(["#log-in", "#log-in", "#continue", "#go"]);
});

it("goes on in a first state that needs a value as it would after opening the entry URL", async () => {
  const site = scriptedSite({ start: emailScreen, password: passwordScreen }, (at, clicked) =>
    at === "start" && clicked === "#continue" ? "password" : clicked === "#go" ? "home" : undefined,
  );
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  const checked = await replay(site, library, { valueFree: true });
  expect(checked).toMatchObject({ outcome: "unsent", reason: "values_needed", visited: [library.states[0]?.key] });
  expect(site.clicks).toEqual([]);
  const from = checked.stop?.();
  if (from === undefined) throw new Error("no stop");
  expect(await replay(site, library, { from })).toMatchObject({ outcome: "signed_in", fromStop: { continued: true } });
  expect(site.fills).toEqual(["email", "password"]);
  expect(site.clicks).toEqual(["#continue", "#go"]);
  // A replay with the values hands back no stop, and one given none says nothing of one.
  const valued = scriptedSite({ start: emailScreen, password: passwordScreen }, (at, clicked) =>
    at === "start" && clicked === "#continue" ? "password" : "home",
  );
  const fresh = await replay(valued, library);
  expect(fresh.stop).toBeUndefined();
  expect(fresh).not.toHaveProperty("fromStop");
});

it("goes on in a state told by its text after the state before, as the check told it", async () => {
  // The same email box, with a line the press brought: the state after the press is told by it.
  const start: Screen = { path: "/", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#use-email"] };
  const notice: Screen = { ...start, buttons: ["#continue"], texts: ["type your email"] };
  const library = libraryOf([
    { fingerprint: arrival(start), step: stepAt("/", [], "#use-email") },
    { fingerprint: arrival(start, "type your email"), step: stepAt("/", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  const site = scriptedSite({ start, notice, password: passwordScreen }, (at, clicked) =>
    at === "start" && clicked === "#use-email"
      ? "notice"
      : at === "notice" && clicked === "#continue"
        ? "password"
        : clicked === "#go"
          ? "home"
          : undefined,
  );
  const checked = await replay(site, library, { valueFree: true });
  expect(checked).toMatchObject({ outcome: "unsent", reason: "values_needed" });
  const from = checked.stop?.();
  if (from === undefined) throw new Error("no stop");
  expect(await replay(site, library, { from })).toMatchObject({ outcome: "signed_in", fromStop: { continued: true } });
  expect(site.clicks).toEqual(["#use-email", "#continue", "#go"]);
});

it("opens the entry URL again for a stop in a look-alike of a state the check acted in", async () => {
  // A press with nothing typed, then the same page as a learned look-alike that takes the password.
  const start: Screen = { path: "/", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#next", "#go"] };
  const pressed: Screen = { ...start, buttons: ["#go"] };
  const library = libraryOf([
    { fingerprint: arrival(start), step: stepAt("/", [], "#next") },
    { fingerprint: arrival(start), step: stepAt("/", [password], "#go") },
  ]);
  const site = scriptedSite({ start, pressed }, (at, clicked) =>
    at === "start" && clicked === "#next" ? "pressed" : at === "pressed" && clicked === "#go" ? "home" : undefined,
  );
  // A look-alike that types is taken once the page held still 1.5 s, long before the 30 s step wait.
  const checked = await replayOnClock(site, library, undefined, Effect.void, true, false, { valueFree: true });
  expect(checked.ended).toMatchObject({ outcome: "unsent", reason: "values_needed" });
  expect(checked.endedAt).toBeGreaterThanOrEqual(1_500);
  expect(checked.endedAt).toBeLessThan(5_000);
  const from = checked.ended.stop?.();
  if (from === undefined) throw new Error("no stop");
  // The page went back to the state before while the login was read; it looks the same.
  site.site.screen = "start";
  const { timedSite, at } = timed(site);
  const { ended, endedAt } = await replayOnClock(timedSite, library, undefined, Effect.void, true, false, { from });
  expect(ended).toMatchObject({ outcome: "signed_in", fromStop: { continued: false, reason: "state_alike" } });
  expect(site.clicks).toEqual(["#next", "#next", "#go"]);
  expect(site.fills).toEqual(["password"]);
  // From the entry URL, the look-alike waits for the settle again, and no step wait.
  expect((at.get("#password") ?? 0) - (at.get("#next") ?? Number.POSITIVE_INFINITY)).toBeGreaterThanOrEqual(1_500);
  expect(endedAt).toBeLessThan(5_000);
});

it("goes on from a check's stop into a learned look-alike once the page settled, long before the step wait", async () => {
  const landing: Screen = { path: "/", boxes: [], buttons: ["#log-in"], texts: ["welcome"] };
  const choice: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#use-password", "#go"] };
  const library = libraryOf([
    { fingerprint: arrival(landing), step: stepAt("/", [], "#log-in") },
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(choice), step: stepAt("/password", [], "#use-password") },
    { fingerprint: arrival(choice), step: stepAt("/password", [password], "#go") },
  ]);
  const next: Readonly<Record<string, string>> = { "#log-in": "email", "#continue": "choice", "#use-password": "again", "#go": "home" };
  const site = scriptedSite({ start: landing, email: emailScreen, choice, again: choice }, (_at, clicked) => next[clicked]);
  const checked = await replay(site, library, { valueFree: true });
  expect(checked).toMatchObject({ outcome: "unsent", reason: "values_needed" });
  const from = checked.stop?.();
  if (from === undefined) throw new Error("no stop");
  const { timedSite, at } = timed(site);
  const { ended, endedAt } = await replayOnClock(timedSite, library, undefined, Effect.void, true, false, { from });
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true, fromStop: { continued: true } });
  expect(site.clicks).toEqual(["#log-in", "#continue", "#use-password", "#go"]);
  expect(site.fills).toEqual(["email", "password"]);
  // The states it acted in count from the check's, so the look-alike is the one learned after the
  // press, taken once the page held still 1.5 s.
  expect(ended.visited).toEqual(library.states.map((state) => state.key));
  expect((at.get("#password") ?? 0) - (at.get("#use-password") ?? Number.POSITIVE_INFINITY)).toBeGreaterThanOrEqual(1_500);
  expect(endedAt).toBeLessThan(10_000);
});

it("stops a value-free check before a press that has the site send a link", async () => {
  const choose: Screen = { path: "/sign-in", boxes: [], buttons: ["#email-me"], texts: ["sign in"] };
  const sent: Screen = { path: "/sent", boxes: [], texts: ["check your inbox"] };
  const library = libraryOf([
    { fingerprint: arrival(choose), step: stepAt("/sign-in", [], "#email-me") },
    { fingerprint: arrival(sent), step: stepAt("/sent", [], undefined, { approval: "email_link" }) },
  ]);
  const site = scriptedSite({ start: choose, sent }, () => "sent");
  expect(await replay(site, library, { valueFree: true })).toMatchObject({
    outcome: "unsent",
    reason: "values_needed",
  });
  expect(site.clicks).toEqual([]);
});

it("counts a press that leads to a code page as sending, though the sign-in left that page by other ways", async () => {
  const start: Screen = { path: "/", boxes: [], buttons: ["#continue"], texts: ["welcome back"] };
  const texted: Screen = { path: "/code", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#other-ways"] };
  const ways: Screen = { path: "/ways", boxes: [], buttons: ["#email", "#call"], texts: ["other ways"] };
  const called: Screen = { path: "/call", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
  const methods = [
    { method: "email" as const, selector: "#email" },
    { method: "call" as const, selector: "#call" },
  ];
  const library = libraryOf([
    { fingerprint: arrival(start), step: stepAt("/", [], "#continue") },
    { fingerprint: arrival(texted), step: stepAt("/code", [], "#other-ways") },
    { fingerprint: arrival(ways), step: stepAt("/ways", [], "#call", { methods }) },
    { fingerprint: arrival(called, "we called you"), step: stepAt("/call", [code], "#verify") },
  ]);
  // A value-free check stops before the press that has the site text a code.
  const check = scriptedSite({ start, texted }, (_at, clicked) => (clicked === "#continue" ? "texted" : undefined));
  expect(await replay(check, library, { valueFree: true })).toMatchObject({ outcome: "unsent", reason: "values_needed" });
  expect(check.clicks).toEqual([]);
  // A page slow to leave it never gets that press again.
  const slow = scriptedSite({ start }, () => undefined);
  expect(await replay(slow, library)).toMatchObject({ reason: "state_repeated" });
  expect(slow.clicks).toEqual(["#continue"]);
});

// A sign-in whose text the site couldn't send: its code page showed a notice, dismissed by OK, and
// the sign-in went on by other ways to a call, whose code went into the same box. The page whose
// text went holds that box alone.
const texting: Screen = { path: "/", boxes: [], buttons: ["#sms"], texts: ["welcome back"] };
const textedCode: Screen = { path: "/code", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#other-ways", "#verify"] };
const otherWays: Screen = { path: "/ways", boxes: [], buttons: ["#email", "#call"], texts: ["other ways"] };
const sendsText = stepAt("/", [], "#sms", { methods: [{ method: "sms", selector: "#sms" }] });
const callInstead = stepAt("/ways", [], "#call", {
  methods: [
    { method: "email", selector: "#email" },
    { method: "call", selector: "#call" },
  ],
});

it("waits for a texted code page to hold still before typing a code recorded for another way, so a late notice goes first", async () => {
  const notice: Screen = { ...textedCode, buttons: ["#ok", ...(textedCode.buttons ?? [])] };
  const library = libraryOf([
    { fingerprint: arrival(texting), step: sendsText },
    { fingerprint: arrival(notice), step: stepAt("/code", [], "#ok") },
    { fingerprint: arrival(textedCode), step: stepAt("/code", [], "#other-ways") },
    { fingerprint: arrival(otherWays), step: callInstead },
    { fingerprint: arrival(textedCode), step: stepAt("/code", [code], "#verify") },
  ]);
  // The notice draws a few reads after the box.
  let pressedAt = 0;
  const site = scriptedSite({ start: texting, code: (looks) => (looks < pressedAt + 4 ? textedCode : notice) }, (_at, clicked) => {
    if (clicked !== "#sms") return "home";
    pressedAt = site.site.looks;
    return "code";
  });
  const ended = await replay(site, library, { hostMethod: "sms" });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#sms", "#ok"]);
  expect(ended.asked).toEqual([]);
});

it("types a code into the boxes of a code state recorded with other words right after a code was sent, and says so", async () => {
  const called = { fingerprint: arrival(textedCode, "we called you"), step: stepAt("/code", [code], "#verify") };
  const library = libraryOf([{ fingerprint: arrival(texting), step: sendsText }, called]);
  const site = scriptedSite({ start: texting, code: textedCode }, (_at, clicked) => (clicked === "#sms" ? "code" : "home"));
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { hostMethod: "sms", events })).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["code"]);
  expect(events).toContainEqual({ stage: "state", state: library.states[1]?.key, reason: "own_controls" });
});

it("never presses again a press on a code page that the page kept, as it may have the site send once more", async () => {
  const library = libraryOf([
    { fingerprint: arrival(texting), step: sendsText },
    { fingerprint: arrival(textedCode), step: stepAt("/code", [], "#resend") },
    { fingerprint: arrival(textedCode), step: stepAt("/code", [], "#other-ways") },
    { fingerprint: arrival(otherWays), step: callInstead },
    { fingerprint: arrival(textedCode, "we called you"), step: stepAt("/code", [code], "#verify") },
  ]);
  const resendOnly: Screen = { ...textedCode, buttons: ["#resend"] };
  const site = scriptedSite({ start: texting, code: resendOnly }, (_at, clicked) => (clicked === "#sms" ? "code" : undefined));
  expect(await replay(site, library, { hostMethod: "sms" })).toMatchObject({ reason: "state_repeated" });
  expect(site.clicks).toEqual(["#sms", "#resend"]);
});

it("hands the browser to a person at a hand-off state after the presses before it, then checks the marker", async () => {
  const start: Screen = { path: "/", boxes: [], buttons: ["#sign-in"], texts: ["welcome"] };
  const provider: Screen = { path: "/sso", boxes: [{ selector: "#user", kind: "identifier" }], buttons: ["#next"] };
  const signIn = { fingerprint: arrival(start), step: stepAt("/", [], "#sign-in") };
  const handOff = { fingerprint: arrival(provider), step: stepAt("/sso", [], undefined, { approval: "handoff" }) };
  const library = libraryOf([signIn, handOff]);
  const site = () => scriptedSite({ start, provider }, (_at, clicked) => (clicked === "#sign-in" ? "provider" : undefined));
  // A check that may not hand off stops there, unsent.
  const check = site();
  expect(await replay(check, library, { valueFree: true })).toMatchObject({ outcome: "unsent", reason: "values_needed" });
  expect(check.clicks).toEqual(["#sign-in"]);
  const handed = site();
  const prompts: string[] = [];
  const ended = await replay(handed, library, {
    valueFree: true,
    prompts,
    handOff: () => {
      handed.site.screen = "home";
    },
  });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, loginProved: false, handedOff: true });
  expect(prompts).toEqual(["Sign in to example.test in this browser, then mark it done."]);
  expect(handed.fills).toEqual([]);
  // A person who did not sign in leaves no marker.
  expect(await replay(site(), library, { valueFree: true, handOff: () => undefined })).toMatchObject({
    outcome: "unsent",
    reason: "handoff_not_signed_in",
  });
  // A page of another look, as a provider's own account picker, never signs in as one that can't tell.
  const picker: Screen = { path: "/sso/accounts", boxes: [], texts: ["choose an account"], labels: ["~"] };
  const other = () => scriptedSite({ start, picker }, (_at, clicked) => (clicked === "#sign-in" ? "picker" : undefined));
  const left = other();
  const hooks = { ...left.hooks, confirmCantTell: () => Effect.void };
  expect(await replay({ ...left, hooks }, library, { valueFree: true, handOff: () => undefined })).toMatchObject({
    outcome: "unsent",
    reason: "unknown_state",
  });
  // Nor where the login's own route names the hand-off next: a hand-off has no control of its own.
  const routed = other();
  expect(
    await replay({ ...routed, hooks: { ...routed.hooks, confirmCantTell: () => Effect.void } }, library, {
      valueFree: true,
      choices: { states: [signIn, handOff].map(keyOf) },
      handOff: () => undefined,
    }),
  ).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
});

it("appends only what a library did not hold, leaving every stored entry as it was", () => {
  const first = appendSignInStates(signInStatesOf({}, []), {
    states: [{ fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") }],
    signedIn: { selector: "#account" },
  });
  if ("refused" in first) throw new Error(first.refused);
  const stored = first.added.map(signInStateEntryText);
  const again = appendSignInStates(first.library, {
    states: [
      { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
      { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    ],
    signedIn: { selector: "#account" },
  });
  if ("refused" in again) throw new Error(again.refused);
  const read = [...stored, ...again.added.map(signInStateEntryText)].map(decodeSignInStateEntry);
  expect(read.every((entry) => entry !== undefined)).toBe(true);
  expect(again.added.map((entry) => entry.kind)).toEqual(["state", "transition", "transition"]);
  expect(signInStatesOf({}, read.flatMap((entry) => entry ?? [])).states.map(signInStateEntryText).slice(0, 1)).toEqual(
    stored.slice(0, 1),
  );
  // A stored entry whose key is not its content's reads as none.
  expect(decodeSignInStateEntry(stored[0]?.replace("#continue", "#other"))).toBeUndefined();
});

it("appends a sign-in that stopped on a page it never read with no marker, its last state leading nowhere", () => {
  const appended = appendSignInStates(signInStatesOf({}, []), {
    states: [
      { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
      { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
    ],
    signedIn: { selector: "#account" },
    open: true,
  });
  if ("refused" in appended) throw new Error(appended.refused);
  expect(appended.added.map((entry) => entry.kind)).toEqual(["state", "state", "transition"]);
  expect(appended.library.signedIn).toEqual([]);
});

it("refuses to append a state whose step its readers can't read back, and counts what a reader leaves out", () => {
  // A step with a field no reader knows, as a newer writer's step reads to an older reader.
  const unknown = stepAt("/sign-in", [email], "#continue", { sendsLater: true });
  const signedIn = { selector: "#account" };
  expect(
    appendSignInStates(signInStatesOf({}, []), { states: [{ fingerprint: arrival(emailScreen), step: unknown }], signedIn }),
  ).toEqual({ refused: "unsupported_step" });
  const known = appendSignInStates(signInStatesOf({}, []), {
    states: [{ fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") }],
    signedIn,
  });
  if ("refused" in known) throw new Error(known.refused);
  const unread = signInStateEntryText(stateEntry(arrival(passwordScreen), { ...unknown, page: `${origin}/password` }));
  expect(decodeSignInStateEntries([...known.added.map(signInStateEntryText), unread])).toEqual({
    entries: known.added,
    dropped: 1,
  });
});

it("retires the oldest states past the cap, or the least recently used where the host says, never one the recorded sign-in or a merge brings, and one on a saved route last", () => {
  const notice = (n: number) => ({
    fingerprint: { top: origin, boxes: [], submit: false, message: `Notice ${n}`, buttons: ["Ok"] },
    step: stepAt(`/notice/${n}`, [], "#ok"),
  });
  const full = libraryOf(
    [
      { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
      { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    ],
    ...Array.from({ length: maximumStates - 2 }, (_, n) => [notice(n)]),
  );
  expect(full.states).toHaveLength(maximumStates);
  const [oldest, next, ...rest] = full.states;
  // A repair that went on from the oldest state learns one more: that state stays, the next goes.
  const repaired = appendSignInStates(full, { from: oldest?.key, states: [notice(99)], signedIn: { selector: "#account" } });
  if ("refused" in repaired) throw new Error(repaired.refused);
  expect(repaired.retired).toEqual([next?.key]);
  expect(repaired.library.states.map((state) => state.key)).toEqual(
    [oldest, ...rest, repaired.added[0]].map((entry) => entry?.key),
  );
  expect(repaired.library.transitions.slice(0, full.transitions.length)).toEqual(full.transitions);
  // A state a login's saved route holds goes only after every other one, so here the next oldest
  // goes; with every state on a route, the oldest goes again.
  const elsewhere = { states: [notice(100)], signedIn: { selector: "#account" } };
  const routed = appendSignInStates(full, elsewhere, new Set([oldest?.key ?? ""]));
  const everyRouted = appendSignInStates(full, elsewhere, new Set(full.states.map((state) => state.key)));
  if ("refused" in routed || "refused" in everyRouted) throw new Error("refused");
  expect(routed.retired).toEqual([next?.key]);
  expect(everyRouted.retired).toEqual([oldest?.key]);
  // Where the host says when each state was last used, the least recently used goes, whatever its
  // age: the oldest, used since every other was added, stays and the next goes; one on a saved
  // route still goes only after every other one.
  const lastUsed = new Map(full.states.map((state, n) => [state.key, n]));
  lastUsed.set(oldest?.key ?? "", maximumStates);
  const used = appendSignInStates(full, elsewhere, new Set(), lastUsed);
  const usedRouted = appendSignInStates(full, elsewhere, new Set([next?.key ?? ""]), lastUsed);
  if ("refused" in used || "refused" in usedRouted) throw new Error("refused");
  expect(used.retired).toEqual([next?.key]);
  expect(usedRouted.retired).toEqual([rest[0]?.key]);
  // A host's merge of another library's entries, of more than one sign-in, retires by the same
  // order: two new states push out the two least recently used on no saved route, never the state
  // the merge brings that the library already holds.
  const other = libraryOf([notice(200)], [notice(201)]);
  const merged = [...other.states, ...other.transitions, ...other.signedIn, ...rest.slice(0, 1)];
  expect(signInStatesToRetire(full, merged, new Set([next?.key ?? ""]), lastUsed)).toEqual(
    rest.slice(1, 3).map((state) => state.key),
  );
});

it("fails loudly when a recorded step carries no state", () => {
  const signIn = { steps: [{ page: `${origin}/sign-in` }, { page: `${origin}/password` }] };
  const reading = (screen: Screen): ObservedState => ({
    fingerprint: arrival(screen),
    boxes: screen.boxes.map((box) => ({ frame: origin, kind: box.kind, empty: true, submit: true })),
    texts: [],
  });
  const recipe = {
    steps: [stepAt("/sign-in", [email], "#continue"), stepAt("/password", [password], "#go")],
    signedIn: { selector: "#account" },
  };
  noteSignInState({ steps: signIn.steps.slice(0, 1) }, reading(emailScreen));
  expect(observedSignInOf(signIn.steps, recipe)).toEqual({ missingFingerprint: 1 });
  noteSignInState(signIn, reading(passwordScreen));
  expect(observedSignInOf(signIn.steps, recipe)).toMatchObject({
    states: [{ fingerprint: arrival(emailScreen) }, { fingerprint: arrival(passwordScreen) }],
  });
});

/**
 * A replay on the test clock from 0, with the default 30 s step wait and quiet, the host's challenge
 * look `challenge` (none when absent), a host that reads a page state unless `pageState` is false,
 * and `meanwhile` beside it, as a page that changes on its own; a value-free check, or one going on
 * from a check's stop (`from`), or with the login's `choices`, as `extra` says.
 */
const replayOnClock = (
  site: ReturnType<typeof scriptedSite>,
  library: SignInStates,
  challenge?: AutofillHooks<TestFailure>["challenge"],
  meanwhile: Effect.Effect<void> = Effect.void,
  pageState = true,
  codes = false,
  extra: {
    readonly valueFree?: boolean;
    readonly from?: SignInStatesStop;
    readonly choices?: SignInStatesChoices | undefined;
    readonly hosted?: HostedSignIn<TestFailure>;
    /** How the host says the login signs in; a code login holds no password. */
    readonly loginWay?: SignInStatesReplayInput["loginWay"];
    /** The owner answers every question, each asked one noted here, and confirms with a yes. */
    readonly asked?: string[];
  } = {},
) => {
  const events: Readonly<Record<string, unknown>>[] = [];
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.fork(meanwhile);
      const running = yield* Effect.fork(
        replaySignInStates({
          library,
          observe: site.observe,
          hooks: {
            ...site.hooks,
            ...(challenge === undefined ? {} : { challenge }),
            ...(pageState ? { pageState: () => Effect.succeed({ parsed: true, shape: site.site.screen }) } : {}),
          },
          entryUrl: `${origin}/sign-in`,
          credentials: extra.valueFree
            ? undefined
            : { username: "owner@example.test", ...(extra.loginWay?.way === "code" ? {} : { password: "secret-1" }) },
          ...(extra.choices === undefined ? {} : { choices: extra.choices }),
          ...(extra.loginWay === undefined ? {} : { loginWay: extra.loginWay }),
          ask: makeInputAsker((request) =>
            extra.asked !== undefined
              ? Effect.sync(
                  () =>
                    Object.fromEntries(
                      request.questions.map((question) => {
                        extra.asked?.push(question.id);
                        return [question.id, question.type === "confirm" ? { confirmed: true } : "246810"];
                      }),
                    ) as InputAnswers,
                )
              : codes
                ? Effect.succeed(
                    Object.fromEntries(request.questions.map((question) => [question.id, "246810"])) as InputAnswers,
                  )
                : Effect.dieMessage("Unexpected question"),
          ),
          broker: { register: () => Effect.void, registeredSecretMatches: () => Effect.succeed([]) },
          site: "example.test",
          correlation: undefined,
          emit: (details) => Effect.sync(() => void events.push(details)),
          failures: {
            unanswered: (cause) => new TestFailure({ code: `unanswered:${String(cause)}` }),
            unavailable: () => new TestFailure({ code: "unavailable" }),
          },
          timing: { stepWaitMs: 30_000, pollMs: 250 },
          sent: { current: false },
          ...(extra.from === undefined ? {} : { from: extra.from }),
          ...(extra.hosted === undefined ? {} : { hosted: extra.hosted }),
        }),
      );
      for (let polls = 0; polls < 1_000; polls++) {
        if (Option.isSome(yield* Fiber.poll(running))) break;
        yield* TestClock.adjust(Duration.millis(250));
      }
      const ended = yield* Fiber.join(running);
      return { ended, endedAt: yield* Clock.currentTimeMillis, events };
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
};

// A site may take a push the owner picked a while after their yes: the page the push's press left
// is watched for about 90 s, and one that still shows it then has the owner asked once more, and
// only once.
it.each([
  ["lands 60 s in", 60_000, ["approved"]],
  ["still shows 90 s after the yes", 110_000, ["approved", "approved"]],
] as const)("watches a picked push the owner said yes to that %s", async (_case, landsAt, asks) => {
  const methods: Screen = { path: "/verify", boxes: [], buttons: ["#push", "#text"], texts: ["how should we check it's you"] };
  const pushed: Screen = { path: "/verify", boxes: [], texts: ["approve the sign-in on your phone"] };
  const site = scriptedSite({ start: emailScreen, methods, pushed }, (_at, clicked) =>
    clicked === "#continue" ? "methods" : clicked === "#push" ? "pushed" : undefined,
  );
  const byMethod = stepAt("/verify", [], "#text", {
    methods: [
      { method: "push" as const, selector: "#push" },
      { method: "sms" as const, selector: "#text" },
    ],
  });
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(methods), step: byMethod },
  ]);
  const lands = Effect.sleep(Duration.millis(landsAt)).pipe(Effect.andThen(() => void (site.site.screen = "home")));
  const asked: string[] = [];
  const { ended, endedAt } = await replayOnClock(site, library, undefined, lands, true, false, {
    choices: { method: "push" },
    asked,
  });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#push"]);
  expect(asked).toEqual(asks);
  expect(endedAt).toBeGreaterThanOrEqual(landsAt);
  expect(endedAt).toBeLessThan(landsAt + 3_000);
});

// A push's page a sign-in learned, with a button the person presses once they approved: the replay
// presses it right after the yes, with no wait and no second question.
it("presses a learned push page's button right after the yes", async () => {
  const methods: Screen = { path: "/verify", boxes: [], buttons: ["#push", "#text"], texts: ["how should we check it's you"] };
  const pushed: Screen = { path: "/verify", boxes: [], buttons: ["#done"], texts: ["approve on your phone, then press done"] };
  const next: Readonly<Record<string, string>> = { "#continue": "methods", "#push": "pushed", "#done": "home" };
  const site = scriptedSite({ start: emailScreen, methods, pushed }, (_at, clicked) => next[clicked]);
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    {
      fingerprint: arrival(methods),
      step: stepAt("/verify", [], "#push", {
        methods: [
          { method: "push" as const, selector: "#push" },
          { method: "sms" as const, selector: "#text" },
        ],
      }),
    },
    { fingerprint: arrival(pushed), step: stepAt("/verify", [], "#done") },
  ]);
  const asked: string[] = [];
  const { ended, endedAt } = await replayOnClock(site, library, undefined, Effect.void, true, false, {
    choices: { method: "push" },
    asked,
  });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#push", "#done"]);
  expect(asked).toEqual(["approved"]);
  expect(endedAt).toBeLessThan(30_000);
});

const checkpoint: Screen = { path: "/sign-in", boxes: [], buttons: ["#go-on"], texts: ["press the button to go on"] };
const twoStates = libraryOf([
  { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
  { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
]);
const toPassword = (_at: string, clicked: string) => (clicked === "#continue" ? "password" : "home");

/** The host's look: when the page shows `on`, it clears it into `to`; the time of each look. */
const lookingAt = (site: ReturnType<typeof scriptedSite>, on: string, to: string) => {
  const looks: number[] = [];
  const challenge = Effect.gen(function* () {
    looks.push(yield* Clock.currentTimeMillis);
    if (site.site.screen !== on) return undefined;
    site.site.screen = to;
    return { outcome: "cleared" as const, vendor: "first_party" };
  });
  return { looks, challenge };
};
const lookEvents = (events: readonly Readonly<Record<string, unknown>>[]) =>
  events.filter((event) => event.stage === "challenge_look");

/** The site with the time on the test clock each press and each box last went, by control. */
const timed = (site: ReturnType<typeof scriptedSite>) => {
  const at = new Map<string, number>();
  const fill: AutofillHooks<TestFailure>["fill"] = (request) =>
    Effect.flatMap(Clock.currentTimeMillis, (ms) => {
      at.set(request.step.fields.map((field) => field.selector).join() || (request.step.submit ?? ""), ms);
      return site.hooks.fill(request);
    });
  return { timedSite: { ...site, hooks: { ...site.hooks, fill } }, at };
};

it("ends on a page no state knows once it held still and the host ends there, long before the step wait", async () => {
  const unknown: Screen = { path: "/sign-in", boxes: [], texts: ["no account has that email"] };
  const site = scriptedSite({ start: emailScreen, unknown }, () => "unknown");
  let asked = 0;
  const landingEnds = Effect.sync(() => ++asked > 0);
  const none = Effect.succeed(undefined);
  const { ended, endedAt, events } = await replayOnClock(site, twoStates, none, Effect.void, true, false, {
    hosted: { landingEnds },
  });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(asked).toBe(1);
  expect(endedAt).toBeLessThan(5_000);
  // The step wait's own last pass runs at once, its deadline look included.
  expect(lookEvents(events).map((event) => event.look)).toEqual(["early", "deadline"]);
});

it("looks at a checkpoint page once it held still, long before the step wait, through the host's click again, and signs in", async () => {
  const site = scriptedSite({ start: checkpoint, email: emailScreen, password: passwordScreen }, toPassword);
  const { looks, challenge } = lookingAt(site, "start", "email");
  let resent = 0;
  const hosted: HostedSignIn<TestFailure> = { resubmit: () => (gate) => Effect.tap(gate, () => void (resent += 1)) };
  const { ended, endedAt, events } = await replayOnClock(site, twoStates, challenge, Effect.void, true, false, { hosted });
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(resent).toBe(1);
  expect(looks).toHaveLength(1);
  // The page held still 1.5 s (`landingSettleMs`, past `quietMs`), then the next look ran.
  expect(looks[0]).toBeGreaterThanOrEqual(1_500);
  expect(looks[0]).toBeLessThan(3_000);
  expect(endedAt).toBeLessThan(5_000);
  expect(lookEvents(events)).toEqual([{ stage: "challenge_look", look: "early", outcome: "cleared" }]);
});

it("looks for a challenge over a press that went once the box was typed, and the host may send the last step again", async () => {
  const passwordOnly: Screen = { path: "/", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#go"] };
  const library = libraryOf(
    [{ fingerprint: arrival({ ...passwordOnly, boxes: [...passwordOnly.boxes, { selector: "#code", kind: "code" }] }), step: stepAt("/", [password, code], "#go") }],
    [{ fingerprint: arrival(passwordOnly), step: stepAt("/", [password], "#go") }],
  );
  // A challenge covers the page's button once the password is typed, in a state another one holds.
  const site = scriptedSite({ start: passwordOnly, veiled: { ...passwordOnly, buttons: [] } }, (_at, clicked) =>
    clicked === "#go" ? "home" : undefined,
  );
  const fill = site.hooks.fill;
  const veiling = {
    ...site,
    hooks: {
      ...site.hooks,
      fill: (request: Parameters<typeof fill>[0]) =>
        Effect.map(fill(request), (report) => {
          if (request.step.submit === undefined) site.site.screen = "veiled";
          return report;
        }),
    },
  };
  const { looks, challenge } = lookingAt(site, "veiled", "start");
  let resent = 0;
  const hosted: HostedSignIn<TestFailure> = { resubmit: () => (gate) => Effect.tap(gate, () => void (resent += 1)) };
  const { ended, endedAt } = await replayOnClock(veiling, library, challenge, Effect.void, true, false, { hosted });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#go"]);
  expect(looks).toHaveLength(1);
  expect(resent).toBe(1);
  expect(endedAt).toBeLessThan(10_000);
});

it("keeps waiting for a slow page whose first state shows at 20 s after a look found nothing", async () => {
  const loading: Screen = { path: "/sign-in", boxes: [], texts: ["loading"] };
  const site = scriptedSite({ start: loading, email: emailScreen, password: passwordScreen }, toPassword);
  const { looks, challenge } = lookingAt(site, "none", "none");
  const drawn = Effect.sleep(Duration.seconds(20)).pipe(Effect.andThen(() => (site.site.screen = "email")));
  const { ended, endedAt, events } = await replayOnClock(site, twoStates, challenge, drawn);
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(endedAt).toBeGreaterThanOrEqual(20_000);
  expect(endedAt).toBeLessThan(30_000);
  expect(looks).toHaveLength(1);
  expect(looks[0]).toBeLessThan(3_000);
  expect(lookEvents(events)).toEqual([{ stage: "challenge_look", look: "early", outcome: "none" }]);
});

it("ends at the step wait on a page with no challenge, looking there again", async () => {
  const still: Screen = { path: "/sign-in", boxes: [], texts: ["one moment"] };
  const site = scriptedSite({ start: still }, () => undefined);
  const { looks, challenge } = lookingAt(site, "none", "none");
  const { ended, endedAt, events } = await replayOnClock(site, twoStates, challenge);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(endedAt).toBeGreaterThanOrEqual(30_000);
  expect(looks).toHaveLength(2);
  expect(looks[0]).toBeLessThan(3_000);
  expect(looks[1]).toBeGreaterThanOrEqual(30_000);
  expect(lookEvents(events)).toEqual([
    { stage: "challenge_look", look: "early", outcome: "none" },
    { stage: "challenge_look", look: "deadline", outcome: "none" },
  ]);
});

it("clears at the step wait's end a challenge revealed after the early look on a page that held", async () => {
  const still: Screen = { path: "/sign-in", boxes: [], texts: ["one moment"] };
  const site = scriptedSite({ start: still, email: emailScreen, password: passwordScreen }, toPassword);
  // A widget revealed in a frame from 10 s, which changes none of the page's text.
  const looks: number[] = [];
  const challenge = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    looks.push(now);
    if (now < 10_000 || site.site.screen !== "start") return undefined;
    site.site.screen = "email";
    return { outcome: "cleared" as const, vendor: "first_party" };
  });
  const { ended, events } = await replayOnClock(site, twoStates, challenge);
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(looks).toHaveLength(2);
  expect(looks[1]).toBeGreaterThanOrEqual(30_000);
  expect(lookEvents(events)).toEqual([
    { stage: "challenge_look", look: "early", outcome: "none" },
    { stage: "challenge_look", look: "deadline", outcome: "cleared" },
  ]);
});

it("distinguishes an absent submit, an unfamiliar code screen, and an unrecorded chooser", async () => {
  const entry = {
    ...emailScreen,
    boxes: [{ selector: "#email", kind: "identifier" as const, takes: "email" as const }],
  };
  const chooser = {
    path: "/choose",
    boxes: [],
    texts: ["Choose an account"],
    labels: ["Use another account"],
  };
  for (const [start, next, screenKind, failedChecks] of [
    [{ ...entry, buttons: [] }, undefined, "email", ["submit"]],
    [passwordScreen, codeScreen, "code", ["shape"]],
    [chooser, undefined, "no_box_chooser", ["shape"]],
  ] as const) {
    const events: Readonly<Record<string, unknown>>[] = [];
    const script = scriptedSite(
      next === undefined ? { start } : { start, next },
      () => (next === undefined ? undefined : "next"),
    );
    const library = next === undefined
      ? libraryOf([{ fingerprint: arrival(entry), step: stepAt("/sign-in", [email], "#continue") }])
      : libraryOf([{ fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") }]);
    const loading = screenKind === "email";
    const observe = Effect.map(script.observe, (read) => ({
      ...read,
      loading,
      ...(screenKind === "no_box_chooser" ? { noBoxKind: screenKind } : {}),
    }));
    await replay({ ...script, observe }, library, { events, codeRowByPlace: false });
    expect(events.filter(({ stage }) => stage === "states_unmatched")).toEqual([
      { stage: "states_unmatched", screenKind, failedChecks, loading },
    ]);
  }
});

it("looks early at a page whose known state's controls have not shown", async () => {
  // The code state's fingerprint, with its box under another control than the one recorded.
  const drawnElsewhere: Screen = { path: "/verify", boxes: [{ selector: "#other-code", kind: "code" }] };
  const library = libraryOf([{ fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") }]);
  const site = scriptedSite({ start: drawnElsewhere }, () => undefined);
  const { looks, challenge } = lookingAt(site, "none", "none");
  const { ended, endedAt } = await replayOnClock(site, library, challenge);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "not_found" });
  expect(endedAt).toBeGreaterThanOrEqual(30_000);
  expect(looks).toHaveLength(2);
  expect(looks[0]).toBeLessThan(3_000);
});

it("ends at the step wait as before on a host with no challenge look", async () => {
  const site = scriptedSite({ start: checkpoint, email: emailScreen }, toPassword);
  const { ended, endedAt, events } = await replayOnClock(site, twoStates);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(endedAt).toBeGreaterThanOrEqual(30_000);
  expect(lookEvents(events)).toEqual([]);
});

it("looks only at the step wait's end when a known state sits in a pop-up", async () => {
  const popup = { opener: "primary", origin: "https://accounts.example.test" } as const;
  const library = libraryOf([{ fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue", { popup }) }]);
  const still: Screen = { path: "/sign-in", boxes: [], texts: ["one moment"] };
  const site = scriptedSite({ start: still }, () => undefined);
  const { looks, challenge } = lookingAt(site, "none", "none");
  const { ended, events } = await replayOnClock(site, library, challenge);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(looks).toHaveLength(1);
  expect(looks[0]).toBeGreaterThanOrEqual(30_000);
  expect(lookEvents(events)).toEqual([{ stage: "challenge_look", look: "deadline", outcome: "none" }]);
});

it("looks early where a known state in a pop-up holds the pop-up's own look", async () => {
  const popup = { opener: "primary", origin: "https://accounts.example.test" } as const;
  const library = libraryOf([
    { fingerprint: { ...arrival(emailScreen), popup: true }, step: stepAt("/sign-in", [email], "#continue", { popup }) },
  ]);
  const still: Screen = { path: "/sign-in", boxes: [], texts: ["one moment"] };
  const site = scriptedSite({ start: still }, () => undefined);
  const { looks, challenge } = lookingAt(site, "none", "none");
  const { ended } = await replayOnClock(site, library, challenge);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(looks).toHaveLength(2);
  expect(looks[0]).toBeLessThan(3_000);
});

it("never looks early while the state just acted in still stands", async () => {
  const library = libraryOf([{ fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") }]);
  const site = scriptedSite({ start: passwordScreen }, () => "start");
  const { looks, challenge } = lookingAt(site, "none", "none");
  const { ended } = await replayOnClock(site, library, challenge);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(looks).toEqual([]);
});

it("ends challenge_unsolved when the early look finds a challenge the host can't clear", async () => {
  const site = scriptedSite({ start: checkpoint, email: emailScreen }, toPassword);
  const looks: number[] = [];
  const challenge = Effect.gen(function* () {
    looks.push(yield* Clock.currentTimeMillis);
    return { outcome: "failed" as const, vendor: "first_party" };
  });
  const { ended, endedAt, events } = await replayOnClock(site, twoStates, challenge);
  expect(ended).toMatchObject({ outcome: "unsent", reason: "challenge_unsolved", challenge: "first_party" });
  expect(endedAt).toBeLessThan(3_000);
  expect(lookEvents(events)).toEqual([{ stage: "challenge_look", look: "early", outcome: "failed" }]);
});

it("looks only at the step wait's end on a host that reads no page state, as before", async () => {
  const site = scriptedSite({ start: checkpoint, email: emailScreen, password: passwordScreen }, toPassword);
  const { looks, challenge } = lookingAt(site, "start", "email");
  const { ended } = await replayOnClock(site, twoStates, challenge, Effect.void, false);
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(looks).toHaveLength(1);
  expect(looks[0]).toBeGreaterThanOrEqual(30_000);
});

// A site may show, after a state the replay acted in, a page that looks just like a state it acted
// in before, or like the state just acted in, where a sign-in learned another step: a code page
// reached by asking for a text looks like the code page the text was asked from.
const codePage: Screen = { path: "/verify", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#text-me", "#verify"] };
const optionsPage: Screen = { path: "/options", boxes: [], buttons: ["#by-text"], texts: ["how should we send your code"] };
const emailState = { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") };
const askText = { fingerprint: arrival(codePage), step: stepAt("/verify", [], "#text-me") };
const textCode = { fingerprint: arrival(codePage), step: stepAt("/verify", [code], "#verify") };
const pickText = { fingerprint: arrival(optionsPage), step: stepAt("/options", [], "#by-text") };

it("goes on in a learned look-alike of a state it acted in before, where a transition leads there", async () => {
  const next: Readonly<Record<string, string>> = { "#continue": "c1", "#text-me": "options", "#by-text": "c2", "#verify": "home" };
  const pages = { start: emailScreen, c1: codePage, options: optionsPage, c2: codePage };
  const learned = scriptedSite(pages, (_at, clicked) => next[clicked]);
  const ended = await replay(learned, libraryOf([emailState, askText, pickText, textCode]));
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(learned.clicks).toEqual(["#continue", "#text-me", "#by-text", "#verify"]);
  expect(learned.fills).toEqual(["email", "code"]);
  // With no learned transition to it, the look-alike is the state acted in before, come back.
  const unlearned = scriptedSite(pages, (_at, clicked) => next[clicked]);
  expect(await replay(unlearned, libraryOf([emailState, askText, pickText], [textCode]))).toMatchObject({
    outcome: "unclear",
    reason: "state_repeated",
  });
  expect(unlearned.fills).toEqual(["email"]);
  // Nor with one learned from another state than the one just acted in.
  const elsewhere = scriptedSite(pages, (_at, clicked) => next[clicked]);
  const otherFrom = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  expect(
    await replay(elsewhere, libraryOf([emailState, askText, pickText], [otherFrom, textCode])),
  ).toMatchObject({ outcome: "unclear", reason: "state_repeated" });
  expect(elsewhere.fills).toEqual(["email"]);
});

it("goes on in a learned look-alike of the state just acted in, once the page held still", async () => {
  const next: Readonly<Record<string, string>> = { "#continue": "p", "#text-me": "p2", "#verify": "home" };
  const pages = { start: emailScreen, p: codePage, p2: codePage };
  const learned = scriptedSite(pages, (_at, clicked) => next[clicked]);
  const library = libraryOf([emailState, askText, textCode]);
  const { ended, events } = await replayOnClock(learned, library, undefined, Effect.void, true, true);
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(learned.clicks).toEqual(["#continue", "#text-me", "#verify"]);
  expect(learned.fills).toEqual(["email", "code"]);
  expect(events).toContainEqual({ stage: "state", state: library.states[2]?.key, reason: "own_controls" });
  // With no learned transition, the page is the state just acted in: a press on a code page, which
  // may have the site send once more, never goes again.
  const unlearned = scriptedSite(pages, (_at, clicked) => next[clicked]);
  expect(await replay(unlearned, libraryOf([emailState, askText], [textCode]))).toMatchObject({
    outcome: "unclear",
    reason: "state_repeated",
  });
  expect(unlearned.clicks).toEqual(["#continue", "#text-me"]);
  expect(unlearned.fills).toEqual(["email"]);
  // Nor with one learned after another state than the one just acted in.
  const elsewhere = scriptedSite(pages, (_at, clicked) => next[clicked]);
  const otherFrom = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  expect(await replay(elsewhere, libraryOf([emailState, askText], [otherFrom, textCode]))).toMatchObject({
    outcome: "unclear",
    reason: "state_repeated",
  });
  expect(elsewhere.clicks).toEqual(["#continue", "#text-me"]);
  expect(elsewhere.fills).toEqual(["email"]);
});

it("goes on in a learned code page that looks like the one whose code went out, for its second code", async () => {
  const first: Screen = { path: "/verify", boxes: [{ selector: "#first-code", kind: "code" }], buttons: ["#verify"] };
  const second: Screen = { ...first, path: "/verify-again", boxes: [{ selector: "#second-code", kind: "code" }] };
  const firstCode = {
    fingerprint: arrival(first),
    step: stepAt("/verify", [{ selector: "#first-code", slot: "code" }], "#verify"),
  };
  const secondCode = (more: object) => ({
    fingerprint: arrival(second),
    step: stepAt("/verify-again", [{ selector: "#second-code", slot: "code" }], "#verify", more),
  });
  const site = () =>
    scriptedSite({ start: emailScreen, first, second }, (at, clicked) =>
      clicked === "#continue" ? "first" : at === "first" ? "second" : "home",
    );
  let given = 0;
  const hosted = { code: () => Effect.sync(() => ({ slot: "code" as const, value: String(100000 + ++given) })) };
  const twice = site();
  const library = libraryOf([emailState, firstCode, secondCode({ refills: ["code"] })]);
  const { ended } = await replayOnClock(twice, library, undefined, Effect.void, true, false, { hosted });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(twice.clicks).toEqual(["#continue", "#verify", "#verify"]);
  expect(twice.fills).toEqual(["email", "code", "code"]);
  // With no code refill recorded there, the second code never goes in.
  const unmarked = site();
  const once = libraryOf([emailState, firstCode, secondCode({})]);
  expect((await replayOnClock(unmarked, once, undefined, Effect.void, true, false, { hosted })).ended).toMatchObject({
    reason: "credential_already_filled",
  });
  expect(unmarked.fills).toEqual(["email", "code"]);
});

it("takes no learned code page after a code while the code state's own controls still show", async () => {
  const firstCode = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  // Learned after it: a page of the same look whose box is the first page's own.
  const sameBox = { fingerprint: arrival(codeScreen), step: stepAt("/verify-again", [code], "#verify") };
  const library = libraryOf([emailState, firstCode, sameBox]);
  let given = 0;
  const hosted = { code: () => Effect.sync(() => ({ slot: "code" as const, value: String(100000 + ++given) })) };
  // A slow site empties the box once the code went and takes it 5 seconds later.
  const slow = scriptedSite({ start: emailScreen, first: codeScreen, checking: codeScreen }, (at, clicked) =>
    clicked === "#continue" ? "first" : at === "first" ? "checking" : undefined,
  );
  const takes = Effect.gen(function* () {
    while (!slow.clicks.includes("#verify")) yield* Effect.sleep(Duration.millis(100));
    yield* Effect.sleep(Duration.seconds(5));
    slow.site.screen = "home";
  });
  const waited = await replayOnClock(slow, library, undefined, takes, true, false, { hosted });
  expect(waited.ended).toMatchObject({ outcome: "signed_in" });
  expect(waited.endedAt).toBeGreaterThanOrEqual(5_000);
  expect(slow.fills).toEqual(["email", "code"]);
  // A second page that shows the first page's own box gets the code again there at the step wait.
  const shared = scriptedSite(
    { start: emailScreen, first: codeScreen, second: { ...codeScreen, path: "/verify-again" } },
    (at, clicked) => (clicked === "#continue" ? "first" : at === "first" ? "second" : "home"),
  );
  const again = await replayOnClock(shared, library, undefined, Effect.void, true, false, { hosted });
  expect(again.ended).toMatchObject({ outcome: "signed_in" });
  expect(shared.fills).toEqual(["email", "code", "code"]);
});

it("never takes a learned look-alike that would type a password or identifier that went out again", async () => {
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue", "#continue2"] };
  const pwPage: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#go", "#go2"] };
  const between: Screen = { path: "/next", boxes: [], buttons: ["#next"], texts: ["one more step"] };
  // The page goes on to a state between, whose press brings the first page back fresh, where a
  // sign-in learned a look-alike after the state between that types the same value.
  const backAfter = async (page: Screen, field: AutofillRecipeStep["fields"][number], submit: string, other: string) => {
    const site = scriptedSite({ start: page, between, back: page }, (_at, clicked) =>
      clicked === submit ? "between" : clicked === "#next" ? "back" : "home",
    );
    const library = libraryOf([
      { fingerprint: arrival(page), step: stepAt(page.path, [field], submit) },
      { fingerprint: arrival(between), step: stepAt("/next", [], "#next") },
      { fingerprint: arrival(page), step: stepAt(page.path, [field], other) },
    ]);
    return { ended: await replay(site, library), site };
  };
  for (const { ended, site } of [
    await backAfter(idPage, email, "#continue", "#continue2"),
    await backAfter(pwPage, password, "#go", "#go2"),
  ]) {
    expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.fills).toHaveLength(1);
    expect(site.clicks).toHaveLength(2);
  }
});

it("stops where a page that typed its value comes back fresh, whatever look-alike a sign-in learned after it", async () => {
  // An identifier's page, where a sign-in learned a single sign-on press after it; a password's,
  // where it learned a press that has a code emailed.
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue", "#sso"] };
  const pwPage: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#go", "#email-code"] };
  const cases = [
    { page: idPage, states: [{ fingerprint: arrival(idPage), step: stepAt("/sign-in", [email], "#continue") }, { fingerprint: arrival(idPage), step: stepAt("/sign-in", [], "#sso") }] },
    {
      page: pwPage,
      states: [
        { fingerprint: arrival(pwPage), step: stepAt("/password", [password], "#go") },
        { fingerprint: arrival(pwPage), step: stepAt("/password", [], "#email-code") },
        { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
      ],
    },
  ];
  for (const { page, states } of cases) {
    const site = scriptedSite({ start: page, back: page }, () => "back");
    expect(await replay(site, libraryOf(states))).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.clicks).toHaveLength(1);
    expect(site.fills).toHaveLength(1);
  }
});

it("never takes a learned look-alike that presses alone before the step wait, while a press may be under way", async () => {
  // A page slow to answer a press, where another login learned another press alone that the
  // library knows sends nothing and leads elsewhere: the first press may still be under way.
  const sendPage: Screen = { path: "/send", boxes: [], buttons: ["#send", "#other"], texts: ["one moment"] };
  const elsewhere: Screen = { path: "/elsewhere", boxes: [], texts: ["another way in"] };
  let sentAt: number | undefined;
  const sending = (looks: number) => {
    sentAt ??= looks;
    return looks - sentAt < 12 ? sendPage : passwordScreen;
  };
  const next: Readonly<Record<string, string>> = { "#continue": "send", "#send": "sending", "#other": "elsewhere", "#go": "home" };
  const site = scriptedSite({ start: emailScreen, send: sendPage, sending, elsewhere }, (_at, clicked) => next[clicked]);
  const send = { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#send") };
  const library = libraryOf(
    [emailState, send, { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") }],
    [emailState, send, { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#other") }],
  );
  expect((await replayOnClock(site, library)).ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#send", "#go"]);
});

it("never takes a learned look-alike that asks for an approval or picks a method", async () => {
  // The identifier's page comes back fresh after a state between, where a sign-in learned an
  // approval, or a method choice, with its look after that state.
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue", "#sso"] };
  const between: Screen = { path: "/next", boxes: [], buttons: ["#next"], texts: ["one more step"] };
  for (const alike of [
    stepAt("/sign-in", [], undefined, { approval: "device" }),
    stepAt("/sign-in", [], "#sso", { methods: [{ method: "sms", selector: "#sso" }] }),
  ]) {
    const site = scriptedSite({ start: idPage, between, back: idPage }, (_at, clicked) =>
      clicked === "#continue" ? "between" : clicked === "#next" ? "back" : "home",
    );
    const library = libraryOf([
      { fingerprint: arrival(idPage), step: stepAt("/sign-in", [email], "#continue") },
      { fingerprint: arrival(between), step: stepAt("/next", [], "#next") },
      { fingerprint: arrival(idPage), step: alike },
    ]);
    const ended = await replay(site, library);
    expect(ended).toMatchObject({ outcome: "unclear", reason: "state_repeated" });
    expect(ended.asked).toEqual([]);
    expect(site.clicks).toEqual(["#continue", "#next"]);
  }
});

it("never takes a learned look-alike that presses alone and may have a code sent again, on a slow page", async () => {
  const sendPage: Screen = { path: "/send", boxes: [], buttons: ["#send", "#resend"], texts: ["we will text you a code"] };
  let sentAt: number | undefined;
  const sending = (looks: number) => {
    sentAt ??= looks;
    return looks - sentAt < 40 ? sendPage : codeScreen;
  };
  const next: Readonly<Record<string, string>> = { "#continue": "send", "#send": "sending", "#resend": "sending", "#verify": "home" };
  const site = scriptedSite({ start: emailScreen, send: sendPage, sending }, (_at, clicked) => next[clicked]);
  const library = libraryOf([
    emailState,
    { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#send") },
    { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#resend") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(site.clicks).toEqual(["#continue", "#send", "#verify"]);
  expect(site.fills).toEqual(["email", "code"]);
});

it("never takes a learned look-alike after an approval, as a press that sends the sign-in link again", async () => {
  const sentPage: Screen = { path: "/sent", boxes: [], buttons: ["#resend"], texts: ["check your email for a sign-in link"] };
  let shownAt: number | undefined;
  // The site signs in a while after the owner opened the link, its page unchanged meanwhile.
  const sent = (looks: number) => {
    shownAt ??= looks;
    if (looks - shownAt > 40) site.site.screen = "home";
    return sentPage;
  };
  const site = scriptedSite({ start: emailScreen, sent }, (_at, clicked) => (clicked === "#continue" ? "sent" : undefined));
  const library = libraryOf([
    emailState,
    { fingerprint: arrival(sentPage), step: stepAt("/sent", [], undefined, { approval: "email_link" }) },
    { fingerprint: arrival(sentPage), step: stepAt("/sent", [], "#resend") },
  ]);
  const ended = await replay(site, library);
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(ended.asked).toEqual(["approved"]);
  expect(site.clicks).toEqual(["#continue"]);
});

it("looks for a challenge before it goes on in a learned look-alike, and stops at one it can't clear", async () => {
  const choice: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#use-password", "#go"] };
  const library = libraryOf([
    emailState,
    { fingerprint: arrival(choice), step: stepAt("/password", [], "#use-password") },
    { fingerprint: arrival(choice), step: stepAt("/password", [password], "#go") },
  ]);
  const next: Readonly<Record<string, string>> = { "#continue": "choice", "#use-password": "again", "#go": "home" };
  const site = scriptedSite({ start: emailScreen, choice, again: choice }, (_at, clicked) => next[clicked]);
  const { ended, events } = await replayOnClock(site, library, Effect.succeed(undefined));
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(site.clicks).toEqual(["#continue", "#use-password", "#go"]);
  expect(site.fills).toEqual(["email", "password"]);
  expect(lookEvents(events)).toEqual([{ stage: "challenge_look", look: "early", outcome: "none" }]);
  const blocked = scriptedSite({ start: emailScreen, choice, again: choice }, (_at, clicked) => next[clicked]);
  const failed = Effect.sync(() =>
    blocked.site.screen === "again" ? { outcome: "failed" as const, vendor: "first_party" } : undefined,
  );
  expect((await replayOnClock(blocked, library, failed)).ended).toMatchObject({ reason: "challenge_unsolved" });
  expect(blocked.fills).toEqual(["email"]);
});

it("takes a learned look-alike only once the page settled as for an early look, and again after a challenge it cleared", async () => {
  const choice: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#use-password", "#go"] };
  const library = libraryOf([
    emailState,
    { fingerprint: arrival(choice), step: stepAt("/password", [], "#use-password") },
    { fingerprint: arrival(choice), step: stepAt("/password", [password], "#go") },
  ]);
  const next: Readonly<Record<string, string>> = { "#continue": "choice", "#use-password": "again", "#go": "home" };
  const site = scriptedSite({ start: emailScreen, choice, again: choice }, (_at, clicked) => next[clicked]);
  const { timedSite, at } = timed(site);
  expect((await replayOnClock(timedSite, library, Effect.succeed(undefined))).ended).toMatchObject({ outcome: "signed_in" });
  expect((at.get("#password") ?? 0) - (at.get("#use-password") ?? 0)).toBeGreaterThanOrEqual(1_500);
  const cleared = scriptedSite({ start: emailScreen, choice, again: choice, past: choice }, (_at, clicked) => next[clicked]);
  const { looks, challenge } = lookingAt(cleared, "again", "past");
  const clearedTimed = timed(cleared);
  const { ended, events } = await replayOnClock(clearedTimed.timedSite, library, challenge);
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(lookEvents(events)).toEqual([{ stage: "challenge_look", look: "early", outcome: "cleared" }]);
  expect((clearedTimed.at.get("#password") ?? 0) - (looks[0] ?? Number.POSITIVE_INFINITY)).toBeGreaterThanOrEqual(1_500);
});

// A repair that went on from a known state the replay stopped at appends what it walked from there
// (`from`): a look-alike of a known state, and the states after it.
type Recorded = { readonly fingerprint: StateFingerprint; readonly step: AutofillRecipeStep };
const repairedFrom = (built: readonly Recorded[], from: Recorded, walked: readonly Recorded[]) => {
  const source = appendSignInStates(signInStatesOf({}, []), { states: built, signedIn: { selector: "#identity" } });
  if ("refused" in source) throw new Error(source.refused);
  const repair = appendSignInStates(source.library, {
    from: stateEntry(from.fingerprint, from.step).key,
    states: walked,
    signedIn: { selector: "#identity" },
  });
  if ("refused" in repair) throw new Error(repair.refused);
  return repair.library;
};

it("goes on in the look-alike a repair walked from a press that left the page as it was", async () => {
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#username", kind: "identifier" }], buttons: ["#next"] };
  const pwPage: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#continue"] };
  const verify: Screen = { path: "/verify", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
  const identifier = { fingerprint: arrival(idPage), step: stepAt("/sign-in", [{ selector: "#username", accepts: ["email" as const] }], "#next") };
  const pressOnly = { fingerprint: arrival(pwPage), step: stepAt("/password", [], "#continue") };
  const typesPassword = { fingerprint: arrival(pwPage), step: stepAt("/password", [password], "#continue") };
  const codeState = { fingerprint: arrival(verify), step: stepAt("/verify", [code], "#verify") };
  // Its press goes on only once the password is typed; the page stays as it was before.
  const site = scriptedSite({ start: idPage, password: pwPage, verify }, (at, clicked) =>
    clicked === "#next"
      ? "password"
      : clicked === "#continue"
        ? site.site.typed.has("#password") ? "verify" : at
        : clicked === "#verify" ? "home" : undefined,
  );
  const library = repairedFrom([identifier, pressOnly], pressOnly, [typesPassword, codeState]);
  const { ended } = await replayOnClock(site, library, undefined, Effect.void, true, true);
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(site.clicks).toEqual(["#next", "#continue", "#continue", "#verify"]);
  expect(site.fills).toEqual(["email", "password", "code"]);
  // Before the repair, the press is made once more and the replay stops.
  const before = scriptedSite({ start: idPage, password: pwPage, verify }, (at, clicked) =>
    clicked === "#next" ? "password" : clicked === "#continue" ? at : undefined,
  );
  expect(await replay(before, libraryOf([identifier, pressOnly]))).toMatchObject({ reason: "state_repeated" });
  expect(before.clicks).toEqual(["#next", "#continue", "#continue"]);
});

it("takes no look-alike whose press may have a code sent after a press that may have had one sent", async () => {
  // A press that may have had the site send a code leaves the page as it was, where a repair
  // learned to type the password and go on to the code: the site could send a second code. The
  // library knows the press sends one, or it picks a method.
  const pwPage: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#send-code", "#go"] };
  const verify: Screen = { path: "/verify", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
  const typesPassword = { fingerprint: arrival(pwPage), step: stepAt("/password", [password], "#go") };
  const codeState = { fingerprint: arrival(verify), step: stepAt("/verify", [code], "#verify") };
  const sendCode = { fingerprint: arrival(pwPage), step: stepAt("/password", [], "#send-code") };
  const picksText = {
    fingerprint: arrival(pwPage),
    step: stepAt("/password", [], "#send-code", { methods: [{ method: "sms" as const, selector: "#send-code" }] }),
  };
  for (const [press, built, choices] of [
    [sendCode, [emailState, sendCode, codeState], undefined],
    [picksText, [emailState, picksText], { method: "sms" as const }],
  ] as const) {
    const site = scriptedSite({ start: emailScreen, password: pwPage, verify }, (at, clicked) =>
      clicked === "#continue"
        ? "password"
        : clicked === "#send-code"
          ? at
          : clicked === "#go" ? "verify" : clicked === "#verify" ? "home" : undefined,
    );
    const library = repairedFrom(built, press, [typesPassword, codeState]);
    const { ended } = await replayOnClock(site, library, undefined, Effect.void, true, true, { choices });
    expect(ended).toMatchObject({ reason: "state_repeated" });
    expect(site.clicks).toEqual(["#continue", "#send-code"]);
    expect(site.fills).toEqual(["email"]);
  }
});

it("goes on in the look-alike of an earlier state a repair walked from the state just acted in", async () => {
  const pwPage: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#skip", "#go"] };
  const notice: Screen = { path: "/notice", boxes: [], buttons: ["#ok"], texts: ["one more thing"] };
  const skip = { fingerprint: arrival(pwPage), step: stepAt("/password", [], "#skip") };
  const ok = { fingerprint: arrival(notice), step: stepAt("/notice", [], "#ok") };
  const typesPassword = { fingerprint: arrival(pwPage), step: stepAt("/password", [password], "#go") };
  const next: Readonly<Record<string, string>> = { "#continue": "password", "#skip": "notice", "#ok": "back", "#go": "home" };
  const pages = { start: emailScreen, password: pwPage, notice, back: pwPage };
  const site = scriptedSite(pages, (_at, clicked) => next[clicked]);
  const ended = await replay(site, repairedFrom([emailState, skip, ok], ok, [typesPassword]));
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(site.clicks).toEqual(["#continue", "#skip", "#ok", "#go"]);
  expect(site.fills).toEqual(["email", "password"]);
  // Before the repair, the page is the earlier state come back.
  const before = scriptedSite(pages, (_at, clicked) => next[clicked]);
  expect(await replay(before, libraryOf([emailState, skip, ok]))).toMatchObject({ reason: "state_repeated" });
  expect(before.fills).toEqual(["email"]);
});

it("presses a learned look-alike's other control at the step wait, or once the page settled where the login's route names it next", async () => {
  const pick: Screen = { path: "/pick", boxes: [], buttons: ["#a", "#b"], texts: ["how do you want to sign in"] };
  const pickA = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#a") };
  const pickB = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#b") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const next: Readonly<Record<string, string>> = { "#continue": "pick", "#a": "pick", "#b": "password", "#go": "home" };
  const route = { states: [emailState, pickA, pickB, typesPassword].map(keyOf) };
  for (const [choices, after, look] of [
    [undefined, 30_000, "deadline"],
    // As a recipe presses its next screen's button, once the page held still 1.5 s.
    [route, 1_500, "early"],
  ] as const) {
    const { timedSite, at } = timed(scriptedSite({ start: emailScreen, pick, password: passwordScreen }, (_at, clicked) => next[clicked]));
    const { looks, challenge } = lookingAt(timedSite, "none", "none");
    const library = libraryOf([emailState, pickA, pickB, typesPassword]);
    const { ended, events } = await replayOnClock(timedSite, library, challenge, Effect.void, true, false, { choices });
    expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
    expect(timedSite.clicks).toEqual(["#continue", "#a", "#b", "#go"]);
    expect((at.get("#b") ?? 0) - (at.get("#a") ?? 0)).toBeGreaterThanOrEqual(after);
    expect((at.get("#b") ?? 0) - (at.get("#a") ?? 0)).toBeLessThan(after + 1_500);
    // The look before the press-only look-alike runs then, and is heard so.
    expect(looks).toHaveLength(1);
    expect(lookEvents(events)).toEqual([{ stage: "challenge_look", look, outcome: "none" }]);
  }
});

it("takes no learned look-alike after an approval, as on a page like an earlier state's", async () => {
  // The identifier's page comes back fresh once the owner confirmed, where a sign-in learned a
  // single sign-on press after the approval.
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue", "#sso"] };
  const sentPage: Screen = { path: "/sent", boxes: [], texts: ["check your email for a sign-in link"] };
  let shownAt: number | undefined;
  const sent = (looks: number) => {
    shownAt ??= looks;
    if (looks - shownAt > 3) site.site.screen = "back";
    return sentPage;
  };
  const site = scriptedSite({ start: idPage, sent, back: idPage }, (_at, clicked) =>
    clicked === "#continue" ? "sent" : clicked === "#sso" ? "home" : undefined,
  );
  const library = libraryOf([
    { fingerprint: arrival(idPage), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(sentPage), step: stepAt("/sent", [], undefined, { approval: "email_link" }) },
    { fingerprint: arrival(idPage), step: stepAt("/sign-in", [], "#sso") },
  ]);
  const ended = await replay(site, library);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "state_repeated" });
  expect(ended.asked).toEqual(["approved"]);
  expect(site.clicks).toEqual(["#continue"]);
});

// Logins that took different routes through states with one look: each keeps its own.
const keyOf = (state: Recorded) => stateEntry(state.fingerprint, state.step).key;
const pick: Screen = { path: "/pick", boxes: [], buttons: ["#text", "#email"], texts: ["where should we send your code"] };
const byText = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#text") };
const byEmail = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#email") };
const picked = () =>
  scriptedSite({ start: emailScreen, pick }, (_at, clicked) => (clicked === "#continue" ? "pick" : "home"));

it("goes on along the login's own route where known states share a look, never another login's", async () => {
  // Another login's route was learned last and its press shows too.
  const library = libraryOf([emailState, byEmail], [emailState, byText]);
  const own = { states: [keyOf(emailState), keyOf(byEmail)] };
  const site = picked();
  expect(await replay(site, library, { choices: own })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#email"]);
  // Its own state no longer shows: it stops there as on a page it does not know, for a repair of
  // its own to go on from, pressing no other login's.
  const gone = scriptedSite({ start: emailScreen, pick: { ...pick, buttons: ["#text"] } }, (_at, clicked) =>
    clicked === "#continue" ? "pick" : "home",
  );
  const ended = await replay(gone, library, { choices: own });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(ended.unknownState).toMatchObject({ after: keyOf(emailState) });
  expect(gone.clicks).toEqual(["#continue"]);
});

it("acts in a login's own state with the dismiss of a look-alike that only adds one, along its own route", async () => {
  const plain = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const dismissing = { ...plain, step: stepAt("/password", [password], "#go", { dismiss: "#reject" }) };
  const coded = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  // Another login, with no code, learned the look-alike once a notice came to cover the submit.
  const library = libraryOf([emailState, plain, coded], [emailState, dismissing]);
  const route = [keyOf(emailState), keyOf(plain), keyOf(coded)];
  for (const banner of [true, false]) {
    const covering = { ...passwordScreen, buttons: ["#go", "#reject"] };
    const site = scriptedSite({ start: emailScreen, password: covering, code: codeScreen }, (_at, clicked) =>
      clicked === "#continue" ? "password" : clicked === "#go" ? "code" : "home",
    );
    // The notice catches the submit's click until its own control dismisses it.
    let covered = banner;
    const fill: typeof site.hooks.fill = (call) => {
      if (call.step.dismiss !== undefined) covered = false;
      return covered && call.step.submit === "#go"
        ? Effect.succeed({ outcome: "filled", fields: [], submit: "blocked", url: `${origin}/password` } as AutofillStepReport)
        : site.hooks.fill(call);
    };
    const ended = await replay({ ...site, hooks: { ...site.hooks, fill } }, library, { choices: { states: route } });
    expect(ended).toMatchObject({ outcome: "signed_in", visited: route });
    expect(site.fills).toEqual(["email", "password", "code"]);
  }
});

it("waits for a look-alike of an earlier state learned after the last one, where the login's route was kept before it", async () => {
  // After the code, an offer draws a moment late over a page with the start page's look, where a
  // repair learned to press its "no thanks"; the login's own route was kept before that repair.
  const landing: Screen = { path: "/", boxes: [], buttons: ["#sign-in"], texts: ["welcome"] };
  const start = { fingerprint: arrival(landing), step: stepAt("/", [], "#sign-in") };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const noThanks = { fingerprint: arrival(landing), step: stepAt("/", [], "#no-thanks") };
  const library = repairedFrom([start, emailState, codeState], codeState, [noThanks]);
  const route = { states: [keyOf(start), keyOf(emailState), keyOf(codeState)] };
  const next: Readonly<Record<string, string>> = { "#sign-in": "email", "#continue": "code", "#verify": "offer", "#no-thanks": "home" };
  const offered = (drawnAfter: number) => {
    let shownAt: number | undefined;
    const offer = (looks: number): Screen => {
      shownAt ??= looks;
      return { ...landing, buttons: looks - shownAt > drawnAfter ? ["#sign-in", "#no-thanks"] : ["#sign-in"] };
    };
    return scriptedSite({ start: landing, email: emailScreen, code: codeScreen, offer }, (_at, clicked) => next[clicked]);
  };
  const late = offered(3);
  expect(await replay(late, library, { choices: route })).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(late.clicks).toEqual(["#sign-in", "#continue", "#verify", "#no-thanks"]);
  // One whose "no thanks" never draws is the start page come back, at the step wait.
  const never = offered(Number.POSITIVE_INFINITY);
  expect(await replay(never, library, { choices: route })).toMatchObject({ outcome: "unclear", reason: "state_repeated" });
  expect(never.clicks).toEqual(["#sign-in", "#continue", "#verify"]);
});

it("takes, for a login with no route there, the state of its own method, else the most recently learned", async () => {
  const methods = [
    { method: "sms" as const, selector: "#text" },
    { method: "email" as const, selector: "#email" },
  ];
  const textMethod = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#text", { methods }) };
  const emailMethod = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#email", { methods }) };
  const library = libraryOf([emailState, emailMethod], [emailState, textMethod]);
  const site = picked();
  const ended = await replay(site, library, { choices: { method: "email" } });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(ended.visited).toContain(keyOf(emailMethod));
  expect(ended.visited).not.toContain(keyOf(textMethod));
  // A login with no route or method takes the state learned last.
  const fresh = picked();
  expect(await replay(fresh, libraryOf([emailState, byEmail], [emailState, byText]))).toMatchObject({ outcome: "signed_in" });
  expect(fresh.clicks).toEqual(["#continue", "#text"]);
  // So does one whose route holds only states this library lacks, as one learned in another library.
  const elsewhere = picked();
  const foreign = { states: [keyOf({ fingerprint: arrival(pick), step: stepAt("/pick", [], "#call") })] };
  expect(await replay(elsewhere, libraryOf([emailState, byEmail], [emailState, byText]), { choices: foreign })).toMatchObject({
    outcome: "signed_in",
  });
  expect(elsewhere.clicks).toEqual(["#continue", "#text"]);
});

it("goes on along its own route from the state last acted in where the route holds a look twice", async () => {
  const step: Screen = { path: "/step", boxes: [], buttons: ["#a", "#b"], texts: ["one more step"] };
  const middle: Screen = { path: "/middle", boxes: [], buttons: ["#m"], texts: ["almost there"] };
  const first = { fingerprint: arrival(step), step: stepAt("/step", [], "#a") };
  const between = { fingerprint: arrival(middle), step: stepAt("/middle", [], "#m") };
  const last = { fingerprint: arrival(step), step: stepAt("/step", [], "#b") };
  const site = scriptedSite({ start: step, middle, again: step }, (_at, clicked) =>
    clicked === "#a" ? "middle" : clicked === "#m" ? "again" : "home",
  );
  const route = { states: [first, between, last].map(keyOf) };
  expect(await replay(site, libraryOf([first, between, last]), { choices: route })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#a", "#m", "#b"]);
  // The site goes through a page of another login's in between: the route still goes on from the
  // last state of its own.
  const detour: Screen = { path: "/detour", boxes: [], buttons: ["#d"], texts: ["one moment please"] };
  const elsewhere = { fingerprint: arrival(detour), step: stepAt("/detour", [], "#d") };
  const around = scriptedSite({ start: step, detour, again: step }, (_at, clicked) =>
    clicked === "#a" ? "detour" : clicked === "#d" ? "again" : "home",
  );
  const library = libraryOf([first, between, last], [first, elsewhere, last]);
  expect(await replay(around, library, { choices: route })).toMatchObject({ outcome: "signed_in" });
  expect(around.clicks).toEqual(["#a", "#d", "#b"]);
});

it("keeps to its own state when it is looked for again, and waits for its controls on a page with boxes", async () => {
  const signIn: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue", "#next"] };
  const own = { fingerprint: arrival(signIn), step: stepAt("/sign-in", [email], "#continue") };
  const other = { fingerprint: arrival(signIn), step: stepAt("/sign-in", [email], "#next") };
  // Another login's state with the same look was learned later.
  const library = libraryOf([own], [other]);
  const route = { states: [keyOf(own)] };
  const onward = (_at: string, clicked: string) => (clicked === "#continue" ? "home" : "elsewhere");
  // Its first fill fails with nothing sent, so the state is looked for once more.
  const site = scriptedSite({ start: signIn }, onward);
  let failed = false;
  const fill: AutofillHooks<TestFailure>["fill"] = (request) => {
    if (failed) return site.hooks.fill(request);
    failed = true;
    return Effect.succeed({ outcome: "refused", reason: "not_found", target: 0 } as const);
  };
  const redrawn = { ...site, hooks: { ...site.hooks, fill } };
  expect(await replay(redrawn, library, { choices: route })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue"]);
  // Its own control shows late, the other login's at once: it waits for its own.
  const late = scriptedSite(
    { start: (looks) => ({ ...signIn, buttons: looks < 60 ? ["#next"] : ["#next", "#continue"] }) },
    onward,
  );
  expect(await replay(late, library, { choices: route })).toMatchObject({ outcome: "signed_in" });
  expect(late.clicks).toEqual(["#continue"]);
});

it("reads no other press on the page, a way in, or a code page after the code as a second send", async () => {
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#username", kind: "identifier" }], buttons: ["#next"] };
  const pwPage: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#continue", "#email-code", "#use-password"] };
  const verify: Screen = { path: "/verify", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
  const identifier = { fingerprint: arrival(idPage), step: stepAt("/sign-in", [{ selector: "#username", accepts: ["email" as const] }], "#next") };
  const pressOnly = { fingerprint: arrival(pwPage), step: stepAt("/password", [], "#continue") };
  const typesPassword = { fingerprint: arrival(pwPage), step: stepAt("/password", [password], "#continue") };
  const codeState = { fingerprint: arrival(verify), step: stepAt("/verify", [code], "#verify") };
  const site = () => {
    const shown = scriptedSite({ start: idPage, password: pwPage, verify }, (at, clicked) =>
      clicked === "#next"
        ? "password"
        : clicked === "#continue"
          ? shown.site.typed.has("#password") ? "verify" : at
          : clicked === "#verify" ? "home" : at,
    );
    return shown;
  };
  // Another login's repair learned another press on the page, before a code: it is no press of
  // this one's, so this login's own route goes on.
  const emailCode = { fingerprint: arrival(pwPage), step: stepAt("/password", [], "#email-code") };
  const other = repairedFrom([identifier, pressOnly], pressOnly, [emailCode, codeState]);
  const both = appendSignInStates(other, { from: keyOf(pressOnly), states: [typesPassword, codeState], signedIn: { selector: "#identity" } });
  if ("refused" in both) throw new Error(both.refused);
  const own = { states: [identifier, pressOnly, typesPassword, codeState].map(keyOf) };
  const beside = site();
  const { ended } = await replayOnClock(beside, both.library, undefined, Effect.void, true, true, { choices: own });
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(beside.clicks).toEqual(["#next", "#continue", "#continue", "#verify"]);
  // A press that picked a way in sends nothing.
  const wayIn = {
    fingerprint: arrival(pwPage),
    step: stepAt("/password", [], "#use-password", { methods: [{ method: "password" as const, selector: "#use-password" }] }),
  };
  const passwordWay = site();
  const fromWay = repairedFrom([identifier, wayIn], wayIn, [typesPassword, codeState]);
  expect((await replayOnClock(passwordWay, fromWay, undefined, Effect.void, true, true)).ended).toMatchObject({ outcome: "signed_in" });
  expect(passwordWay.clicks).toEqual(["#next", "#use-password", "#continue", "#verify"]);
  // A look-alike that types the code the press sent goes on, though another sign-in learned a
  // second code page after it.
  const second: Screen = { path: "/verify-again", boxes: [{ selector: "#code", kind: "code" }], texts: ["enter the second code"] };
  const secondCode = { fingerprint: arrival(second), step: stepAt("/verify-again", [code], "#verify") };
  const next: Readonly<Record<string, string>> = { "#continue": "p", "#text-me": "p2", "#verify": "home" };
  const texted = scriptedSite({ start: emailScreen, p: codePage, p2: codePage }, (_at, clicked) => next[clicked]);
  const library = repairedFrom([emailState, askText, textCode], textCode, [secondCode]);
  expect((await replayOnClock(texted, library, undefined, Effect.void, true, true)).ended).toMatchObject({ outcome: "signed_in" });
  expect(texted.clicks).toEqual(["#continue", "#text-me", "#verify"]);
});

it("goes on from a stop only in a state the login's own route takes, else from the entry URL", async () => {
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue", "#next"] };
  const own = { fingerprint: arrival(idPage), step: stepAt("/sign-in", [email], "#continue") };
  const other = { fingerprint: arrival(idPage), step: stepAt("/sign-in", [email], "#next") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  // Another login learned its own step there later, so a check given no choices takes it.
  const library = libraryOf([own, typesPassword], [other, typesPassword]);
  const choices = { states: [keyOf(own), keyOf(typesPassword)] };
  const site = () =>
    scriptedSite({ start: idPage, password: passwordScreen }, (_at, clicked) =>
      clicked === "#continue" || clicked === "#next" ? "password" : clicked === "#go" ? "home" : undefined,
    );
  const unchosen = site();
  const from = (await replay(unchosen, library, { valueFree: true })).stop?.();
  expect(from?.state).toBe(keyOf(other));
  if (from === undefined) throw new Error("no stop");
  const ended = await replay(unchosen, library, { from, choices });
  expect(ended).toMatchObject({ outcome: "signed_in", fromStop: { continued: false, reason: "state_not_own" } });
  expect(unchosen.clicks).toEqual(["#continue", "#go"]);
  expect(ended.visited).toEqual(choices.states);
  // A check given the login's choices stops in its own state, and the replay goes on there.
  const chosen = site();
  const ownStop = (await replay(chosen, library, { valueFree: true, choices })).stop?.();
  expect(ownStop?.state).toBe(keyOf(own));
  if (ownStop === undefined) throw new Error("no stop");
  expect(await replay(chosen, library, { from: ownStop, choices })).toMatchObject({ fromStop: { continued: true } });
  expect(chosen.clicks).toEqual(["#continue", "#go"]);
  // A login with no route there goes on in whichever it stopped in, as before.
  const routeless = site();
  const anyStop = (await replay(routeless, library, { valueFree: true })).stop?.();
  if (anyStop === undefined) throw new Error("no stop");
  expect(await replay(routeless, library, { from: anyStop })).toMatchObject({ fromStop: { continued: true } });
  expect(routeless.clicks).toEqual(["#next", "#go"]);
  // So does a login whose route holds no state with that look, only others.
  const elsewhere = site();
  const otherStop = (await replay(elsewhere, library, { valueFree: true })).stop?.();
  if (otherStop === undefined) throw new Error("no stop");
  expect(await replay(elsewhere, library, { from: otherStop, choices: { states: [keyOf(typesPassword)] } })).toMatchObject({
    fromStop: { continued: true },
  });
  expect(elsewhere.clicks).toEqual(["#next", "#go"]);
});

it("orders states sharing a look by a host's method where the login names none, and picks nothing by it", async () => {
  const methods = [
    { method: "sms" as const, selector: "#text" },
    { method: "email" as const, selector: "#email" },
  ];
  const textMethod = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#text", { methods }) };
  const emailMethod = { fingerprint: arrival(pick), step: stepAt("/pick", [], "#email", { methods }) };
  const library = libraryOf([emailState, emailMethod], [emailState, textMethod]);
  const ended = await replay(picked(), library, { rankMethod: "email", hostMethod: "email" });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(ended.visited).toContain(keyOf(emailMethod));
  // What is pressed and kept is the host's own pick at the method choice, never the hint.
  expect(ended.choices?.method).toBe("email");
  const site = picked();
  const hostsOwn = await replay(site, library, { rankMethod: "email", hostMethod: "sms" });
  expect(site.clicks).toEqual(["#continue", "#text"]);
  expect(hostsOwn.choices?.method).toBe("sms");
  // Without it, the state learned last.
  const unranked = await replay(picked(), library, { hostMethod: "email" });
  expect(unranked.visited).toContain(keyOf(textMethod));
  // The login's own method comes first.
  const own = await replay(picked(), library, { rankMethod: "email", choices: { method: "sms" } });
  expect(own.visited).toContain(keyOf(textMethod));
  // At a method choice, the recorded way in is pressed, not the host's method.
  const choose: Screen = { path: "/choose", boxes: [], buttons: ["#use-password", "#email-code"], texts: ["how do you want to sign in"] };
  const wayIn = {
    fingerprint: arrival(choose),
    step: stepAt("/choose", [], "#use-password", {
      methods: [
        { method: "password" as const, selector: "#use-password" },
        { method: "email" as const, selector: "#email-code" },
      ],
    }),
  };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const way = scriptedSite({ start: emailScreen, choose, password: passwordScreen }, (_at, clicked) =>
    clicked === "#continue" ? "choose" : clicked === "#use-password" ? "password" : clicked === "#go" ? "home" : undefined,
  );
  const wentIn = await replay(way, libraryOf([emailState, wayIn, typesPassword]), { rankMethod: "email" });
  expect(wentIn).toMatchObject({ outcome: "signed_in" });
  expect(wentIn.choices).not.toHaveProperty("method");
  expect(way.clicks).toEqual(["#continue", "#use-password", "#go"]);
});

it("takes the state of one look on the way the host says the login signs in, and never types a password for a code login", async () => {
  const start: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#continue", "#send-code"] };
  const byPassword = { fingerprint: arrival(start), step: stepAt("/sign-in", [email], "#continue") };
  const byCode = { fingerprint: arrival(start), step: stepAt("/sign-in", [email], "#send-code") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const typesCode = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const site = () =>
    scriptedSite({ start, password: passwordScreen, code: codeScreen }, (_at, clicked) =>
      clicked === "#continue" ? "password" : clicked === "#send-code" ? "code" : "home",
    );
  // Each login's way was learned first, so the newest is the other's.
  const passwordLogin = site();
  const signedIn = { outcome: "signed_in" };
  expect(await replay(passwordLogin, libraryOf([byPassword, typesPassword], [byCode, typesCode]), { loginWay: { way: "password" } })).toMatchObject(signedIn);
  expect(passwordLogin.fills).toEqual(["email", "password"]);
  const codeLogin = site();
  expect(await replay(codeLogin, libraryOf([byCode, typesCode], [byPassword, typesPassword]), { loginWay: { way: "code" } })).toMatchObject(signedIn);
  expect(codeLogin.fills).toEqual(["email", "code"]);
  // A page only a state that types a password knows is one a code login does not know.
  const combinedOnly = scriptedSite({ start: combined }, () => "home");
  const unknown = await replay(combinedOnly, libraryOf([{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }]), {
    loginWay: { way: "code" },
  });
  expect(unknown).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(combinedOnly.fills).toEqual([]);
  // Nor is a page only such a state's look holds one that may yet become a state it knows: it is a
  // page with boxes no known state has.
  const partOf = scriptedSite({ start: emailScreen }, () => "home");
  const unshown = await replay(partOf, libraryOf([{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }]), {
    loginWay: { way: "code" },
  });
  expect(unshown).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(partOf.fills).toEqual([]);
});

it("takes the state of one look whose identifier takes the kind the host says the login signs in with", async () => {
  const start: Screen = { path: "/sign-in", boxes: [{ selector: "#id", kind: "identifier" }], buttons: ["#continue"] };
  const byPhone = { fingerprint: arrival(start), step: stepAt("/sign-in", [{ selector: "#id", accepts: ["phone" as const] }], "#continue") };
  const byEmail = { fingerprint: arrival(start), step: stepAt("/sign-in", [{ selector: "#id", accepts: ["email" as const] }], "#continue") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const site = scriptedSite({ start, password: passwordScreen }, (_at, clicked) => (clicked === "#continue" ? "password" : "home"));
  // The phone one was learned last; this login holds no phone.
  const ended = await replay(site, libraryOf([byEmail, typesPassword], [byPhone, typesPassword]), {
    loginWay: { way: "password", kind: "email" },
  });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(ended.visited[0]).toBe(keyOf(byEmail));
  expect(site.fills).toEqual(["email", "password"]);
  // Where none takes the login's own kind, one that takes another kind it holds goes first.
  const byAccount = { fingerprint: arrival(start), step: stepAt("/sign-in", [{ selector: "#id", accepts: ["account_number" as const] }], "#continue") };
  const held = scriptedSite({ start, password: passwordScreen }, (_at, clicked) => (clicked === "#continue" ? "password" : "home"));
  const heldEnded = await replay(held, libraryOf([byEmail, typesPassword], [byAccount, typesPassword]), {
    loginWay: { way: "password", kind: "phone", heldKinds: ["phone", "email"] },
  });
  expect(heldEnded).toMatchObject({ outcome: "signed_in" });
  expect(heldEnded.visited[0]).toBe(keyOf(byEmail));
});

it("takes, for a code login, the state of one look on its way over one no state leads to that goes on to a password", async () => {
  const choose: Screen = { path: "/choose", boxes: [], buttons: ["#use-password", "#email-code"], texts: ["how do you want to sign in"] };
  const methods = [
    { method: "password" as const, selector: "#use-password" },
    { method: "email" as const, selector: "#email-code" },
  ];
  const byEmailCode = { fingerprint: arrival(choose), step: stepAt("/choose", [], "#email-code", { methods }) };
  const byPassword = { fingerprint: arrival(choose), step: stepAt("/choose", [], "#use-password", { methods }) };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  // Only the password way starts at the choice; the code way was learned from an email page before it.
  const library = libraryOf([byEmailCode, codeState], [byPassword, typesPassword], [emailState, byEmailCode, codeState]);
  const next: Readonly<Record<string, string>> = { "#use-password": "password", "#email-code": "code", "#go": "home", "#verify": "home" };
  for (const rankMethod of ["email" as const, undefined]) {
    const site = scriptedSite({ start: choose, password: passwordScreen, code: codeScreen }, (_at, clicked) => next[clicked]);
    const ended = await replay(site, library, { loginWay: { way: "code", kind: "email" }, ...(rankMethod === undefined ? {} : { rankMethod }) });
    expect(ended).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual(["#email-code", "#verify"]);
  }
});

it("orders no state of one look by a password login's way once it typed its password", async () => {
  const verify: Screen = { path: "/verify", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify", "#next"] };
  const again: Screen = { path: "/again", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#confirm"] };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const toAgain = { fingerprint: arrival(verify), step: stepAt("/verify", [code], "#next") };
  const toHome = { fingerprint: arrival(verify), step: stepAt("/verify", [code], "#verify") };
  const reenter = { fingerprint: arrival(again), step: stepAt("/again", [password], "#confirm") };
  // The code state that signs in was learned last; the other goes on to a password.
  const library = libraryOf([emailState, typesPassword, toAgain, reenter], [emailState, typesPassword, toHome]);
  const next: Readonly<Record<string, string>> = { "#continue": "password", "#go": "verify", "#verify": "home", "#next": "again", "#confirm": "home" };
  const site = scriptedSite({ start: emailScreen, password: passwordScreen, verify, again }, (_at, clicked) => next[clicked]);
  const ended = await replay(site, library, { loginWay: { way: "password", kind: "email" } });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#go", "#verify"]);
});

// A username typed as a guess into an email-or-phone box is no identifier of the login, so the
// host binds none, though the screen's boxes are typed one at a time.
it("binds no username guessed into an email-or-phone box typed beside the password", async () => {
  const start: Screen = {
    path: "/sign-in",
    boxes: [{ selector: "#identifier", kind: "identifier" }, { selector: "#password", kind: "password" }],
    buttons: ["#sign-in"],
  };
  const identifier = { selector: "#identifier", accepts: ["email" as const, "phone" as const] };
  const site = scriptedSite({ start }, () => "home");
  const bound: unknown[] = [];
  const confirm: typeof site.hooks.confirm = (indicator, identifiers, ...rest) => {
    bound.push(identifiers);
    return site.hooks.confirm(indicator, identifiers, ...rest);
  };
  const library = libraryOf([
    { fingerprint: arrival(start), step: stepAt("/sign-in", [identifier, password], "#sign-in") },
  ]);
  const ended = await replay({ ...site, hooks: { ...site.hooks, confirm } }, library, {
    username: "4155550142",
  });
  expect(ended).toMatchObject({ outcome: "signed_in", asked: [] });
  expect(site.fills).toEqual(["email", "password"]);
  expect(bound).toEqual([{}]);
});

it("takes, for a code login whose own route went through a password state of one look, the code state of that look", async () => {
  const start: Screen = {
    path: "/sign-in",
    boxes: [{ selector: "#email", kind: "identifier" }, { selector: "#password", kind: "password" }],
    buttons: ["#continue", "#send-code"],
  };
  const byPassword = { fingerprint: arrival(start), step: stepAt("/sign-in", [email, password], "#continue") };
  const byCode = { fingerprint: arrival(start), step: stepAt("/sign-in", [email], "#send-code") };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const site = scriptedSite({ start, code: codeScreen }, (_at, clicked) => (clicked === "#send-code" ? "code" : "home"));
  // The login signed in with a password before, and is a code login now.
  const ended = await replay(site, libraryOf([byPassword], [byCode, codeState]), {
    loginWay: { way: "code" },
    choices: { states: [keyOf(byPassword)] },
  });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#send-code", "#verify"]);
});

it("takes, for a code login, a state recorded on its sign-in host where the site's own page frames that form and a password state recorded there has its look", async () => {
  const start: Screen = {
    path: "/sign-in",
    boxes: [{ selector: "#email", kind: "identifier" }, { selector: "#password", kind: "password" }],
    buttons: ["#continue", "#send-code"],
  };
  // The password state was recorded on the site's own page; the code way on the sign-in host.
  const byPassword = { fingerprint: arrival(inHostFrame(start)), step: stepAt("/sign-in", [email, password], "#continue") };
  const library = libraryOf([byPassword], [onHost(start, [email], "#send-code"), onHost(codeScreen, [code], "#verify")]);
  const site = () =>
    scriptedSite({ start: inHostFrame(start), code: inHostFrame(codeScreen) }, (_at, clicked) =>
      clicked === "#send-code" ? "code" : "home",
    );
  const codeLogin = site();
  expect(await replay(codeLogin, library, { loginWay: { way: "code" } })).toMatchObject({ outcome: "signed_in" });
  expect(codeLogin.clicks).toEqual(["#send-code", "#verify"]);
  const passwordLogin = site();
  expect(await replay(passwordLogin, library, { loginWay: { way: "password" } })).toMatchObject({ outcome: "signed_in" });
  expect(passwordLogin.fills).toEqual(["email", "password"]);
});

it("takes, for a code login, the fuller state recorded on its sign-in host that a framed form draws, where a password state recorded on the site's own page has its look", async () => {
  const both: Screen = {
    path: "/sign-in",
    boxes: [{ selector: "#email", kind: "identifier" }, { selector: "#password", kind: "password" }],
    buttons: ["#continue", "#send-code"],
  };
  const first: Screen = { ...both, boxes: both.boxes.slice(0, 1) };
  const byPassword = { fingerprint: arrival(inHostFrame(both)), step: stepAt("/sign-in", [email, password], "#continue") };
  const library = libraryOf(
    [byPassword],
    [onHost(first, [email], "#continue")],
    [onHost(both, [email], "#send-code"), onHost(codeScreen, [code], "#verify")],
  );
  // The password box draws late: the page first reads as the email-only state.
  const next: Readonly<Record<string, string>> = { "#continue": "password", "#send-code": "code", "#verify": "home" };
  const site = scriptedSite(
    { start: (looks) => inHostFrame(looks < 4 ? first : both), password: inHostFrame(passwordScreen), code: inHostFrame(codeScreen) },
    (_at, clicked) => next[clicked],
  );
  expect(await replay(site, library, { loginWay: { way: "code" } })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#send-code", "#verify"]);
});

it("goes on, for a code login, in a look-alike recorded on its sign-in host where the site's own page frames that form and a repair walked a password state of its look there", async () => {
  const both: Screen = {
    path: "/sign-in",
    boxes: [{ selector: "#email", kind: "identifier" }, { selector: "#password", kind: "password" }],
    buttons: ["#remember", "#continue", "#send-code"],
  };
  // On the sign-in host, a press that leaves the page as it was, then the code way; a repair walked
  // on from that press to a password state on the site's own page.
  const pressOnly = onHost(both, [], "#remember");
  const byPassword = { fingerprint: arrival(inHostFrame(both)), step: stepAt("/sign-in", [email, password], "#continue") };
  const library = repairedFrom([pressOnly, onHost(both, [email], "#send-code"), onHost(codeScreen, [code], "#verify")], pressOnly, [byPassword]);
  const next: Readonly<Record<string, string>> = { "#send-code": "code", "#verify": "home" };
  const site = scriptedSite({ start: inHostFrame(both), code: inHostFrame(codeScreen) }, (_at, clicked) => next[clicked]);
  const { ended } = await replayOnClock(site, library, undefined, Effect.void, true, true, { loginWay: { way: "code" } });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#remember", "#send-code", "#verify"]);
});

it("takes the host's method at a method choice, as a saved authenticator seed's, over the login's remembered pick", async () => {
  const choose: Screen = { path: "/choose", boxes: [], buttons: ["#text", "#app"], texts: ["how should we confirm it's you"] };
  const methods = [
    { method: "sms" as const, selector: "#text" },
    { method: "totp" as const, selector: "#app" },
  ];
  const library = libraryOf([emailState, { fingerprint: arrival(choose), step: stepAt("/choose", [], "#text", { methods }) }]);
  const site = scriptedSite({ start: emailScreen, choose }, (_at, clicked) => (clicked === "#continue" ? "choose" : "home"));
  const ended = await replay(site, library, { hostMethod: "totp", choices: { method: "sms" } });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#app"]);
  expect(ended.choices?.method).toBe("totp");
});

it("takes by a host's method only a state whose recorded press is that method, and keeps no method it led to", async () => {
  const choose: Screen = { path: "/choose", boxes: [], buttons: ["#use-password", "#email-code"], texts: ["how do you want to sign in"] };
  const methods = [
    { method: "password" as const, selector: "#use-password" },
    { method: "email" as const, selector: "#email-code" },
  ];
  const byEmailCode = { fingerprint: arrival(choose), step: stepAt("/choose", [], "#email-code", { methods }) };
  const byPassword = { fingerprint: arrival(choose), step: stepAt("/choose", [], "#use-password", { methods }) };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  // The password press was learned last.
  const library = libraryOf([emailState, byEmailCode, codeState], [emailState, byPassword, typesPassword]);
  const next: Readonly<Record<string, string>> = {
    "#continue": "choose",
    "#use-password": "password",
    "#email-code": "code",
    "#go": "home",
    "#verify": "home",
  };
  const site = () =>
    scriptedSite({ start: emailScreen, choose, password: passwordScreen, code: codeScreen }, (_at, clicked) => next[clicked]);
  const plain = site();
  expect(await replay(plain, library)).toMatchObject({ outcome: "signed_in" });
  expect(plain.clicks).toEqual(["#continue", "#use-password", "#go"]);
  // The hint takes the state whose recorded press is its method, a route the library walked, and
  // keeps that route, but no method of it as the login's own.
  const hinted = site();
  const ended = await replay(hinted, library, { rankMethod: "email" });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(hinted.clicks).toEqual(["#continue", "#email-code", "#verify"]);
  expect(ended.choices?.states).toEqual([emailState, byEmailCode, codeState].map(keyOf));
  expect(ended.choices).not.toHaveProperty("method");
  // The login's own method is kept, as before.
  const chosen = site();
  expect((await replay(chosen, library, { choices: { method: "email" } })).choices?.method).toBe("email");
  expect(chosen.clicks).toEqual(["#continue", "#email-code", "#verify"]);
  // A hint no recorded press goes to orders nothing: the state learned last.
  const unwalked = site();
  expect(await replay(unwalked, library, { rankMethod: "sms" })).not.toHaveProperty("choices.method");
  expect(unwalked.clicks).toEqual(["#continue", "#use-password", "#go"]);
});

it("keeps a lone method no hint led to, and a real pick on a later page after one the hint led to", async () => {
  const choose: Screen = { path: "/choose", boxes: [], buttons: ["#use-password", "#email-code"], texts: ["how do you want to sign in"] };
  const byEmailCode = {
    fingerprint: arrival(choose),
    step: stepAt("/choose", [], "#email-code", {
      methods: [
        { method: "password" as const, selector: "#use-password" },
        { method: "email" as const, selector: "#email-code" },
      ],
    }),
  };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const flow = (pages: Readonly<Record<string, Screen>>, next: Readonly<Record<string, string>>) =>
    scriptedSite({ start: emailScreen, choose, ...pages }, (_at, clicked) => next[clicked]);
  const toCode = { "#continue": "choose", "#email-code": "code", "#verify": "home" };
  const alone = libraryOf([emailState, byEmailCode, codeState]);
  // With no hint, a lone method is kept as before.
  expect((await replay(flow({ code: codeScreen }, toCode), alone)).choices?.method).toBe("email");
  // A login whose own method the page does not offer keeps the one the page took, hint or not.
  const named = await replay(flow({ code: codeScreen }, toCode), alone, { choices: { method: "sms" }, rankMethod: "email" });
  expect(named.choices?.method).toBe("email");
  // A host's pick on a later page, after a lone method the hint led to, is kept.
  const send: Screen = { path: "/send", boxes: [], buttons: ["#text", "#mail"], texts: ["where should we send your code"] };
  const sendState = {
    fingerprint: arrival(send),
    step: stepAt("/send", [], "#text", {
      methods: [
        { method: "sms" as const, selector: "#text" },
        { method: "email" as const, selector: "#mail" },
      ],
    }),
  };
  const sent = flow({ send }, { "#continue": "choose", "#email-code": "send", "#text": "home", "#mail": "home" });
  const picked = await replay(sent, libraryOf([emailState, byEmailCode, sendState]), { rankMethod: "email", hostMethod: "sms" });
  expect(sent.clicks).toEqual(["#continue", "#email-code", "#text"]);
  expect(picked.choices?.method).toBe("sms");
  // A way in on a later page leaves the method the hint led to unkept; with no hint, it is kept.
  const way: Screen = { path: "/way", boxes: [], buttons: ["#password-instead", "#mail-instead"], texts: ["one more step"] };
  const wayIn = {
    fingerprint: arrival(way),
    step: stepAt("/way", [], "#password-instead", {
      methods: [
        { method: "password" as const, selector: "#password-instead" },
        { method: "email" as const, selector: "#mail-instead" },
      ],
    }),
  };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const toWay = { "#continue": "choose", "#email-code": "way", "#password-instead": "password", "#go": "home" };
  const wayLibrary = libraryOf([emailState, byEmailCode, wayIn, typesPassword]);
  const hintedWay = flow({ way, password: passwordScreen }, toWay);
  const wentIn = await replay(hintedWay, wayLibrary, { rankMethod: "email" });
  expect(hintedWay.clicks).toEqual(["#continue", "#email-code", "#password-instead", "#go"]);
  expect(wentIn.choices).not.toHaveProperty("method");
  expect((await replay(flow({ way, password: passwordScreen }, toWay), wayLibrary)).choices?.method).toBe("email");
});

it("goes on in a learned look-alike along the login's own route, or after a state its route goes no further from", async () => {
  const idPage: Screen = { path: "/sign-in", boxes: [{ selector: "#username", kind: "identifier" }], buttons: ["#next"] };
  const pwPage: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#continue", "#go"] };
  const verify: Screen = { path: "/verify", boxes: [{ selector: "#code", kind: "code" }], buttons: ["#verify"] };
  const identifier = { fingerprint: arrival(idPage), step: stepAt("/sign-in", [{ selector: "#username", accepts: ["email" as const] }], "#next") };
  const pressOnly = { fingerprint: arrival(pwPage), step: stepAt("/password", [], "#continue") };
  const typesPassword = { fingerprint: arrival(pwPage), step: stepAt("/password", [password], "#continue") };
  const typesAndGoes = { fingerprint: arrival(pwPage), step: stepAt("/password", [password], "#go") };
  const codeState = { fingerprint: arrival(verify), step: stepAt("/verify", [code], "#verify") };
  // Two logins' repairs went on from the press, each its own way.
  const first = repairedFrom([identifier, pressOnly], pressOnly, [typesPassword, codeState]);
  const both = appendSignInStates(first, { from: keyOf(pressOnly), states: [typesAndGoes, codeState], signedIn: { selector: "#identity" } });
  if ("refused" in both) throw new Error(both.refused);
  // Its presses go on only once the password is typed; the page stays as it was before.
  const site = () => {
    const made = scriptedSite({ start: idPage, password: pwPage, verify }, (at, clicked) =>
      clicked === "#next"
        ? "password"
        : clicked === "#continue" || clicked === "#go"
          ? made.site.typed.has("#password") ? "verify" : at
          : clicked === "#verify" ? "home" : undefined,
    );
    return made;
  };
  for (const [own, press] of [
    [typesPassword, "#continue"],
    [typesAndGoes, "#go"],
  ] as const) {
    const login = site();
    const route = [identifier, pressOnly, own, codeState].map(keyOf);
    const { ended } = await replayOnClock(login, both.library, undefined, Effect.void, true, true, { choices: { states: route } });
    expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
    expect(login.clicks).toEqual(["#next", "#continue", press, "#verify"]);
  }
  // A login whose route stops at the press, as before its own repair, has no other state of its
  // own there: it takes the look-alike a repair learned after the press, the latest.
  const before = site();
  const { ended } = await replayOnClock(before, both.library, undefined, Effect.void, true, true, {
    choices: { states: [identifier, pressOnly].map(keyOf) },
  });
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(before.clicks).toEqual(["#next", "#continue", "#go", "#verify"]);
});

it("never presses a learned look-alike alone that presses the control the state just acted in pressed", async () => {
  const sendPage: Screen = { path: "/send", boxes: [], buttons: ["#send"], texts: ["get a code"] };
  const goPage: Screen = { path: "/go", boxes: [], buttons: ["#go"], texts: ["go on"] };
  // A press the library knows may have a code sent goes once; a learned look-alike pressing the
  // same control from another page is never pressed in its place.
  const send = { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#send") };
  const sendElsewhere = { fingerprint: arrival(sendPage), step: stepAt("/send/again", [], "#send") };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const sends = scriptedSite({ start: emailScreen, send: sendPage }, (at, clicked) => (clicked === "#continue" ? "send" : at));
  const sent = await replayOnClock(sends, repairedFrom([emailState, send, codeState], send, [sendElsewhere, typesPassword]));
  expect(sent.ended).toMatchObject({ reason: "state_repeated" });
  expect(sends.clicks).toEqual(["#continue", "#send"]);
  // A press made once more stays the state's own, never a look-alike's of the same control.
  const go = { fingerprint: arrival(goPage), step: stepAt("/go", [], "#go") };
  const goElsewhere = { fingerprint: arrival(goPage), step: stepAt("/go/again", [], "#go") };
  const goes = scriptedSite({ start: emailScreen, go: goPage }, (at, clicked) => (clicked === "#continue" ? "go" : at));
  const went = await replayOnClock(goes, repairedFrom([emailState, go, typesPassword], go, [goElsewhere, typesPassword]));
  expect(went.ended).toMatchObject({ reason: "state_repeated" });
  expect(goes.clicks).toEqual(["#continue", "#go", "#go"]);
}, 20_000);

it("goes on from a cold start in the opener a repair walked from an opener whose press may lead to a code and left the page as it was", async () => {
  // The first opener opens a menu without changing the page's look, and the menu's own control
  // leads on; the first opener's press led once to a code page.
  const start: Screen = { path: "/", boxes: [], buttons: ["#sign-in"], texts: ["welcome"] };
  const menu: Screen = { ...start, buttons: ["#sign-in", "#account-menu"] };
  const choice: Screen = { path: "/login/otp", boxes: [], buttons: ["#send-pin", "#use-password"], texts: ["how do you want to log in"] };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const opener = { fingerprint: arrival(start), step: stepAt("/", [], "#sign-in") };
  const repaired = { fingerprint: arrival(start), step: stepAt("/", [], "#account-menu") };
  const methods = [
    { method: "email" as const, selector: "#send-pin" },
    { method: "password" as const, selector: "#use-password" },
  ];
  const picksPin = { fingerprint: arrival(choice), step: stepAt("/login/otp", [], "#send-pin", { methods }) };
  const next: Readonly<Record<string, string>> = { "#sign-in": "menu", "#continue": "verify", "#send-pin": "verify", "#verify": "home" };
  for (const [walked, route, after, clicks] of [
    [[repaired, emailState, codeState], false, 30_000, ["#sign-in", "#account-menu", "#continue", "#verify"]],
    // The repair's route holds both openers, the first one first, as a host keeps it.
    [[repaired, emailState, codeState], true, 1_500, ["#sign-in", "#account-menu", "#continue", "#verify"]],
    // A sign-in that went on from the menu's control to a method choice, whose own pick sends.
    [[repaired, picksPin, codeState], false, 30_000, ["#sign-in", "#account-menu", "#send-pin", "#verify"]],
  ] as const) {
    const library = repairedFrom([opener, codeState], opener, walked);
    const choices = route ? { states: [opener, ...walked].map(keyOf) } : undefined;
    const pages = { start, menu, email: emailScreen, choice, verify: codeScreen };
    const opened = walked.some((state) => state === picksPin) ? "choice" : "email";
    const { timedSite, at } = timed(
      scriptedSite(pages, (_at, clicked) => (clicked === "#account-menu" ? opened : next[clicked])),
    );
    const { ended } = await replayOnClock(timedSite, library, undefined, Effect.void, true, true, { choices });
    expect(ended).toMatchObject({ outcome: "signed_in" });
    expect(timedSite.clicks).toEqual(clicks);
    expect((at.get("#account-menu") ?? 0) - (at.get("#sign-in") ?? 0)).toBeGreaterThanOrEqual(after);
    expect((at.get("#account-menu") ?? 0) - (at.get("#sign-in") ?? 0)).toBeLessThan(after + 1_500);
  }
}, 20_000);

it("goes on from an opener whose menu leads to a login-name box named like a code, by its look or by its control", async () => {
  // A look keeps eight buttons; another browser words two of them otherwise.
  const labels = ["~", "~ in", "~ up", "~ ~", "~ deals", "~ help", "~ language", "~ menu"];
  const here: Screen = { path: "/", boxes: [], buttons: ["#sign-in"], texts: ["welcome"], labels };
  const elsewhere: Screen = { ...here, labels: [...labels.slice(0, 6), "~ ~ language", "~ ~ menu"] };
  // A login-name box the scan reads as a code box, as one named like a one-time code, and the code
  // the site emails after the password.
  const login: Screen = {
    path: "/login/otp",
    boxes: [{ selector: "#login", kind: "code", role: "textbox", label: "~ ~ number or e-mail address" }],
    buttons: ["#continue"],
  };
  const emailed: Screen = { ...login, boxes: [{ selector: "#code", kind: "code", role: "textbox", label: "~ code" }], buttons: ["#verify"] };
  const opener = { fingerprint: arrival(here), step: stepAt("/", [], "#sign-in") };
  const loginName = { selector: "#login", accepts: ["email" as const, "account_number" as const] };
  const namedLikeCode = { fingerprint: arrival(login), step: stepAt("/login/otp", [loginName], "#continue") };
  const emailCode = { fingerprint: arrival(emailed), step: stepAt("/login/otp", [code], "#verify") };
  // The build pressed the opener, then the menu's control as the menu looked then, which the site
  // no longer draws; a repair went on from the opener through the menu's control as it is now.
  const builtMenu = { fingerprint: arrival({ ...here, texts: ["log in or join"] }), step: stepAt("/", [], "#menu-log-in") };
  const built = [opener, builtMenu, namedLikeCode, typedPassword, emailCode];
  const menuControl = { fingerprint: arrival(here), step: stepAt("/", [], "#account-menu") };
  const codeState = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  // A press alone on a page that shows a code box.
  const sendCode = { fingerprint: arrival({ ...codeScreen, buttons: ["#send"] }), step: stepAt("/verify", [], "#send") };
  const next: Readonly<Record<string, string>> = {
    "#sign-in": "menu",
    "#account-menu": "login",
    "#continue": "password",
    "#go": "emailed",
    "#verify": "home",
  };
  const signsIn = ["#sign-in", "#account-menu", "#continue", "#go", "#verify"];
  // The opener opens a menu without changing the page's look, and the menu's own control leads on.
  for (const [walked, start, ended, clicks] of [
    [[namedLikeCode, typedPassword, emailCode], here, { outcome: "signed_in" }, signsIn],
    [[namedLikeCode, typedPassword, emailCode], elsewhere, { outcome: "signed_in" }, signsIn],
    // Where the menu leads to a code, or to a code box whose step types no identifier, the opener's
    // press may have one sent: it is never told by its control, nor pressed once more.
    [[codeState], elsewhere, { outcome: "unsent", reason: "unknown_state" }, []],
    [[codeState], here, { reason: "state_repeated" }, ["#sign-in"]],
    [[sendCode], elsewhere, { outcome: "unsent", reason: "unknown_state" }, []],
    [[sendCode], here, { reason: "state_repeated" }, ["#sign-in"]],
  ] as const) {
    const pages = { start, menu: { ...start, buttons: ["#sign-in", "#account-menu"] }, login, password: passwordScreen, emailed };
    const site = scriptedSite(pages, (_at, clicked) => next[clicked]);
    const library = repairedFrom(built, opener, [menuControl, ...walked]);
    const replayed = await replayOnClock(site, library, undefined, Effect.void, true, true);
    expect(replayed.ended).toMatchObject(ended);
    expect(site.clicks).toEqual(clicks);
  }
}, 20_000);

// Two code screens a site serves at random after the same email, in a frame on its sign-in origin,
// alike but for their boxes' role and labels: the states know the first, recorded before code
// boxes had either.
const auth = "https://auth.example.test";
const codeRow = (role: string, first: number, selector: (at: number) => string): Screen => ({
  path: "/verify",
  frame: auth,
  boxes: Array.from({ length: 6 }, (_, at) => ({
    selector: selector(at),
    kind: "code" as const,
    role,
    label: String(first + at),
  })),
});
const textRow = codeRow("textbox", 1, (at) => `role=textbox[name="${at + 1}"]`);
const rowStep = (row: Screen) =>
  stepAt("/verify", row.boxes.map(({ selector }) => ({ selector, slot: "code" as const })), undefined, {
    page: `${auth}/verify`,
  });
const unlabelledRow: Screen = { ...textRow, boxes: textRow.boxes.map(({ selector, kind }) => ({ selector, kind })) };
const rowLibrary = libraryOf([
  { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
  { fingerprint: arrival(unlabelledRow), step: rowStep(textRow) },
]);
const [rowEmail, textState] = rowLibrary.states as [StateEntry, StateEntry];
/** The site: the email's Continue shows `row`, whose code goes by Enter, as a page sends it. */
const rowSite = (row: Screen) =>
  scriptedSite({ start: emailScreen, code: row }, (at, clicked) =>
    at === "start" && clicked === "#continue" ? "code" : clicked === "Enter" ? "home" : undefined,
  { resubmit: true });
const stateEvents = (events: readonly Readonly<Record<string, unknown>>[]) =>
  events.filter((event) => event.stage === "state");

it("types the code by place into the row of a look-alike code screen whose recorded boxes never show, asking for it once, and logs a stop there", async () => {
  // The other screen's spinbuttons, which only the row's own selectors by place find.
  const numberRow = codeRow("spinbutton", 0, (at) => codeRowFields(6, false)[at]?.selector ?? "");
  const events: Readonly<Record<string, unknown>>[] = [];
  const site = rowSite(numberRow);
  const ended = await replay(site, rowLibrary, { events });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["email", ...Array<string>(6).fill("code")]);
  expect(ended.asked.filter((id) => id === "code")).toHaveLength(1);
  expect(stateEvents(events)).toEqual([
    { stage: "state", state: rowEmail.key },
    { stage: "state", state: textState.key, reason: "code_row" },
  ]);
  // A box past the row that the page's look leaves out, as one drawn transparent, types nothing.
  const past = rowSite({ ...numberRow, buttons: codeRowFields(7, false).slice(6).map(({ selector }) => selector) });
  expect(await replay(past, rowLibrary)).toMatchObject({ outcome: "unclear", reason: "not_found" });
  expect(past.fills).toEqual(["email"]);
  // A row of the look whose boxes are labelled for a PIN, as a PIN screen alike, types nothing.
  const pin = rowSite({ ...numberRow, boxes: numberRow.boxes.map((box, at) => ({ ...box, label: `PIN ${at + 1}` })) });
  expect(await replay(pin, rowLibrary)).toMatchObject({ outcome: "unclear", reason: "not_found" });
  expect(pin.fills).toEqual(["email"]);
  // A caller that goes on from the page itself gets it as it stopped, with its look and the state.
  const logged: Readonly<Record<string, unknown>>[] = [];
  const left = rowSite(numberRow);
  expect(await replay(left, rowLibrary, { events: logged, codeRowByPlace: false })).toMatchObject({
    outcome: "unclear",
    reason: "not_found",
  });
  expect(left.fills).toEqual(["email"]);
  expect(logged).toContainEqual({
    stage: "state_not_found",
    state: textState.key,
    shape: expect.objectContaining({
      boxes: numberRow.boxes.map((box) => ({ ...lookOf(numberRow, box), label: "#" })),
    }),
  });
});

it("names the load that failed after the last press where a state's controls never show, as a recipe screen does", async () => {
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  // The password page draws its box under another selector once its script failed to load.
  const broken: Screen = { ...passwordScreen, boxes: [{ selector: "#pw", kind: "password" }] };
  const site = scriptedSite({ start: emailScreen, broken }, (at) => (at === "start" ? "broken" : undefined));
  const failure = { kind: "request", origin, method: "GET", cause: "ERR_FAILED" };
  const listeners = new Set<(failure: unknown) => void>();
  const hooks: AutofillHooks<TestFailure> = {
    ...site.hooks,
    onLoadFailure: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
    fill: (request) =>
      Effect.tap(site.hooks.fill(request), () =>
        Effect.sync(() => {
          if (request.step.submit === "#continue") for (const listener of listeners) listener(failure);
        }),
      ),
  };
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay({ ...site, hooks }, library, { events })).toMatchObject({ outcome: "unclear", reason: "not_found" });
  expect(events).toContainEqual(expect.objectContaining({ stage: "state_not_found", firstCause: failure }));
  expect(listeners.size).toBe(0);
});

/** The site, with a load failure the host hears after each press of `on`. */
const failingAfter = (site: ReturnType<typeof scriptedSite>, on: string, failure: object) => {
  const listeners = new Set<(failure: unknown) => void>();
  const hooks: AutofillHooks<TestFailure> = {
    ...site.hooks,
    onLoadFailure: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
    fill: (request) =>
      Effect.tap(site.hooks.fill(request), () =>
        Effect.sync(() => {
          if (request.step.submit === on) for (const listener of listeners) listener(failure);
        }),
      ),
  };
  return { ...site, hooks };
};
const refusedPost = { kind: "request", origin, method: "POST", status: 400 };

it("ends a sign-in whose method pick the site answered with an error, as the host marks the pick's own answer, asking for no code", async () => {
  const library = libraryOf([
    { fingerprint: arrival(texting), step: sendsText },
    { fingerprint: arrival(textedCode), step: stepAt("/code", [code], "#verify") },
  ]);
  const signIn = async (failure: object) => {
    const site = scriptedSite({ start: texting, code: textedCode }, (_at, clicked) => (clicked === "#sms" ? "code" : "home"));
    const events: Readonly<Record<string, unknown>>[] = [];
    return { ended: await replay(failingAfter(site, "#sms", failure), library, { hostMethod: "sms", events }), events };
  };
  // Another request of the page's own failed after the pick: the text may have gone.
  expect((await signIn(refusedPost)).ended).toMatchObject({ outcome: "signed_in", asked: ["code"] });
  const own = await signIn({ ...refusedPost, answersPress: true });
  expect(own.ended).toMatchObject({ reason: "code_not_sent", asked: [] });
  expect(own.events).toContainEqual({ stage: "code_not_sent", state: library.states[0]?.key, status: 400, origin });
});

it("never judges as a code's refused send a pick of the app method, nor a press before a code the host's generator gives", async () => {
  const marked = { ...refusedPost, answersPress: true };
  const choose: Screen = { path: "/choose", boxes: [], buttons: ["#text", "#app"], texts: ["how should we confirm it's you"] };
  const methods = [
    { method: "sms" as const, selector: "#text" },
    { method: "totp" as const, selector: "#app" },
  ];
  const picked = libraryOf([
    { fingerprint: arrival(choose), step: stepAt("/choose", [], "#app", { methods }) },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  const pick = scriptedSite({ start: choose, code: codeScreen }, (_at, clicked) => (clicked === "#verify" ? "home" : "code"));
  expect(await replay(failingAfter(pick, "#app", marked), picked, { hostMethod: "totp" })).toMatchObject({ outcome: "signed_in" });
  const pressed = libraryOf([
    { fingerprint: arrival(checkpoint), step: stepAt("/sign-in", [], "#go-on") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  const press = () => scriptedSite({ start: checkpoint, code: codeScreen }, (_at, clicked) => (clicked === "#verify" ? "home" : "code"));
  expect(await replay(failingAfter(press(), "#go-on", marked), pressed, { hostCodes: true })).toMatchObject({
    outcome: "signed_in",
    asked: [],
  });
  // With no generator, the press was to have the site send the code.
  expect(await replay(failingAfter(press(), "#go-on", marked), pressed)).toMatchObject({ reason: "code_not_sent", asked: [] });
});

it("asks for the code after a password the site answered with an error, as a press that typed is never a code's refused send", async () => {
  const library = libraryOf([
    { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") },
  ]);
  const next: Readonly<Record<string, string>> = { "#continue": "password", "#go": "code", "#verify": "home" };
  const site = scriptedSite({ start: emailScreen, password: passwordScreen, code: codeScreen }, (_at, clicked) => next[clicked]);
  const failure = { ...refusedPost, status: 401, answersPress: true };
  expect(await replay(failingAfter(site, "#go", failure), library)).toMatchObject({ outcome: "signed_in", asked: ["code"] });
});

it("learns a look-alike code screen beside the known one, which a new login takes directly, and keeps a login's own route and method", async () => {
  // A repair that met the spinbutton screen went on from the email state and recorded it, and
  // another login's repair recorded a look-alike of the first screen pressing another control.
  const numberRow = codeRow("spinbutton", 0, (at) => `role=spinbutton[name="${at}"]`);
  const learned = [
    { fingerprint: arrival(numberRow), step: rowStep(numberRow) },
    { fingerprint: arrival(textRow), step: { ...rowStep(textRow), submit: "#other" } },
  ].reduce((library, state) => {
    const appended = appendSignInStates(library, { from: rowEmail.key, states: [state], signedIn: { selector: "#account" } });
    if ("refused" in appended) throw new Error(appended.refused);
    return appended.library;
  }, rowLibrary);
  const [, , numberState] = learned.states as [StateEntry, StateEntry, StateEntry, StateEntry];
  expect(learned.states.slice(0, 2)).toEqual([rowEmail, textState]);
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(rowSite(numberRow), learned, { events })).toMatchObject({
    outcome: "signed_in",
    choices: { states: [rowEmail.key, numberState.key] },
  });
  expect(stateEvents(events)).toEqual([
    { stage: "state", state: rowEmail.key },
    { stage: "state", state: numberState.key },
  ]);
  // A login whose route went through the first screen, recorded before code boxes had a role and
  // label, keeps to it on that screen, which now has them, and keeps its method.
  const own = { states: [rowEmail.key, textState.key], method: "sms" as const };
  const ownEvents: Readonly<Record<string, unknown>>[] = [];
  const site = rowSite({ ...textRow, buttons: ["#other"] });
  expect(await replay(site, learned, { choices: own, events: ownEvents })).toMatchObject({ outcome: "signed_in", choices: own });
  expect(stateEvents(ownEvents)).toEqual([
    { stage: "state", state: rowEmail.key },
    { stage: "state", state: textState.key },
  ]);
  expect(site.clicks).not.toContain("#other");
});

const emailBox: Screen = {
  path: "/sign-in",
  boxes: [{ selector: "#email", kind: "identifier", takes: "email" }],
  buttons: ["#continue"],
};
const phoneBox: Screen = {
  path: "/sign-in",
  boxes: [{ selector: "#phone", kind: "identifier", takes: "phone" }],
  buttons: ["#continue"],
};

it("ends at an unknown state when the email page it typed in turns into a phone page, whatever the old email state accepts", async () => {
  for (const accepts of [["username"], ["email"]] as const) {
    // A library recorded before boxes said what they take: its email state looks like any
    // identifier page.
    const library = libraryOf([
      { fingerprint: unkinded(arrival(emailBox)), step: stepAt("/sign-in", [{ selector: "#email", accepts }], "#continue") },
      { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    ]);
    const site = scriptedSite({ start: emailBox, phone: phoneBox }, (at, clicked) =>
      at === "start" && clicked === "#continue" ? "phone" : undefined,
    );
    const ended = await replay(site, library);
    expect(ended).toMatchObject({
      outcome: "unclear",
      reason: "unknown_state",
      unknownState: { fingerprint: { boxes: [{ kind: "identifier", takes: "phone" }] }, sent: true },
    });
    expect(site.fills).toEqual([accepts[0]]);
    expect(site.clicks).toEqual(["#continue"]);
  }
});

it("never takes an old state whose step types an email alone on a page whose box takes a phone alone, and keeps every other match", async () => {
  const at = (takes: BoxTakes): Screen => ({
    path: "/sign-in",
    boxes: [{ selector: "#identifier", kind: "identifier", takes }],
    buttons: ["#continue"],
  });
  const recorded = (accepts: readonly ("email" | "phone" | "username")[]) =>
    libraryOf([
      {
        fingerprint: unkinded(arrival(at("other"))),
        step: stepAt("/sign-in", [{ selector: "#identifier", accepts: [...accepts] }], "#continue"),
      },
    ]);
  const signsIn = (screen: Screen) => scriptedSite({ start: screen }, () => "home");
  // The phone page is no page of the email state: nothing is typed there.
  const phone = signsIn(at("phone"));
  expect(await replay(phone, recorded(["email"]))).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(phone.fills).toEqual([]);
  // Its own email page, a box that says nothing, one that takes either, and a box a site marks as
  // a phone's for a member number, where the state types a username, all still match.
  for (const [takes, accepts] of [
    ["email", ["email"]],
    ["other", ["email"]],
    ["email_or_phone", ["email"]],
    ["phone", ["username"]],
    ["phone", ["username", "email"]],
    ["phone", ["email", "phone"]],
  ] as const) {
    const site = signsIn(at(takes));
    expect(await replay(site, recorded(accepts))).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual(["#continue"]);
  }
});

it("tells boxes by what they take where both looks say it: a box that takes either is no email state", async () => {
  const either: Screen = { ...emailBox, boxes: [{ selector: "#email", kind: "identifier", takes: "email_or_phone" }] };
  const kinded = (screen: Screen) =>
    libraryOf([{ fingerprint: arrival(screen), step: stepAt("/sign-in", [email], "#continue") }]);
  const site = scriptedSite({ start: either }, () => "home");
  expect(await replay(site, kinded(emailBox))).toMatchObject({ outcome: "unsent", reason: "unknown_state" });
  expect(site.fills).toEqual([]);
  expect(await replay(scriptedSite({ start: either }, () => "home"), kinded(either))).toMatchObject({
    outcome: "signed_in",
  });
  expect(await replay(scriptedSite({ start: emailBox }, () => "home"), kinded(emailBox))).toMatchObject({
    outcome: "signed_in",
  });
});

it("orders look-alike states by the instruction and ways each page shows, and a reworded page keeps its match", async () => {
  const page = (ways: readonly string[], instruction = "~ your password"): Screen => ({
    ...passwordScreen,
    instruction,
    ways,
    buttons: ["#go", "#send"],
  });
  const withCode = page(["~", "~ code instead"]);
  const plain = page(["~"]);
  // Two sign-ins recorded the two pages, the plain one last.
  const library = libraryOf(
    [{ fingerprint: arrival(withCode), step: stepAt("/password", [password], "#go") }],
    [{ fingerprint: arrival(plain), step: stepAt("/password", [password], "#send") }],
  );
  for (const [screen, pressed] of [
    [withCode, "#go"],
    [plain, "#send"],
  ] as const) {
    const site = scriptedSite({ start: screen }, () => "home");
    expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual([pressed]);
  }
  // A page whose instruction and ways the site reworded still matches the one state of its look.
  const reworded = scriptedSite({ start: page(["~ in"], "~ the password for this account") }, () => "home");
  const one = libraryOf([{ fingerprint: arrival(withCode), step: stepAt("/password", [password], "#go") }]);
  expect(await replay(reworded, one)).toMatchObject({ outcome: "signed_in" });
  expect(reworded.clicks).toEqual(["#go"]);
});

it("still stops when a fuller state whose password box drew late shows again after its press", async () => {
  const late: Screen = { path: "/", boxes: [{ selector: "#email", kind: "identifier", takes: "email" }], buttons: ["#continue"] };
  const full: Screen = { ...late, boxes: [...late.boxes, { selector: "#password", kind: "password" }] };
  const library = libraryOf(
    [{ fingerprint: arrival(full), step: stepAt("/", [email, password], "#continue") }],
    [{ fingerprint: arrival(late), step: stepAt("/", [email], "#continue") }],
  );
  // The password box draws late, and the site shows the whole form again after the press.
  const site = scriptedSite({ start: (looks) => (looks < 4 ? late : full), again: full }, () => "again");
  expect(await replay(site, library)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["email", "password"]);
});

for (const alone of [false, true])
  it(`presses ${alone ? "alone after its box " : ""}in a fuller state after a code its page sent, though the site changed the code's boxes since`, async () => {
    const digits = Array.from({ length: 6 }, (_, at) => `#d${at}`);
    const row: Screen = { path: "/sign-in", boxes: digits.map((selector) => ({ selector, kind: "code" as const })), buttons: ["#verify"] };
    // Once the site took the code, the same dialog grows an email box and its Continue.
    const grown: Screen = { ...row, boxes: [...row.boxes, ...emailBox.boxes], buttons: ["#continue"] };
    // With a known state that holds the grown one, its press goes alone after its box, by the
    // host's click again.
    const holder: Recorded = {
      fingerprint: arrival({ ...grown, boxes: [...grown.boxes, ...passwordScreen.boxes] }),
      step: stepAt("/sign-in", [email, password], "#continue"),
    };
    const library = libraryOf(
      [
        {
          fingerprint: arrival(row),
          step: stepAt("/sign-in", digits.map((selector) => ({ selector, slot: "code" as const })), "#verify", { pageSends: true }),
        },
        { fingerprint: arrival(grown), step: stepAt("/sign-in", [email], "#continue") },
      ],
      ...(alone ? [[holder]] : []),
    );
    const site = scriptedSite({ start: () => (site.site.typed.has("#d5") ? grown : row) }, () => "home", { resubmit: alone });
    // The page sends the code on its last digit, and the site then changes its boxes, so a reading
    // of one refuses.
    const fill: typeof site.hooks.fill = (call) =>
      Effect.map(site.hooks.fill(call), (report) =>
        report.outcome === "filled" && call.step.fields.every((field) => field.slot === "code")
          ? { ...report, submit: "page" as const }
          : report,
      );
    // Its Continue sits in a form that reads as GET from when it shows, as one with no method does.
    const inspect: typeof site.hooks.inspect = (step) =>
      site.site.typed.has("#d5") && step.fields.some((field) => digits.includes(field.selector))
        ? Effect.succeed({ outcome: "refused", reason: "credential_target_refused" })
        : Effect.map(site.hooks.inspect(step), (read) =>
            "outcome" in read || read.targets.submit === null || step.submit !== "#continue"
              ? read
              : { ...read, targets: { ...read.targets, submit: { ...read.targets.submit, submitMethod: "get" } } },
          );
    expect(await replay({ ...site, hooks: { ...site.hooks, fill, inspect } }, library)).toMatchObject({ outcome: "signed_in" });
    expect(site.fills).toEqual([...Array<string>(6).fill("code"), "email"]);
  });

/** The site, where the form of the box `selector` reads as GET once that box is typed. */
const getOnceTyped = (site: ReturnType<typeof scriptedSite>, selector: string) => {
  const inspect: typeof site.hooks.inspect = (step) =>
    Effect.map(site.hooks.inspect(step), (read) =>
      "outcome" in read || !site.site.typed.has(selector)
        ? read
        : {
            ...read,
            targets: {
              ...read.targets,
              fields: read.targets.fields.map((target, at) =>
                step.fields[at]?.selector === selector ? { ...target, submitMethod: "get" } : target,
              ),
            },
          },
    );
  return { ...site, hooks: { ...site.hooks, inspect } };
};

it("still refuses a press in a fuller state when a box typed before it and not sent now posts by GET", async () => {
  const library = libraryOf(
    [{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }],
    [{ fingerprint: arrival(emailOnly), step: stepAt("/", [email], "#continue") }],
  );
  // The password box draws late, and the email's form turns to GET once the email is typed.
  const site = scriptedSite({ start: (looks) => (looks < 4 ? emailOnly : combined) }, () => "home");
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await replay(getOnceTyped(site, "#email"), library, { events });
  expect(ended).toMatchObject({ reason: "credential_target_refused" });
  expect(events).toContainEqual(expect.objectContaining({ reason: "fuller_state" }));
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual([]);
  // The replay's end names the rule that refused the press and where it sends by kind, no value.
  const refusal = events.find((event) => event["stage"] === "step" && event["outcome"] === "refused");
  expect(refusal).toMatchObject({ check: "submits_changed", part: "form_method", destinationKind: "same_site" });
  expect(JSON.stringify(refusal)).not.toMatch(/example\.test|owner@/u);
});

it("reads again at a fuller state's press only the boxes typed before it that its own step holds", async () => {
  // The email and the password are typed alone, as in a state another holds, and a code box then
  // draws, whose state types the password and the code.
  const withCode: Screen = { ...combined, boxes: [...combined.boxes, { selector: "#code", kind: "code" }] };
  const library = libraryOf(
    [{ fingerprint: arrival(withCode), step: stepAt("/", [password, code], "#continue") }],
    [{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }],
  );
  // The email's form turning to GET is the earlier screen's, judged at its fill; the password's is
  // the fuller state's own.
  for (const [turned, ended] of [["#email", { outcome: "signed_in" }], ["#password", { reason: "credential_target_refused" }]] as const) {
    const site = scriptedSite({ start: () => (site.site.typed.has("#password") ? withCode : combined) }, () => "home");
    expect(await replay(getOnceTyped(site, turned), library)).toMatchObject(ended);
  }
});

it("still refuses a press in a fuller state that holds none of the boxes typed before it when its submit turned to GET", async () => {
  const withCode: Screen = { ...combined, boxes: [...combined.boxes, { selector: "#code", kind: "code" }] };
  const library = libraryOf(
    [{ fingerprint: arrival(withCode), step: stepAt("/", [code], "#continue") }],
    [{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }],
  );
  const site = scriptedSite({ start: () => (site.site.typed.has("#password") ? withCode : combined) }, () => "home");
  // Once the email and the password are typed, only the submit reads as GET.
  const inspect: typeof site.hooks.inspect = (step) =>
    Effect.map(site.hooks.inspect(step), (read) =>
      "outcome" in read || read.targets.submit === null || !site.site.typed.has("#password")
        ? read
        : { ...read, targets: { ...read.targets, submit: { ...read.targets.submit, submitMethod: "get" } } },
    );
  expect(await replay({ ...site, hooks: { ...site.hooks, inspect } }, library)).toMatchObject({ reason: "credential_target_refused" });
  expect(site.clicks).toEqual([]);
});

it("still takes an old notice state recorded where a box that said nothing turned into an email box", async () => {
  const at = (takes: BoxTakes, texts: readonly string[] = []): Screen => ({
    path: "/sign-in",
    boxes: [{ selector: "#identifier", kind: "identifier", takes }],
    buttons: ["#continue"],
    texts,
  });
  const confirm = at("email", ["confirm the email on your account"]);
  // An older core recorded the second page as the first page's boxes and its new text.
  const library = libraryOf([
    { fingerprint: unkinded(arrival(at("other"))), step: stepAt("/sign-in", [{ selector: "#identifier", accepts: ["username"] }], "#continue") },
    {
      fingerprint: unkinded(arrival(at("other"), "confirm the email on your account")),
      step: stepAt("/sign-in", [{ selector: "#identifier", accepts: ["email"] }], "#continue"),
    },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  const site = scriptedSite({ start: at("other"), confirm, password: passwordScreen }, (screen) =>
    screen === "start" ? "confirm" : screen === "confirm" ? "password" : "home",
  );
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["username", "email", "password"]);
});

it("still stops as its credential came back where a refused email box's label gained words for a phone", async () => {
  const library = libraryOf([{ fingerprint: arrival(emailBox), step: stepAt("/sign-in", [email], "#continue") }]);
  const refused: Screen = { ...emailBox, boxes: [{ selector: "#email", kind: "identifier", takes: "email_or_phone" }] };
  const site = scriptedSite({ start: emailBox, refused }, () => "refused");
  expect(await replay(site, library)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["email"]);
});

it("keeps a match where a box's label the site reworded says nothing, and never puts an old state before a newer one for its ways", async () => {
  const unsaid: Screen = { ...emailBox, boxes: [{ selector: "#email", kind: "identifier", takes: "other" }] };
  const kinded = libraryOf([{ fingerprint: arrival(emailBox), step: stepAt("/sign-in", [email], "#continue") }]);
  expect(await replay(scriptedSite({ start: unsaid }, () => "home"), kinded)).toMatchObject({ outcome: "signed_in" });
  // An old state, recorded before pages kept their ways, and a newer one recorded beside a banner's.
  const page: Screen = { ...passwordScreen, instruction: "~ your password", ways: ["~"], buttons: ["#go", "#go-old"] };
  const mixed = libraryOf(
    [{ fingerprint: unkinded(arrival(page)), step: stepAt("/password", [password], "#go-old") }],
    [{ fingerprint: arrival({ ...page, ways: ["~", "~ all cookies"] }), step: stepAt("/password", [password], "#go") }],
  );
  const site = scriptedSite({ start: page }, () => "home");
  expect(await replay(site, mixed)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#go"]);
});

it("still stops as its credential came back where a box's label drew late, for an old email state and a new one", async () => {
  const late: Screen = { ...emailBox, boxes: [{ selector: "#email", kind: "identifier", takes: "other" }] };
  for (const fingerprint of [unkinded(arrival(emailBox)), arrival(emailBox)]) {
    const library = libraryOf([{ fingerprint, step: stepAt("/sign-in", [email], "#continue") }]);
    // The page is read before its label draws, and comes back with it after the press.
    const site = scriptedSite({ start: (looks) => (looks < 2 ? late : emailBox), back: emailBox }, () => "back");
    expect(await replay(site, library)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.fills).toEqual(["email"]);
  }
});

it("still stops as its credential came back where the page keeps a filled phone box beside the email box it cleared", async () => {
  const both: Screen = {
    path: "/sign-in",
    boxes: [
      { selector: "#phone", kind: "identifier", takes: "phone" },
      { selector: "#email", kind: "identifier", takes: "email" },
    ],
    buttons: ["#continue"],
  };
  const look = { top: origin, boxes: [{ frame: origin, kind: "identifier" as const, takes: "email" as const }], submit: true };
  for (const fingerprint of [unkinded(look), look]) {
    const library = libraryOf([{ fingerprint, step: stepAt("/sign-in", [email], "#continue") }]);
    const site = scriptedSite({ start: both, back: both }, () => "back");
    // The phone box holds the site's own value throughout; only the email box is typed.
    const observe = Effect.map(site.observe, (observed) => {
      const boxes = observed.boxes.map((box, at) => (at === 0 ? { ...box, empty: false } : box));
      const empty = boxes.filter((box) => box.empty).map(({ empty: _empty, submit: _submit, ...box }) => box);
      return { ...observed, boxes, fingerprint: { ...observed.fingerprint, boxes: empty, submit: empty.length > 0 } };
    });
    expect(await replay({ ...site, observe }, library)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.fills).toEqual(["email"]);
  }
});

// A sign-in in place (`inPlace`): a later stage of the site, or a pop-up a page of the session
// opened, asks a session already signed in for the login again (a step-up). The replay goes on from
// the page as it is, and the site's own marker, which shows there all along, never ends it.

/** `site`, whose markers show by screen (`shows`), keeping each page it opened and each marker it confirmed. */
const withMarkers = (
  site: ReturnType<typeof scriptedSite>,
  screens: Readonly<Record<string, Screen>>,
  shows: Readonly<Record<string, readonly string[]>>,
  /** Whether a marker that shows beside a password box fails the check, as the host's does. */
  passwordFails = false,
) => {
  const opened: string[] = [];
  const confirmed: AutofillSignedIn[] = [];
  const cantTell: number[] = [];
  const here = (indicator: AutofillSignedIn): AutofillSignedInCheck => {
    const screen = screens[site.site.screen];
    const url = `${origin}${screen?.path ?? "/home"}`;
    if (!(shows[site.site.screen] ?? []).includes(indicator.selector ?? ""))
      return { signedIn: false, failed: "indicator_not_visible", url };
    return passwordFails && screen?.boxes.some((box) => box.kind === "password") === true
      ? { signedIn: false, failed: "password_field_visible", url }
      : { signedIn: true, url };
  };
  const hooks: AutofillHooks<TestFailure> = {
    ...site.hooks,
    open: (url) => Effect.zipRight(Effect.sync(() => opened.push(url)), site.hooks.open(url)),
    check: (indicator) => Effect.sync(() => here(indicator)),
    confirm: (indicator) =>
      Effect.sync(() => {
        confirmed.push(indicator);
        return here(indicator);
      }),
    confirmCantTell: () => Effect.sync(() => void cantTell.push(1)),
  };
  return { ...site, hooks, opened, confirmed, cantTell };
};

/** A library that knows a sign-in's states and, beside them, a step-up's with its own marker. */
const withStepUp = (
  library: SignInStates,
  states: readonly { readonly fingerprint: StateFingerprint; readonly step: AutofillRecipeStep }[],
  signedIn: AutofillSignedIn,
) => {
  const appended = appendSignInStates(library, { states, signedIn });
  if ("refused" in appended) throw new Error(appended.refused);
  return appended.library;
};

const stepUpScreen: Screen = { path: "/records", boxes: [{ selector: "#step-password", kind: "password" }], buttons: ["#confirm"] };
const recordsScreen: Screen = { path: "/records", boxes: [], texts: ["your records"], labels: ["download"] };
const stepUpLibrary = withStepUp(
  twoStates,
  [{ fingerprint: arrival(stepUpScreen), step: stepAt("/records", [{ selector: "#step-password", slot: "password" }], "#confirm") }],
  { selector: "#records", openPath: "/records" },
);
const stepUpKey = stepUpLibrary.states.at(-1)?.key;
const stepUpMarker = stepUpLibrary.signedIn.at(-1)?.key;

it("signs in again in place at the step-up the page shows, opening nothing and checking its own marker there", async () => {
  const screens = { start: stepUpScreen, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "records" : undefined)),
    screens,
    { start: ["#account"], records: ["#account", "#records"] },
  );
  const ended = await replay(site, stepUpLibrary, { inPlace: true });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, visited: [stepUpKey] });
  expect(site.fills).toEqual(["password"]);
  expect(site.clicks).toEqual(["#confirm"]);
  expect(site.opened).toEqual([]);
  expect(site.confirmed).toEqual([{ selector: "#records" }]);
  expect(ended.asked).toEqual([]);
});

it("keeps the login's own picks in place, as a step-up's route is never the login's", async () => {
  const screens = { start: stepUpScreen, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "records" : undefined)),
    screens,
    { start: ["#account"], records: ["#account", "#records"] },
  );
  const own = { states: stepUpLibrary.states.slice(0, 2).map((state) => state.key), signedIn: stepUpLibrary.signedIn[0]?.key };
  const ended = await replay(site, stepUpLibrary, { inPlace: true, choices: own });
  expect(ended).toMatchObject({ outcome: "signed_in", choices: own });
  const none = await replay(
    withMarkers(scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "records" : undefined)), screens, {
      start: ["#account"],
      records: ["#records"],
    }),
    stepUpLibrary,
    { inPlace: true },
  );
  expect(none).toMatchObject({ outcome: "signed_in" });
  expect(none).not.toHaveProperty("choices");
  expect(stepUpMarker).toBeDefined();
});

it("ends in place at once where the page shows no known state, opening, typing and asking nothing", async () => {
  const screens = { start: recordsScreen };
  const site = withMarkers(scriptedSite(screens, () => undefined), screens, { start: ["#account"] });
  const began = Date.now();
  const ended = await replay(site, stepUpLibrary, { inPlace: true, stepWaitMs: 5_000 });
  expect(ended).toMatchObject({ outcome: "unsent", reason: "state_not_shown", visited: [] });
  expect(Date.now() - began).toBeLessThan(2_000);
  expect(site.fills).toEqual([]);
  expect(site.clicks).toEqual([]);
  expect(site.opened).toEqual([]);
  expect(site.confirmed).toEqual([]);
  expect(ended.asked).toEqual([]);
});

it("never ends a step-up in place by the site's own marker, nor on a page that can't tell", async () => {
  const checking: Screen = { path: "/checking", boxes: [], texts: ["one moment"] };
  const screens = { start: stepUpScreen, checking };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "checking" : undefined)),
    screens,
    { start: ["#account"], checking: ["#account"] },
  );
  const ended = await replay(site, stepUpLibrary, { inPlace: true });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(site.fills).toEqual(["password"]);
  expect(site.confirmed.every((marker) => marker.selector === "#records")).toBe(true);
  expect(site.cantTell).toEqual([]);
});

it("acts in place in no state of a step-up recorded with only a marker the page shows all along", async () => {
  // A step-up recorded with the site's own header as its marker, which shows all along.
  const stepCode: Screen = { path: "/records/verify", boxes: [{ selector: "#step-code", kind: "code" }], buttons: ["#verify"] };
  const library = withStepUp(
    twoStates,
    [
      { fingerprint: arrival(stepUpScreen), step: stepAt("/records", [{ selector: "#step-password", slot: "password" }], "#confirm") },
      { fingerprint: arrival(stepCode), step: stepAt("/records/verify", [{ selector: "#step-code", slot: "code" }], "#verify") },
    ],
    { selector: "#account" },
  );
  const screens = { start: stepUpScreen, code: stepCode, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "code" : clicked === "#verify" ? "records" : undefined)),
    screens,
    { start: ["#account"], code: ["#account"], records: ["#account"] },
    true,
  );
  const ended = await replay(site, library, { inPlace: true });
  // Its every state leads only to that marker, so it acts in none of them.
  expect(ended).toMatchObject({ outcome: "unsent", reason: "state_not_shown", visited: [] });
  expect(site.fills).toEqual([]);
  expect(site.clicks).toEqual([]);
  expect(ended.asked).toEqual([]);
});

it("never ends a step-up in place by a marker the page showed before it acted, though the step-up also led to it", async () => {
  // Two recordings share the step-up's first state: one through a code to its own marker, one
  // straight to the site's header, which shows all along.
  const stepCode: Screen = { path: "/records/verify", boxes: [{ selector: "#step-code", kind: "code" }], buttons: ["#verify"] };
  const stepUp = { fingerprint: arrival(stepUpScreen), step: stepAt("/records", [{ selector: "#step-password", slot: "password" }], "#confirm") };
  const library = withStepUp(
    withStepUp(
      twoStates,
      [stepUp, { fingerprint: arrival(stepCode), step: stepAt("/records/verify", [{ selector: "#step-code", slot: "code" }], "#verify") }],
      { selector: "#records" },
    ),
    [stepUp],
    { selector: "#account" },
  );
  const screens = { start: stepUpScreen, code: stepCode, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "code" : clicked === "#verify" ? "records" : undefined)),
    screens,
    { start: ["#account"], code: ["#account"], records: ["#account", "#records"] },
    true,
  );
  const ended = await replay(site, library, { inPlace: true });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(site.fills).toEqual(["password", "code"]);
  expect(ended.asked).toEqual(["code"]);
  expect(site.confirmed).toEqual([{ selector: "#records" }]);
});

it("acts in place in no state that leads only to a marker the page already shows, as the login's own password state", async () => {
  // A library of the site's own sign-in alone, whose marker, the site's header, shows on a step-up
  // page that looks like its password state.
  const portal: Screen = { path: "/records", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#go"] };
  const screens = { start: portal, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#go" ? "records" : undefined)),
    screens,
    { start: ["#account"], records: ["#account"] },
    true,
  );
  const ended = await replay(site, twoStates, { inPlace: true });
  expect(ended).toMatchObject({ outcome: "unsent", reason: "state_not_shown", visited: [] });
  expect(site.fills).toEqual([]);
  expect(site.clicks).toEqual([]);
  // Nor from a value-free check's stop there that the page still shows.
  const passwordKey = twoStates.states.at(-1)?.key ?? "";
  const stop = { visited: [twoStates.states[0]?.key ?? "", passwordKey], state: passwordKey };
  const fromStop = await replay(site, twoStates, { inPlace: true, from: stop });
  expect(fromStop).toMatchObject({ outcome: "unsent", fromStop: { continued: false, reason: "marker_shown_before" } });
  expect(site.fills).toEqual([]);
  // Where the site signed out and shows its own sign-in, the same library signs in again in place.
  const screensOut = { start: emailScreen, password: passwordScreen, records: recordsScreen };
  const signedOut = withMarkers(
    scriptedSite(screensOut, toPassword),
    screensOut,
    { records: ["#account"], home: ["#account"] },
    true,
  );
  expect(await replay(signedOut, twoStates, { inPlace: true })).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(signedOut.fills).toEqual(["email", "password"]);
});

it("still opens the entry URL and signs in by any marker when not in place", async () => {
  const screens = { start: stepUpScreen, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "records" : undefined)),
    screens,
    { start: ["#account"], records: ["#account", "#records"] },
  );
  const ended = await replay(site, stepUpLibrary);
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: true, visited: [] });
  expect(site.opened).toEqual([`${origin}/sign-in`]);
  expect(site.fills).toEqual([]);
});

it("goes on in place from a value-free check's stop where it still shows, opening nothing", async () => {
  const screens = { start: stepUpScreen, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "records" : undefined)),
    screens,
    { start: ["#account"], records: ["#account", "#records"] },
  );
  const stop = { visited: [stepUpKey ?? ""], state: stepUpKey ?? "" };
  const ended = await replay(site, stepUpLibrary, { inPlace: true, from: stop });
  expect(ended).toMatchObject({ outcome: "signed_in", visited: [stepUpKey], fromStop: { continued: true } });
  expect(site.fills).toEqual(["password"]);
  expect(site.opened).toEqual([]);
});

it("goes on in place from the state the page shows where a value-free check's stop no longer shows, opening nothing", async () => {
  const screens = { start: stepUpScreen, records: recordsScreen };
  const site = withMarkers(
    scriptedSite(screens, (_at, clicked) => (clicked === "#confirm" ? "records" : undefined)),
    screens,
    { start: ["#account"], records: ["#account", "#records"] },
  );
  const gone = { visited: [stepUpLibrary.states[0]?.key ?? ""], state: stepUpLibrary.states[0]?.key ?? "" };
  const ended = await replay(site, stepUpLibrary, { inPlace: true, from: gone });
  expect(ended).toMatchObject({ outcome: "signed_in", visited: [stepUpKey], fromStop: { continued: false, reason: "page_changed" } });
  expect(site.opened).toEqual([]);
});

// The login's own sign-in in a pop-up a page of the session opened: the scan reads the page that
// opened it, which tells nothing of the pop-up.
const accounts = "https://accounts.example.test";
const popup = { opener: "primary", origin: accounts } as const;
const popupEmail: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier" }], buttons: ["#next"] };
const popupPassword: Screen = { path: "/password", boxes: [{ selector: "#password", kind: "password" }], buttons: ["#sign-in"] };

/**
 * A task page whose pop-up shows `popupScreens` in turn by `next`, from `first`, until a click
 * closes it ("closed"), which signs the page in.
 */
const popupSite = (
  popupScreens: Readonly<Record<string, Screen>>,
  next: (at: string, clicked: string) => string | undefined,
) => {
  const task: Screen = { path: "/records", boxes: [], texts: ["your records"], labels: ["download"] };
  const site = scriptedSite({ start: task, home: { ...recordsScreen, texts: ["welcome back"] } }, () => undefined);
  const pop = { screen: "first" };
  const shown = () => popupScreens[pop.screen];
  const controls = () => [...(shown()?.boxes ?? []).map((box) => box.selector), ...(shown()?.buttons ?? [])];
  const page = () => `${accounts}${shown()?.path ?? "/"}`;
  const hooks: AutofillHooks<TestFailure> = {
    ...site.hooks,
    inspect: (step) =>
      step.popup === undefined
        ? site.hooks.inspect(step)
        : Effect.sync((): AutofillInspection | AutofillRefusal => {
            const missing = step.fields.findIndex((field) => !controls().includes(field.selector));
            if (missing >= 0) return { outcome: "refused", reason: "not_found", target: missing };
            if (step.submit !== undefined && !controls().includes(step.submit))
              return { outcome: "refused", reason: "not_found", target: "submit" };
            const target = { ownerUrl: page(), documentOrigin: accounts, actions: [`${accounts}/session`], methods: ["post"], editable: true, control: "text" as const };
            return {
              url: page(),
              page: page(),
              targets: { fields: step.fields.map(() => target), submit: step.submit === undefined ? null : target },
              siteOrigin: origin,
              authenticationOrigins: [accounts],
              screen: { origin: accounts, fields: [], submit: null, buttons: [] },
            };
          }),
    fill: (request) =>
      request.step.popup === undefined
        ? site.hooks.fill(request)
        : Effect.sync((): AutofillStepReport => {
            for (const field of request.step.fields) site.fills.push(field.slot);
            if (request.step.submit !== undefined) {
              site.clicks.push(request.step.submit);
              const to = next(pop.screen, request.step.submit);
              if (to === "closed") site.site.screen = "home";
              if (to !== undefined) pop.screen = to;
            }
            return {
              outcome: "filled",
              fields: request.step.fields.map((field) => ({ slot: field.slot, status: "filled" as const })),
              submit: request.step.submit === undefined ? "none" : "clicked",
              url: page(),
            };
          }),
  };
  return { ...site, hooks, pop };
};

/** A pop-up sign-in recorded as two states while another page of the site had opened it. */
const popupLibrary = withStepUp(
  signInStatesOf({}, []),
  [
    {
      fingerprint: arrival({ path: "/orders", boxes: [], texts: ["your orders"], labels: ["track"] }),
      step: { page: `${accounts}/sign-in`, fields: [email], submit: "#next", popup } as AutofillRecipeStep,
    },
    {
      fingerprint: arrival({ path: "/orders", boxes: [], texts: ["your orders"], labels: ["track"] }),
      step: { page: `${accounts}/password`, fields: [password], submit: "#sign-in", popup } as AutofillRecipeStep,
    },
  ],
  { selector: "#account" },
);

it("signs in again in place through a pop-up's screens, told by their controls there whatever page opened it", async () => {
  const site = popupSite({ first: popupEmail, password: popupPassword }, (_at, clicked) =>
    clicked === "#next" ? "password" : clicked === "#sign-in" ? "closed" : undefined,
  );
  const ended = await replay(site, popupLibrary, { inPlace: true });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, visited: popupLibrary.states.map((state) => state.key) });
  expect(site.fills).toEqual(["email", "password"]);
  expect(site.clicks).toEqual(["#next", "#sign-in"]);
});

it("takes no next pop-up screen in place while the one acted in still shows there, typing nothing more", async () => {
  const site = popupSite({ first: { ...popupEmail, boxes: [...popupEmail.boxes, { selector: "#password", kind: "password" }], buttons: ["#next", "#sign-in"] } }, () => undefined);
  const ended = await replay(site, popupLibrary, { inPlace: true });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual(["#next"]);
});

// A page whose boxes the look never counts, as boxes drawn transparent under digits or dots the
// page draws itself, is a state told by its text alone, though its step types into those boxes.
const unseenCode = [1, 2, 3, 4, 5, 6].map((box) => `#code-${box}`);
const drawnCodeScreen: Screen = {
  path: "/verify",
  boxes: [],
  unseen: unseenCode,
  buttons: ["#verify"],
  texts: ["enter the code we sent you"],
  labels: ["verify"],
};
const drawnPasswordScreen: Screen = {
  path: "/password",
  boxes: [],
  unseen: ["#password"],
  buttons: ["#go"],
  texts: ["enter your password"],
  labels: ["go"],
};

it("presses a state told by its text alone once its unseen code boxes are typed, asking for the code once", async () => {
  const library = libraryOf([
    { fingerprint: arrival(drawnCodeScreen), step: stepAt("/verify", unseenCode.map((selector) => ({ selector, slot: "code" as const })), "#verify") },
  ]);
  const site = scriptedSite({ start: drawnCodeScreen }, (_at, clicked) => (clicked === "#verify" ? "home" : undefined));
  const ended = await replay(site, library, { stepWaitMs: 2_000 });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(ended.asked).toEqual(["code"]);
  expect(site.fills).toEqual(unseenCode.map(() => "code"));
  expect(site.clicks).toEqual(["#verify"]);
});

it("presses a password state told by its text alone once its unseen box is typed", async () => {
  const library = libraryOf([
    { fingerprint: arrival(drawnPasswordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  const site = scriptedSite({ start: drawnPasswordScreen }, (_at, clicked) => (clicked === "#go" ? "home" : undefined));
  const ended = await replay(site, library, { stepWaitMs: 2_000 });
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false });
  expect(site.fills).toEqual(["password"]);
  expect(site.clicks).toEqual(["#go"]);
});

it("still takes a state told by its text alone as gone once the page's look changed after typing", async () => {
  const library = libraryOf([
    { fingerprint: arrival(drawnPasswordScreen), step: stepAt("/password", [password], "#go") },
  ]);
  // The page sends what was typed itself, and its look changes before any press: the host refuses
  // the submit, gone.
  const site = scriptedSite({ start: drawnPasswordScreen, home: { path: "/home", boxes: [] } }, () => undefined);
  const fill = site.hooks.fill;
  const sending = {
    ...site,
    hooks: {
      ...site.hooks,
      fill: ({ step: { submit, ...typing }, ...request }: Parameters<typeof fill>[0]) =>
        Effect.map(fill({ ...request, step: typing }), (report): AutofillStepReport => {
          site.site.screen = "home";
          return submit === undefined || report.outcome !== "filled" ? report : { ...report, submit: "refused" };
        }),
    },
  };
  const ended = await replay(sending, library, { stepWaitMs: 2_000 });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["password"]);
  expect(site.clicks).toEqual([]);
});

it("takes a pop-up state recorded with its opener's look by the opener read beside the pop-up, after one of the pop-up's own look", async () => {
  // The page that opened the pop-up, as `popupSite` shows it.
  const task: Screen = { path: "/records", boxes: [], texts: ["your records"], labels: ["download"] };
  const screens = { first: popupEmail, password: popupPassword };
  const library = libraryOf([
    {
      fingerprint: { top: accounts, popup: true, boxes: [{ frame: accounts, kind: "identifier" }], submit: true },
      step: popupLibrary.states[0]?.step as AutofillRecipeStep,
    },
    { fingerprint: arrival(task), step: popupLibrary.states[1]?.step as AutofillRecipeStep },
  ]);
  expect(statesPopup(popupLibrary)).toBeUndefined();
  expect(statesPopup(library)).toEqual({ origins: [accounts], opener: true });
  const site = popupSite(screens, (_at, clicked) => (clicked === "#next" ? "password" : clicked === "#sign-in" ? "closed" : undefined));
  // As the host reads a library with a pop-up's own look: the pop-up while it shows, beside its opener.
  const observe = Effect.map(site.observe, (opener): ObservedState => {
    const shown = screens[site.pop.screen as keyof typeof screens] as Screen | undefined;
    if (shown === undefined) return opener;
    const boxes = shown.boxes.map((box) => ({ frame: accounts, kind: box.kind }));
    const fingerprint: StateFingerprint = { top: accounts, popup: true, boxes, submit: true };
    return {
      fingerprint: withOpenerLook(fingerprint, opener.fingerprint),
      boxes: boxes.map((box) => ({ ...box, empty: true, submit: true })),
      texts: [],
      opener,
    };
  });
  const ended = await replay({ ...site, observe }, library);
  expect(ended).toMatchObject({ outcome: "signed_in", alreadySignedIn: false, visited: library.states.map((state) => state.key) });
  expect(site.fills).toEqual(["email", "password"]);
  expect(site.clicks).toEqual(["#next", "#sign-in"]);
});

it("presses in place a pop-up screen that only presses, once the typed one before it went from the pop-up", async () => {
  const keepSignedIn: Screen = { path: "/keep", boxes: [], buttons: ["#keep"] };
  const library = withStepUp(
    signInStatesOf({}, []),
    [
      { fingerprint: popupLibrary.states[0]?.fingerprint as StateFingerprint, step: popupLibrary.states[0]?.step as AutofillRecipeStep },
      {
        fingerprint: popupLibrary.states[0]?.fingerprint as StateFingerprint,
        step: { page: `${accounts}/keep`, fields: [], submit: "#keep", popup } as AutofillRecipeStep,
      },
    ],
    { selector: "#account" },
  );
  const site = popupSite({ first: popupEmail, keep: keepSignedIn }, (_at, clicked) =>
    clicked === "#next" ? "keep" : clicked === "#keep" ? "closed" : undefined,
  );
  const ended = await replay(site, library, { inPlace: true });
  expect(ended).toMatchObject({ outcome: "signed_in", visited: library.states.map((state) => state.key) });
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual(["#next", "#keep"]);
});

it("signs in through pop-up states in the main tab when no pop-up opens and their controls show there, by a marker only", async () => {
  const inTab = { popup: { opener: "primary", origin } } as const;
  const rejected = { rejectedMarkers: [{ selector: "#wrong", slot: "password" }] };
  const library = libraryOf([
    { fingerprint: { ...arrival(emailScreen), popup: true }, step: stepAt("/sign-in", [email], "#continue", inTab) },
    { fingerprint: { ...arrival(passwordScreen), popup: true }, step: stepAt("/password", [password], "#go", { ...inTab, ...rejected }) },
  ]);
  // The login page shows the form in its main tab: no pop-up ever opens.
  const missing: AutofillRefusal = { outcome: "refused", reason: "popup_missing", target: "popup" };
  const inPopup = (step: { readonly popup?: unknown }) => step.popup !== undefined;
  // A pop-up that hands its sign-in back to the page that opened it ends on a page that can't tell.
  const handedBack: Screen = { path: "/done", boxes: [], texts: ["you may close this window"] };
  const wrong: Screen = { ...passwordScreen, errors: ["#wrong"], texts: ["that password is not right"] };
  const screens = { start: emailScreen, password: passwordScreen, handed_back: handedBack, wrong };
  const ends = [
    ["home", { outcome: "signed_in" }],
    ["handed_back", { outcome: "unclear", reason: "unknown_state" }],
    ["wrong", { outcome: "unclear", reason: "password_rejected" }],
  ] as const;
  for (const [after, end] of ends) {
    const site = scriptedSite(screens, (_at, clicked) =>
      clicked === "#continue" ? "password" : clicked === "#go" ? after : undefined,
    );
    const hooks: AutofillHooks<TestFailure> = {
      ...site.hooks,
      confirmCantTell: () => Effect.void,
      inspect: (step) => (inPopup(step) ? Effect.succeed(missing) : site.hooks.inspect(step)),
      fill: (asked) => (inPopup(asked.step) ? Effect.succeed(missing) : site.hooks.fill(asked)),
      // A marker looked for in a pop-up never shows, as none is open.
      markerVisible: (selector, page, popup) =>
        (popup === undefined ? site.hooks.markerVisible?.(selector, page) : undefined) ?? Effect.succeed(false),
    };
    const events: Readonly<Record<string, unknown>>[] = [];
    const ended = await replay({ ...site, hooks }, library, { events });
    expect(ended).toMatchObject({ ...end, visited: library.states.map((state) => state.key) });
    expect(events).toContainEqual({ stage: "state", state: library.states[0]?.key, reason: "own_controls" });
    expect(site.fills).toEqual(["email", "password"]);
    expect(site.clicks).toEqual(["#continue", "#go"]);
  }
});

// The main tab shows at `/sign-in` a pop-up's first screen recorded at `recordedAt`, while no pop-up
// opens; other logins' sign-ins beside.
const popupInMainTab = (
  passwordOrigin: string,
  recordedAt: string,
  ...others: (readonly { readonly fingerprint: StateFingerprint; readonly step: AutofillRecipeStep }[])[]
) => {
  const library = libraryOf(
    [
      { fingerprint: { ...arrival(emailScreen), popup: true }, step: stepAt(recordedAt, [email], "#continue", { popup: { opener: "primary", origin } }) },
      {
        fingerprint: { ...arrival(passwordScreen), popup: true },
        step: stepAt("/password", [password], "#go", { popup: { opener: "primary", origin: passwordOrigin } }),
      },
    ],
    ...others,
  );
  const missing: AutofillRefusal = { outcome: "refused", reason: "popup_missing", target: "popup" };
  const site = scriptedSite({ start: emailScreen, password: passwordScreen }, (_at, clicked) =>
    clicked === "#continue" ? "password" : clicked === "#go" ? "home" : undefined,
  );
  const inPopup = (step: { readonly popup?: unknown }) => step.popup !== undefined;
  const hooks: AutofillHooks<TestFailure> = {
    ...site.hooks,
    inspect: (step) => (inPopup(step) ? Effect.succeed(missing) : site.hooks.inspect(step)),
    fill: (asked) => (inPopup(asked.step) ? Effect.succeed(missing) : site.hooks.fill(asked)),
  };
  return { library, site: { ...site, hooks }, fills: site.fills };
};

it("moves no pop-up state to the main tab in a value-free replay off the state's recorded page, typing nothing", async () => {
  const { library, site, fills } = popupInMainTab(origin, "/popup/sign-in");
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await replay(site, library, { valueFree: true, events });
  expect(ended).toMatchObject({ outcome: "unsent", reason: "unknown_state", visited: [] });
  expect(events).toContainEqual(
    expect.objectContaining({ stage: "states_unmatched", failedChecks: expect.arrayContaining(["route"]) }),
  );
  expect(fills).toEqual([]);
});

it("moves no pop-up state to the main tab while one its sign-in goes on to would stay in a pop-up on another origin", async () => {
  const other = "https://login.example.test";
  const half = popupInMainTab(other, "/sign-in");
  expect(await replay(half.site, half.library)).toMatchObject({ outcome: "unsent", reason: "unknown_state", visited: [] });
  expect(half.fills).toEqual([]);
  // Another login's pop-up on another origin, which this sign-in never goes on to, keeps nothing from moving.
  const sso = { fingerprint: { ...arrival(combined), popup: true as const }, step: stepAt("/", [email, password], "#continue", { popup: { opener: "primary", origin: other } }) };
  const whole = popupInMainTab(origin, "/sign-in", [sso]);
  expect(await replay(whole.site, whole.library)).toMatchObject({ outcome: "signed_in" });
  expect(whole.fills).toEqual(["email", "password"]);
});

it("moves pop-up states to the main tab in a value-free replay at the state's recorded page, stopping there for the login", async () => {
  const { library, site, fills } = popupInMainTab(origin, "/sign-in");
  expect(await replay(site, library, { valueFree: true })).toMatchObject({ outcome: "unsent", reason: "values_needed", visited: [library.states[0]?.key] });
  expect(fills).toEqual([]);
});

// A known state's controls, a hand-off, a page drawn in phases and a value-free check get the waits
// a recipe screen's wait gives them.

it("waits for a box the page enables late, or could not read once, before typing it", async () => {
  const library = libraryOf([{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }]);
  for (const [reason, times] of [["not_editable", 3], ["page_unavailable", 1]] as const) {
    const site = scriptedSite({ start: combined }, () => "home");
    let refusals = times;
    // Once the email is typed, the password box is refused a while, as a form enables it late.
    const lateBox: AutofillHooks<TestFailure>["inspect"] = (step) =>
      step.fields.some((field) => field.selector === "#password") && site.site.typed.has("#email") && refusals > 0
        ? Effect.sync((): AutofillRefusal => {
            refusals -= 1;
            return { outcome: "refused", reason, target: 0 };
          })
        : site.hooks.inspect(step);
    expect(await replay({ ...site, hooks: { ...site.hooks, inspect: lateBox } }, library)).toMatchObject({ outcome: "signed_in" });
    expect(site.fills).toEqual(["email", "password"]);
  }
});

it("presses again a button the page kept disabled in a state that typed nothing, until the step wait", async () => {
  const notice: Screen = { path: "/notice", boxes: [], buttons: ["#go-on"], texts: ["one more thing"] };
  const library = libraryOf([{ fingerprint: arrival(notice), step: stepAt("/notice", [], "#go-on") }]);
  const disabledFor = async (times: number) => {
    const site = scriptedSite({ start: notice }, () => "home");
    let disabled = times;
    const fill: AutofillHooks<TestFailure>["fill"] = (request) =>
      disabled > 0
        ? Effect.sync((): AutofillStepReport => {
            disabled -= 1;
            return { outcome: "filled", fields: [], submit: "stayed_disabled", url: `${origin}/notice` };
          })
        : site.hooks.fill(request);
    return { ended: await replay({ ...site, hooks: { ...site.hooks, fill } }, library), site, left: () => disabled };
  };
  const enabled = await disabledFor(2);
  expect(enabled.ended).toMatchObject({ outcome: "signed_in" });
  expect(enabled.site.clicks).toEqual(["#go-on"]);
  // A button that never enables ends the sign-in at the step wait, as before.
  const never = await disabledFor(Number.POSITIVE_INFINITY);
  expect(never.ended).toMatchObject({ outcome: "unsent", reason: "submit_stayed_disabled" });
  expect(never.site.clicks).toEqual([]);
});

it("waits out a page of boxes no state knows, as one drawing in phases, until the step wait", async () => {
  const drawing: Screen = { path: "/password", boxes: [{ selector: "#zip", kind: "zip" }], texts: ["one moment"] };
  let shownAt: number | undefined;
  const phased = (looks: number) => {
    shownAt ??= looks;
    return looks - shownAt < 30 ? drawing : passwordScreen;
  };
  const site = scriptedSite({ start: emailScreen, password: phased }, (_at, clicked) =>
    clicked === "#continue" ? "password" : "home",
  );
  expect(await replay(site, twoStates)).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(site.fills).toEqual(["email", "password"]);
  // A page that stays so still ends as a state no one knows.
  const stays = () => scriptedSite({ start: emailScreen, drawing }, (_at, clicked) => (clicked === "#continue" ? "drawing" : "home"));
  expect(await replay(stays(), twoStates)).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  // The host looks for a challenge there once it settled and again at the step wait's end.
  const looked = stays();
  const { looks, challenge } = lookingAt(looked, "none", "none");
  const { ended, endedAt, events } = await replayOnClock(looked, twoStates, challenge);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(endedAt).toBeGreaterThanOrEqual(30_000);
  expect(lookEvents(events).map((event) => event.look)).toEqual(["early", "deadline"]);
  expect(looks).toHaveLength(2);
});

it("holds a form a value-free check found until it stayed shown, as a signed-in page may show one a moment", async () => {
  // The site sends a signed-in browser on from its login form a moment after it drew it.
  let drawnAt: number | undefined;
  const passing = (looks: number) => {
    drawnAt ??= looks;
    if (looks - drawnAt > 10) site.site.screen = "home";
    return emailScreen;
  };
  const site = scriptedSite({ start: passing }, () => undefined);
  expect(await replay(site, twoStates, { valueFree: true, stepWaitMs: 5_000 })).toMatchObject({
    outcome: "signed_in",
    alreadySignedIn: true,
  });
  // A form that stays shown still stops for the login's values.
  const stays = scriptedSite({ start: emailScreen }, () => undefined);
  expect(await replay(stays, twoStates, { valueFree: true, stepWaitMs: 5_000 })).toMatchObject({
    outcome: "unsent",
    reason: "values_needed",
  });
});

it("ends a value-free check on a login entry that settled with no state, marker or password box, as one that can't tell", async () => {
  const picker: Screen = { path: "/sign-in", boxes: [], buttons: ["#account-one"], texts: ["choose an account"] };
  const site = () => scriptedSite({ start: picker }, () => undefined);
  const check = site();
  const hooks = { ...check.hooks, confirmCantTell: () => Effect.void };
  expect(await replay({ ...check, hooks }, twoStates, { valueFree: true })).toMatchObject({
    outcome: "signed_in",
    alreadySignedIn: true,
    cantTell: true,
  });
  expect(check.clicks).toEqual([]);
  // A sign-in with the login's values still needs a known state there.
  const signIn = site();
  expect(await replay({ ...signIn, hooks: { ...signIn.hooks, confirmCantTell: () => Effect.void } }, twoStates)).toMatchObject({
    outcome: "unsent",
    reason: "unknown_state",
  });
});

it("takes no page that settled for a hand-off, whether or not the hand-off is the login's next state", async () => {
  // An identifier screen leads one login to its password and another to a provider's hand-off.
  const provider: Screen = { path: "/sso", boxes: [{ selector: "#user", kind: "identifier" }], buttons: ["#next"] };
  const identifier = { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") };
  const typesPassword = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const handOff = { fingerprint: arrival(provider), step: stepAt("/sso", [], undefined, { approval: "handoff" }) };
  const library = libraryOf([identifier, typesPassword], [identifier, handOff]);
  const loading: Screen = { path: "/sign-in", boxes: [], texts: ["loading"] };
  // After Continue, the page shows no box for 4 seconds, then the password screen.
  const site = () =>
    scriptedSite({ start: emailScreen, loading, password: passwordScreen }, (_at, clicked) =>
      clicked === "#continue" ? "loading" : "home",
    );
  const drawn = (shown: ReturnType<typeof scriptedSite>) =>
    Effect.gen(function* () {
      while (shown.site.screen !== "loading") yield* Effect.sleep(Duration.millis(50));
      yield* Effect.sleep(Duration.seconds(4));
      shown.site.screen = "password";
    });
  for (const choices of [undefined, { states: [identifier, typesPassword].map(keyOf) }]) {
    const own = site();
    const { ended } = await replayOnClock(own, library, undefined, drawn(own), true, false, { choices });
    expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
    expect(own.fills).toEqual(["email", "password"]);
  }
  // Nor a login whose route names the hand-off next: a hand-off has no control of its own.
  const handed = site();
  const { ended } = await replayOnClock(handed, library, undefined, Effect.void, true, false, {
    choices: { states: [identifier, handOff].map(keyOf) },
  });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
});

it("never takes a settled page for a hand-off the login's route doesn't name next", async () => {
  const provider: Screen = { path: "/sso", boxes: [{ selector: "#user", kind: "identifier" }], buttons: ["#next"] };
  const identifier = { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") };
  const handOff = { fingerprint: arrival(provider), step: stepAt("/sso", [], undefined, { approval: "handoff" }) };
  // One login signed in right after its email, another through a provider's hand-off; this one's
  // landing page shows no marker for 15 seconds.
  const landing: Screen = { path: "/welcome", boxes: [], texts: ["loading your account"] };
  const signsIn = scriptedSite({ start: emailScreen, landing }, (_at, clicked) => (clicked === "#continue" ? "landing" : undefined));
  const drawn = Effect.gen(function* () {
    while (signsIn.site.screen !== "landing") yield* Effect.sleep(Duration.millis(50));
    yield* Effect.sleep(Duration.seconds(15));
    signsIn.site.screen = "home";
  });
  const { ended, endedAt } = await replayOnClock(signsIn, libraryOf([identifier], [identifier, handOff]), undefined, drawn, true, false, {
    choices: { states: [keyOf(identifier)] },
  });
  expect(ended).toMatchObject({ outcome: "signed_in" });
  expect(endedAt).toBeGreaterThanOrEqual(15_000);
  // With no route, a library that learned only a hand-off after the email never takes a password
  // page for it: it is a state no one knows, for a repair to learn.
  const typesPassword = scriptedSite({ start: emailScreen, password: passwordScreen }, (_at, clicked) =>
    clicked === "#continue" ? "password" : undefined,
  );
  const unknown = await replay(typesPassword, libraryOf([identifier, handOff]), { handOff: () => undefined });
  expect(unknown).toMatchObject({ reason: "unknown_state" });
  expect(unknown.asked).toEqual([]);
});

it("signs in at once on a page with a box no state knows where the marker's full check passes", async () => {
  // The account page shows a box of its own, and only the full check, which opens the account
  // page, sees the marker.
  const account: Screen = { path: "/account", boxes: [{ selector: "#zip", kind: "zip" }], texts: ["your account"] };
  const site = scriptedSite({ start: emailScreen, password: passwordScreen, home: account }, toPassword);
  const check: AutofillHooks<TestFailure>["check"] = () =>
    Effect.sync(() => ({ signedIn: false, failed: "indicator_not_visible", url: `${origin}/account` }));
  const { timedSite, at } = timed({ ...site, hooks: { ...site.hooks, check } });
  const { ended, endedAt } = await replayOnClock(timedSite, twoStates);
  expect(ended).toMatchObject({ outcome: "signed_in", loginProved: true });
  expect(endedAt - (at.get("#go") ?? 0)).toBeLessThan(2_000);
});

it("never takes by its own controls a method choice whose control the press just made still shows, so the site sends no second code", async () => {
  // The page after the press that has a code sent rewords itself and keeps that control to send
  // again; another sign-in's method choice, of another look, names that same control.
  const sendPage: Screen = { path: "/send", boxes: [], buttons: ["#send"], texts: ["we will text you a code"], labels: ["~ ~"] };
  const choosePage: Screen = { ...sendPage, buttons: ["#send", "#call"], texts: ["choose how to get your code"], labels: ["~ ~", "~ ~"] };
  const resend: Screen = { ...sendPage, texts: ["code sent. did not get it?"] };
  const send = { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#send") };
  const methods = [{ method: "sms", selector: "#send" }, { method: "call", selector: "#call" }] as const;
  const choose = { fingerprint: arrival(choosePage), step: stepAt("/send", [], "#send", { methods }) };
  const verify = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const library = libraryOf([emailState, send, verify], [emailState, choose, verify]);
  const route = library.states.filter((state) => state.step.methods === undefined).map((state) => state.key);
  for (const choices of [{ states: route }, undefined]) {
    let sends = 0;
    const site = scriptedSite({ start: emailScreen, send: sendPage, resend }, (_at, clicked) =>
      clicked === "#continue" ? "send" : clicked === "#send" ? (++sends, "resend") : undefined,
    );
    const ended = await replay(site, library, { hostMethod: "sms", ...(choices === undefined ? {} : { choices }) });
    expect(ended).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
    expect(site.clicks).toEqual(["#continue", "#send"]);
    expect(sends).toBe(1);
  }
});

it("never takes by its own controls another login's state of a look the login's own route holds, though its own may not be taken there", async () => {
  // The login's own press, which may have a code sent, was renamed; another login's press of that
  // look goes to a password.
  const recorded: Screen = { path: "/next", boxes: [], buttons: ["#send-code", "#use-password"], texts: ["how do you want to sign in"], labels: ["~ ~", "~ ~"] };
  const own = { fingerprint: arrival(recorded), step: stepAt("/next", [], "#send-code") };
  const other = { fingerprint: arrival(recorded), step: stepAt("/next", [], "#use-password") };
  const verify = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const typed = { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") };
  const library = libraryOf([emailState, own, verify], [emailState, other, typed]);
  const route = [emailState, own, verify].map(
    (state) => library.states.find((known) => known.step.page === state.step.page && known.step.submit === state.step.submit)?.key ?? "",
  );
  const site = scriptedSite({ start: emailScreen, next: { ...recorded, buttons: ["#send-sms", "#use-password"] }, password: passwordScreen }, (_at, clicked) =>
    clicked === "#continue" ? "next" : clicked === "#use-password" ? "password" : clicked === "#go" ? "home" : undefined,
  );
  expect(await replay(site, library, { choices: { states: route } })).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(site.clicks).toEqual(["#continue"]);
  expect(site.fills).toEqual(["email"]);
});

it("asks for another code where the site refused one, though another sign-in's code state has the code box, and ends where it says the account is locked", async () => {
  const sent = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const called = { fingerprint: arrival(codeScreen, "we called you"), step: stepAt("/verify", [code], "#verify") };
  const library = libraryOf([emailState, sent], [called]);
  const refused: Screen = { ...codeScreen, texts: ["that code did not work"] };
  for (const siteAnswer of [undefined, "locked" as const]) {
    let verifies = 0;
    const site = scriptedSite({ start: emailScreen, code: codeScreen, refused }, (_at, clicked) =>
      clicked === "#continue" ? "code" : clicked === "#verify" ? (++verifies === 1 ? "refused" : "home") : undefined,
    );
    const ended = await replay(site, library, { stepWaitMs: 1_500, ...(siteAnswer === undefined ? {} : { siteAnswer }) });
    if (siteAnswer === undefined) {
      expect(ended).toMatchObject({ outcome: "signed_in" });
      expect(ended.asked).toEqual(["code", "code"]);
    } else expect(ended).toMatchObject({ outcome: "unclear", reason: "account_locked" });
  }
});

it("never takes by its own controls a method choice whose pick may have the site send again after a press that may have sent", async () => {
  // The page after the press that has a link sent shows a resend control that another sign-in's
  // method choice, of another look, names for its text.
  const sendPage: Screen = { path: "/send", boxes: [], buttons: ["#send"], texts: ["we will email you a link"], labels: ["~ ~"] };
  const choosePage: Screen = { ...sendPage, buttons: ["#resend", "#call"], texts: ["choose how to get your link"], labels: ["~ ~", "~ ~"] };
  const sentPage: Screen = { ...sendPage, buttons: ["#resend"], texts: ["check your email"], labels: ["~"] };
  const methods = [{ method: "sms", selector: "#resend" }, { method: "call", selector: "#call" }] as const;
  const choose = { fingerprint: arrival(choosePage), step: stepAt("/send", [], "#resend", { methods }) };
  const verify = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const library = libraryOf([emailState, { fingerprint: arrival(sendPage), step: stepAt("/send", [], "#send") }, verify], [emailState, choose, verify]);
  const route = library.states.filter((state) => state.step.methods === undefined).map((state) => state.key);
  let sends = 0;
  const site = scriptedSite({ start: emailScreen, send: sendPage, sent: sentPage }, (_at, clicked) =>
    clicked === "#continue" ? "send" : clicked === "#send" || clicked === "#resend" ? (++sends, "sent") : undefined,
  );
  expect(await replay(site, library, { hostMethod: "sms", choices: { states: route } })).toMatchObject({ outcome: "unclear", reason: "unknown_state" });
  expect(site.clicks).toEqual(["#continue", "#send"]);
  expect(sends).toBe(1);
});

it("takes by its own controls a reworded page with no box after the password, though the login's own route opens on a page with no box", async () => {
  const stay: Screen = { path: "/stay", boxes: [], buttons: ["#yes", "#no"], texts: ["stay signed in"], labels: ["~", "~ now"] };
  const stayState = { fingerprint: arrival(stay), step: stepAt("/stay", [], "#yes") };
  const next: Readonly<Record<string, string>> = { "#log-in": "email", "#continue": "password", "#go": "stay", "#yes": "home" };
  // The login's route opens on the storefront; a later sign-in learned the stay page after the password.
  const library = libraryOf([storefrontState, typedEmail, typedPassword], [typedPassword, stayState]);
  const route = [storefrontState, typedEmail, typedPassword].map(
    (state) => library.states.find((known) => known.step.page === state.step.page && known.step.submit === state.step.submit)?.key ?? "",
  );
  const site = scriptedSite(
    { start: storefront, email: emailScreen, password: passwordScreen, stay: { ...stay, texts: ["stay signed in on this browser"] } },
    (_at, clicked) => next[clicked],
  );
  expect(await replay(site, library, { choices: { states: route } })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#log-in", "#continue", "#go", "#yes"]);
});

it("takes by its own controls a reworded page with no box another sign-in learned, though the login's own route holds another such page next", async () => {
  const stay: Screen = { path: "/stay", boxes: [], buttons: ["#yes", "#no"], texts: ["stay signed in"], labels: ["~", "~ now"] };
  const phone: Screen = { path: "/stay", boxes: [], buttons: ["#skip", "#add"], texts: ["add a phone number"], labels: ["~", "~ ~"] };
  const stayState = { fingerprint: arrival(stay), step: stepAt("/stay", [], "#yes") };
  const next: Readonly<Record<string, string>> = { "#continue": "password", "#go": "phone", "#skip": "home" };
  // The login's route goes on to its own stay page; another sign-in learned a phone page there.
  const library = libraryOf([typedEmail, typedPassword, stayState], [typedPassword, { fingerprint: arrival(phone), step: stepAt("/stay", [], "#skip") }]);
  const route = [typedEmail, typedPassword, stayState].map(
    (state) => library.states.find((known) => known.step.page === state.step.page && known.step.submit === state.step.submit)?.key ?? "",
  );
  const site = scriptedSite(
    { start: emailScreen, password: passwordScreen, phone: { ...phone, texts: ["add a phone number to your account"] } },
    (_at, clicked) => next[clicked],
  );
  expect(await replay(site, library, { choices: { states: route } })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#go", "#skip"]);
});

it("takes by its methods' controls a method choice of its words that offers fewer methods, where another login's identifier led straight to a code", async () => {
  const offered: Screen = { path: "/method", boxes: [], buttons: ["#text-me", "#call-me"], texts: ["~ it's you"], labels: ["~ me", "~ me"] };
  const methods = [
    { method: "sms" as const, selector: "#text-me" },
    { method: "call" as const, selector: "#call-me" },
  ];
  const identifier = { fingerprint: arrival(emailScreen), step: stepAt("/sign-in", [email], "#continue") };
  const verify = { fingerprint: arrival(codeScreen), step: stepAt("/verify", [code], "#verify") };
  const library = libraryOf([identifier, verify], [identifier, { fingerprint: arrival(offered), step: stepAt("/method", [], "#text-me", { methods }) }, verify]);
  const site = scriptedSite({ start: emailScreen, method: { ...offered, buttons: ["#text-me"], labels: ["~ me"] }, code: codeScreen }, (at, clicked) =>
    at === "start" ? "method" : clicked === "#text-me" ? "code" : "home",
  );
  expect(await replay(site, library, { hostMethod: "sms" })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#continue", "#text-me", "#verify"]);
});

/**
 * A page that shows an identifier box alone and draws its button once something is typed, `late`
 * reads after that: `#continue`, or `button`. The site goes on to the password only from its button
 * or Enter. Its library holds the box as recorded with no submit, then, unless `known` is false,
 * with `#continue`, then the password. `controls` is how many submits the box's form shows once
 * drawn, `resubmit` false a host with no click again, and `start` changes what the page shows.
 * The host tells whether the page sent what was typed itself (`sent`).
 */
const drawsButton = (
  options: {
    readonly late?: number;
    readonly button?: string;
    readonly buttonGone?: () => boolean;
    readonly known?: boolean;
    readonly controls?: number;
    readonly resubmit?: boolean;
    /** What the host says of other fields that hold a value; `unread` a host that says nothing. */
    readonly otherFilled?: boolean | "unread";
    /** Whether one of those is a password box, which a host may leave out. */
    readonly otherPassword?: boolean;
    /** Whether the host finds a request of the page's own that carried a typed value. */
    readonly sent?: (value: string) => Effect.Effect<boolean, Error>;
    readonly start?: (typed: boolean) => Partial<Screen>;
    readonly more?: readonly { readonly fingerprint: StateFingerprint; readonly step: AutofillRecipeStep }[];
    readonly next?: (screen: string, clicked: string) => string | undefined;
    readonly screens?: Readonly<Record<string, Screen>>;
  } = {},
) => {
  const button = options.button ?? "#continue";
  let typedAt: number | undefined;
  const typed = () => scripted.site.typed.has("#email");
  const drawn = (): boolean => {
    if (!typed() || options.buttonGone?.() === true) return false;
    typedAt ??= scripted.site.looks;
    return scripted.site.looks - typedAt >= (options.late ?? 0);
  };
  const bare: Screen = { path: "/sign-in", boxes: [{ selector: "#email", kind: "identifier", takes: "email" }], buttons: [] };
  const scripted: ReturnType<typeof scriptedSite> = scriptedSite(
    {
      start: () => ({ ...bare, ...(drawn() ? { buttons: [button] } : {}), ...options.start?.(typed()) }),
      password: passwordScreen,
      ...options.screens,
    },
    options.next ??
      ((_at, clicked) => (clicked === button || clicked === "Enter" ? "password" : clicked === "#go" ? "home" : undefined)),
    { resubmit: options.resubmit !== false },
  );
  const inspect: typeof scripted.hooks.inspect = (step) =>
    Effect.map(scripted.hooks.inspect(step), (found) =>
      "outcome" in found || step.submitKey === undefined
        ? found
        : {
            ...found,
            screen: {
              ...found.screen,
              submitKey: {
                key: "Enter" as const,
                field: 0,
                submitControls: drawn() ? (options.controls ?? 1) : 0,
                ...(options.otherFilled === "unread" ? {} : { otherFilled: options.otherFilled === true }),
                ...(options.otherPassword === undefined ? {} : { otherPassword: options.otherPassword }),
              },
            },
          },
    );
  const observe = Effect.map(scripted.observe, (read) =>
    scripted.site.screen !== "start"
      ? read
      : {
          ...read,
          fingerprint: { ...read.fingerprint, submit: read.fingerprint.boxes.length > 0 && drawn() },
          boxes: read.boxes.map((box) => ({ ...box, submit: drawn() })),
        },
  );
  const alone = { ...arrival(bare), submit: false };
  const library = libraryOf(
    [
      { fingerprint: alone, step: stepAt("/sign-in", [email]) },
      ...(options.known === false ? [] : [{ fingerprint: { ...alone, submit: true }, step: stepAt("/sign-in", [email], "#continue") }]),
      { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    ],
    ...(options.more === undefined ? [] : [options.more]),
  );
  const codeSent: NonNullable<typeof scripted.hooks.codeSent> = ({ code: value }) => options.sent?.(value) ?? Effect.succeed(false);
  return { site: { ...scripted, hooks: { ...scripted.hooks, inspect, codeSent, ...(options.sent === undefined ? {} : { checksCodeSent: true }) }, observe }, library, alone };
};
const skips = (events: readonly Readonly<Record<string, unknown>>[]) =>
  events.filter((event) => event.stage === "key_skipped").map((event) => event.reason);

it("presses the saved button of an identifier box recorded without one too, however late the site draws it", async () => {
  for (const late of [0, 1, 3, 40]) {
    // A form with no way in by Enter: the button drawn after the replay gave Enter up still goes.
    const { site, library } = drawsButton({ late });
    const inspect: typeof site.hooks.inspect = (step) =>
      step.submitKey === undefined
        ? site.hooks.inspect(step)
        : Effect.succeed({ outcome: "refused", reason: "credential_target_refused", target: "submit" });
    const events: Readonly<Record<string, unknown>>[] = [];
    const ended = await replay({ ...site, hooks: { ...site.hooks, inspect } }, library, { events, stepWaitMs: 1_000 });
    expect(ended).toMatchObject({ outcome: "signed_in", visited: library.states.map((state) => state.key) });
    expect(site.fills).toEqual(["email", "password"]);
    expect(site.clicks).toEqual(["#continue", "#go"]);
    expect(events).toContainEqual({ stage: "state", state: library.states[1]?.key, reason: "fuller_state" });
  }
});

it("presses a saved button drawn late on a host that can't press again", async () => {
  const { site, library } = drawsButton({ late: 5, resubmit: false });
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["email", "password"]);
  expect(site.clicks).toEqual(["#continue", "#go"]);
});

it("presses Enter once in an identifier box whose new button no known state has", async () => {
  // The saved button's selector is stale, or the box was never recorded with a button.
  for (const known of [true, false])
    for (const late of [0, 3]) {
      const { site, library } = drawsButton({ late, button: "#renamed", known });
      const events: Readonly<Record<string, unknown>>[] = [];
      expect(await replay(site, library, { events })).toMatchObject({ outcome: "signed_in" });
      expect(site.fills).toEqual(["email", "password"]);
      expect(site.clicks).toEqual(["Enter", "#go"]);
      expect(entered(events)).toBe(1);
    }
});

it("ends an identifier that Enter sent and that came back as a returned screen, with no second press", async () => {
  const { site, library } = drawsButton({ button: "#renamed", next: () => undefined });
  expect(await replay(site, library)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual(["Enter"]);
});

it("never presses after an identifier its page sent itself, which came back", async () => {
  for (const button of ["#continue", "#renamed"]) {
    const { site, library } = drawsButton({ late: 2, button });
    const fill: typeof site.hooks.fill = (call) =>
      Effect.map(site.hooks.fill(call), (report) =>
        report.outcome === "filled" ? { ...report, submit: "page" as const } : report,
      );
    const events: Readonly<Record<string, unknown>>[] = [];
    const ended = await replay({ ...site, hooks: { ...site.hooks, fill } }, library, { events });
    expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual(["page_sent"]);
  }
});

it("presses nothing beside another field that holds a value, and says no press was made", async () => {
  const filledPassword = (typed: boolean): Partial<Screen> =>
    typed
      ? {
          boxes: [
            { selector: "#email", kind: "identifier", takes: "email" },
            { selector: "#password", kind: "password" },
          ],
          filled: ["#password"],
        }
      : {};
  const keptPhone: Partial<Screen> = {
    boxes: [
      { selector: "#email", kind: "identifier", takes: "email" },
      { selector: "#phone", kind: "identifier", takes: "phone" },
    ],
    filled: ["#phone"],
  };
  for (const [options, reason] of [
    // One the browser filled out of sight, which only the host's inspection finds.
    [{ otherFilled: true }, "other_field_filled"],
    // One the site shows filled from the start.
    [{ start: () => keptPhone }, "other_field_filled"],
    // A password box the browser filled as the identifier went in is another page.
    [{ start: filledPassword }, "page_moved"],
  ] as const) {
    const { site, library } = drawsButton({ button: "#renamed", ...options });
    const events: Readonly<Record<string, unknown>>[] = [];
    const ended = await replay(site, library, { events });
    expect(ended.outcome).toBe("unclear");
    expect("reason" in ended ? ended.reason : "").not.toBe("credential_screen_returned");
    expect(site.fills).toEqual(["email"]);
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual([reason]);
    if (reason === "other_field_filled") expect(ended).toMatchObject({ reason: "identifier_not_submitted" });
  }
});

it("presses no Enter while a saved button of the box shows that the replay can't take", async () => {
  // Another recorded form of the page types a password beside the same box, and presses this button.
  const both: Screen = {
    path: "/sign-in",
    boxes: [
      { selector: "#email", kind: "identifier", takes: "email" },
      { selector: "#password", kind: "password" },
    ],
  };
  const { site, library } = drawsButton({
    button: "#sign-in",
    more: [{ fingerprint: arrival(both), step: stepAt("/sign-in", [email, password], "#sign-in") }],
  });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { events })).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual([]);
  expect(skips(events)).toEqual(["saved_button"]);
});

it("presses no second Enter where the host refused the first, once the saved button drawn next goes too", async () => {
  // The host refuses the key before it goes; the saved button then draws, and goes as it is pressed.
  let tries = 0;
  let gone = false;
  const { site, library } = drawsButton({
    button: "#renamed",
    start: () => (tries > 0 && !gone ? { buttons: ["#continue"] } : tries > 0 ? { buttons: [] } : {}),
  });
  const resubmit: NonNullable<typeof site.hooks.resubmit> = ({ step }) =>
    Effect.sync((): AutofillStepReport => {
      if (step.submitKey !== undefined) tries += 1;
      else gone = true;
      return {
        outcome: "filled",
        fields: step.fields.map((field) => ({ slot: field.slot, status: "filled" as const })),
        submit: "refused",
        url: `${origin}/sign-in`,
      };
    });
  const events: Readonly<Record<string, unknown>>[] = [];
  const ended = await replay({ ...site, hooks: { ...site.hooks, resubmit } }, library, { events });
  expect(ended).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(tries).toBe(1);
  expect(gone).toBe(true);
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual([]);
  expect(skips(events)).toEqual(["submit_gone"]);
});

/** A second page that asks for another identifier, recorded with no submit, its form's submits `controls`, and
 * the first page's box kept there out of sight with its value, if `kept`. */
const usernameNext = (controls: number, kept = false) => {
  const user: Screen = {
    path: "/user",
    boxes: [
      { selector: "#user", kind: "identifier", takes: "other" },
      { selector: "#user-email", kind: "identifier", takes: "email" },
    ],
  };
  const fields = [
    { selector: "#user", accepts: ["username" as const] },
    { selector: "#user-email", accepts: ["email" as const] },
  ];
  const { site, library } = drawsButton({
    controls: 0,
    late: 1_000,
    screens: { user },
    more: [{ fingerprint: arrival(user), step: stepAt("/user", fields) }],
    next: (at, clicked) => (clicked !== "Enter" ? undefined : at === "start" ? "user" : "home"),
  });
  const inspect: typeof site.hooks.inspect = (step) =>
    Effect.map(site.hooks.inspect(step), (found) =>
      "outcome" in found || found.screen.submitKey === undefined || site.site.screen === "start"
        ? found
        : { ...found, screen: { ...found.screen, submitKey: {
                ...found.screen.submitKey,
                submitControls: controls,
                ...(kept ? { otherFilled: true, otherPassword: false } : {}),
              },
            },
          },
    );
  return { site: { ...site, hooks: { ...site.hooks, inspect } }, library };
};

it("presses no Enter over a button on a later page once it pressed one, but still one in a form with no button", async () => {
  const over = usernameNext(1);
  const events: Readonly<Record<string, unknown>>[] = [];
  expect((await replay(over.site, over.library, { events })).outcome).toBe("unclear");
  expect(over.site.clicks).toEqual(["Enter"]);
  expect(skips(events)).toEqual(["already_tried"]);
  const bare = usernameNext(0);
  expect(await replay(bare.site, bare.library)).toMatchObject({ outcome: "signed_in" });
  expect(bare.site.clicks).toEqual(["Enter", "Enter"]);
});

it("still presses Enter on a bare password page after the Enter that sent the identifier", async () => {
  const { site } = drawsButton({ button: "#renamed", next: (at, clicked) => (clicked !== "Enter" ? undefined : at === "start" ? "password" : "home") });
  const bare = drawsButton({ known: false }).alone;
  const library = libraryOf([
    { fingerprint: bare, step: stepAt("/sign-in", [email]) },
    { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password]) },
  ]);
  const inspect: typeof site.hooks.inspect = (step) =>
    Effect.map(site.hooks.inspect(step), (found) =>
      "outcome" in found || found.screen.submitKey === undefined || site.site.screen === "start"
        ? found
        : { ...found, screen: { ...found.screen, submitKey: { ...found.screen.submitKey, submitControls: 0 } } },
    );
  expect(await replay({ ...site, hooks: { ...site.hooks, inspect } }, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["Enter", "Enter"]);
});

it("presses Enter over an unknown button after a first fill the page redrew under, which pressed none", async () => {
  const { site, library } = drawsButton({ button: "#renamed" });
  let fills = 0;
  const fill: typeof site.hooks.fill = (call) =>
    fills++ > 0
      ? site.hooks.fill(call)
      : Effect.succeed({ outcome: "refused", reason: "not_found", target: 0 } satisfies AutofillStepReport);
  expect(await replay({ ...site, hooks: { ...site.hooks, fill } }, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["Enter", "#go"]);
});

it("presses no Enter that sends an identifier beside a filled password, with no submit in its form", async () => {
  const { site, library } = drawsButton({ late: 1_000, otherFilled: true, otherPassword: true });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { events })).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(site.clicks).toEqual([]);
  expect(skips(events)).toEqual(["other_field_filled"]);
  // A host whose inspection says nothing of other fields presses as before in a form with no submit.
  const unread = drawsButton({ late: 1_000, otherFilled: "unread" });
  expect(await replay(unread.site, unread.library)).toMatchObject({ outcome: "signed_in" });
  expect(unread.site.clicks).toEqual(["Enter", "#go"]);
});

it("still presses Enter with no submit in the form beside another filled field that is no password", async () => {
  // A box the site hid with its value kept, a captcha's answer, or a hidden box with the page's default.
  const kept: Partial<Screen> = {
    boxes: [
      { selector: "#email", kind: "identifier", takes: "email" },
      { selector: "#phone", kind: "identifier", takes: "phone" },
    ],
    filled: ["#phone"],
  };
  for (const options of [{ otherFilled: true, otherPassword: false }, { otherFilled: true }, { start: () => kept }]) {
    const { site, library } = drawsButton({ late: 1_000, ...options });
    expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual(["Enter", "#go"]);
  }
});

it("still presses Enter on a later page that keeps the box filled before out of sight with its value", async () => {
  const { site, library } = usernameNext(0, true);
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["Enter", "Enter"]);
});

/** The box recorded with the submit `#continue`, which goes, undrawn, once the identifier is typed. */
const submitGone = (options: Parameters<typeof drawsButton>[0] = {}) => {
  const made = drawsButton({ controls: 0, ...options });
  const { inspect } = made.site.hooks;
  const observe = Effect.map(made.site.observe, (read) =>
    made.site.site.screen !== "start"
      ? read
      : { ...read, fingerprint: { ...read.fingerprint, submit: true }, boxes: read.boxes.map((box) => ({ ...box, submit: true })) },
  );
  const start = { ...made.alone, submit: true };
  return {
    site: {
      ...made.site,
      observe,
      hooks: {
        ...made.site.hooks,
        inspect: ((step) =>
          step.submit === "#continue" && made.site.site.typed.has("#email")
            ? Effect.succeed({ outcome: "refused", reason: "not_found", target: "submit" })
            : inspect(step)) satisfies typeof inspect,
      },
    },
    library: libraryOf([
      { fingerprint: start, step: stepAt("/sign-in", [email], "#continue") },
      { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    ]),
  };
};

it("preserves Enter in place of a previously recorded submit that went, except beside a filled password", async () => {
  const start = (typed: boolean): Partial<Screen> => ({ buttons: typed ? [] : ["#continue"] });
  const { site, library } = submitGone({ start, otherFilled: true, otherPassword: true });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { events })).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(site.clicks).toEqual([]);
  expect(skips(events)).toEqual(["other_field_filled"]);
  for (const options of [{}, { otherFilled: true }, { controls: 2 }, { controls: 1, sent: () => Effect.succeed(true) }]) {
    const { site, library } = submitGone({ start, ...options });
    expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
    expect(site.clicks).toEqual(["Enter", "#go"]);
  }
});

it("says an identifier the page sent itself came back, whatever kept Enter from it", async () => {
  for (const [options, reason] of [
    [{ otherFilled: true }, "other_field_filled"],
    [{ controls: 2 }, "several_submits"],
    [{ button: "#go" }, "saved_button"],
    [{ resubmit: false }, "no_press_again"],
  ] as const) {
    const { site, library } = drawsButton({ button: "#renamed", sent: () => Effect.succeed(true), ...options });
    const events: Readonly<Record<string, unknown>>[] = [];
    expect(await replay(site, library, { events })).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual([reason]);
  }
});

it("ends a later identifier nothing sent as not submitted, whatever an earlier page sent", async () => {
  const over = usernameNext(1);
  expect(await replay(over.site, over.library)).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(over.site.clicks).toEqual(["Enter"]);
});

it("presses Enter over a button only where the form shows that one, the host reads the other fields, and no known state's button shows", async () => {
  for (const [options, reason] of [
    [{ controls: 2 }, "several_submits"],
    [{ otherFilled: "unread" }, "fields_unread"],
    // A selector another page's state saved, which this page's button matches too.
    [{ button: "#go" }, "saved_button"],
  ] as const) {
    const { site, library } = drawsButton({ button: "#renamed", ...options });
    const events: Readonly<Record<string, unknown>>[] = [];
    expect(await replay(site, library, { events })).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual([reason]);
  }
});

it("presses no Enter after an identifier the page sent in the background, nor on a host that can't tell", async () => {
  const asked: string[] = [];
  const heard = drawsButton({ button: "#renamed", sent: (value) => Effect.sync(() => (asked.push(value), true)) });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(heard.site, heard.library, { events })).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(asked).toEqual(["owner@example.test"]);
  expect(heard.site.clicks).toEqual([]);
  expect(skips(events)).toEqual(["page_sent"]);
  expect(events.filter(({ stage }) => stage === "page_sent_confirmed")).toEqual([
    { stage: "page_sent_confirmed" },
  ]);
  const failing = drawsButton({ button: "#renamed", sent: () => Effect.fail(new Error("unread")) });
  const none = drawsButton({ button: "#renamed" });
  const { codeSent: _sent, checksCodeSent: _checks, ...deaf } = none.site.hooks;
  for (const [site, library] of [
    [failing.site, failing.library],
    [{ ...none.site, hooks: deaf }, none.library],
  ] as const) {
    const said: Readonly<Record<string, unknown>>[] = [];
    expect(await replay(site, library, { events: said })).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
    expect(site.clicks).toEqual([]);
    expect(skips(said)).toEqual(["no_code_sent_check"]);
    expect(said.some(({ stage }) => stage === "page_sent_confirmed")).toBe(false);
  }
});

it("ends an identifier whose page went on by itself and came back as a returned screen", async () => {
  // Where the host finds the page sent it, or can't tell; else a page that went and came back sent nothing.
  const checking: Screen = { path: "/sign-in", boxes: [], texts: ["checking"] };
  const blank: Screen = { path: "/sign-in", boxes: [] };
  // The page goes on while the replay waits before Enter, or once it gave Enter up, then comes back.
  for (const [sends, reason, pages] of [
    [undefined, "credential_screen_returned", [[checking, 3], [checking, 60], [blank, 3], [blank, 60]]],
    [true, "credential_screen_returned", [[blank, 3]]],
    [false, "identifier_not_submitted", [[blank, 3]]],
  ] as const)
    for (const [between, at] of pages) {
      let typedAt: number | undefined;
      const { site, library } = drawsButton({
        known: false,
        late: 1_000_000,
        otherFilled: true,
        otherPassword: true,
        sent: () => Effect.succeed(sends === true),
        start: (typed) => {
          if (!typed && typedAt === undefined) return {};
          typedAt ??= site.site.looks;
          const since = site.site.looks - typedAt;
          return since >= at && since < at + 5 ? between : {};
        },
      });
      const { codeSent: _sent, checksCodeSent: _checks, ...deaf } = site.hooks;
      const hosted = sends === undefined ? { ...site, hooks: deaf } : site;
      expect(await replay(hosted, library, { stepWaitMs: 600 })).toMatchObject({ outcome: "unclear", reason });
      expect(site.fills).toEqual(["email"]);
      expect(site.clicks).toEqual([]);
    }
});

it("presses the saved button of a box that comes back still filled after a blank, on any host", async () => {
  for (const tells of [true, false])
    for (const [at, reads] of [[1, 5], [3, 5], [1, 1]] as const) {
      let typedAt: number | undefined;
      const { site, library } = drawsButton({
        late: at + reads,
        start: (typed) => {
          if (!typed && typedAt === undefined) return {};
          typedAt ??= site.site.looks;
          const since = site.site.looks - typedAt;
          return since >= at && since < at + reads ? { boxes: [], buttons: [] } : {};
        },
      });
      const { codeSent: _sent, checksCodeSent: _checks, ...deaf } = site.hooks;
      expect(await replay(tells ? site : { ...site, hooks: deaf }, library)).toMatchObject({ outcome: "signed_in" });
      expect(site.fills).toEqual(["email", "password"]);
      expect(site.clicks).toEqual(["#continue", "#go"]);
    }
});

it("presses no late saved button once the page sent the identifier with its box still showing", async () => {
  const { site, library } = drawsButton({ late: 3, sent: () => Effect.succeed(true) });
  expect(await replay(site, library)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(site.clicks).toEqual([]);
});

it("does not press Enter when an unknown button disappears as the page sends the identifier", async () => {
  let sentByPage = false;
  const { site, library } = drawsButton({
    button: "#renamed",
    buttonGone: () => sentByPage,
    sent: () => Effect.succeed(sentByPage),
  });
  const observe = Effect.tap(site.observe, (read) =>
    Effect.sync(() => {
      if (read.boxes.some((box) => !box.empty && box.submit)) sentByPage = true;
    }),
  );
  const ended = await replay({ ...site, observe }, library);
  expect(sentByPage).toBe(true);
  expect(site.clicks).toEqual([]);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
});

it("does not press Enter when a selected late saved button disappears as the page sends the identifier", async () => {
  let sentByPage = false;
  const { site, library } = drawsButton({
    late: 3,
    buttonGone: () => sentByPage,
    sent: () =>
      Effect.sync(() => {
        const sent = sentByPage;
        sentByPage = true;
        return sent;
      }),
  });
  const ended = await replay(site, library);
  expect(sentByPage).toBe(true);
  expect(site.clicks).toEqual([]);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
});

it("does not press a selected late saved button if the page sends while that button still shows", async () => {
  let sentByPage = false;
  const { site, library } = drawsButton({
    late: 3,
    sent: () =>
      Effect.sync(() => {
        const sent = sentByPage;
        sentByPage = true;
        return sent;
      }),
  });
  const ended = await replay(site, library);
  expect(sentByPage).toBe(true);
  expect(site.clicks).toEqual([]);
  expect(ended).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
});

it("still presses Enter in a form with no submit beside another login's saved single sign-on button", async () => {
  const { site, alone } = drawsButton({ late: 1_000, start: () => ({ buttons: ["#sso"] }) });
  const library = libraryOf(
    [
      { fingerprint: alone, step: stepAt("/sign-in", [email]) },
      { fingerprint: arrival(passwordScreen), step: stepAt("/password", [password], "#go") },
    ],
    [{ fingerprint: alone, step: stepAt("/sign-in", [], "#sso") }],
  );
  const states = library.states.filter((known) => known.step.submit !== "#sso").map((known) => known.key);
  expect(await replay(site, library, { choices: { states } })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["Enter", "#go"]);
});

it("keeps Enter after an identifier lookup when the late saved button is not a form submit", async () => {
  const { site, library } = drawsButton({ late: 3, controls: 0, sent: () => Effect.succeed(true) });
  expect(await replay(site, library)).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["Enter", "#go"]);
});

it("presses no saved button on a box that comes back after a blank once the page sent the identifier", async () => {
  let typedAt: number | undefined;
  const { site, library } = drawsButton({
    late: 6,
    sent: () => Effect.succeed(true),
    start: (typed) => {
      if (!typed && typedAt === undefined) return {};
      typedAt ??= site.site.looks;
      const since = site.site.looks - typedAt;
      return since >= 1 && since < 6 ? { boxes: [], buttons: [] } : {};
    },
  });
  expect(await replay(site, library)).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual([]);
});

it("remembers a blank of one read after an identifier is typed, whichever read sees it", async () => {
  const blanked = (at: number, options: Parameters<typeof drawsButton>[0]) => {
    let typedAt: number | undefined;
    const made = drawsButton({
      late: at + 1,
      start: (typed) => {
        if (!typed && typedAt === undefined) return {};
        typedAt ??= made.site.site.looks;
        return made.site.site.looks - typedAt === at ? { boxes: [], buttons: [] } : {};
      },
      ...options,
    });
    const { codeSent: _sent, checksCodeSent: _checks, ...deaf } = made.site.hooks;
    return { ...made, deaf: { ...made.site, hooks: deaf } };
  };
  for (const at of [1, 2, 3, 4]) {
    const sent = blanked(at, { sent: () => Effect.succeed(true) });
    expect(await replay(sent.site, sent.library, { stepWaitMs: 600 }), `sent, read ${at}`).toMatchObject({
      outcome: "unclear",
      reason: "credential_screen_returned",
    });
    expect(sent.site.fills).toEqual(["email"]);
    expect(sent.site.clicks).toEqual([]);
    const untold = blanked(at, {});
    expect(await replay(untold.deaf, untold.library), `untold, read ${at}`).toMatchObject({ outcome: "signed_in" });
    expect(untold.site.fills).toEqual(["email", "password"]);
    expect(untold.site.clicks).toEqual(["#continue", "#go"]);
    const stuck = blanked(at, { button: "#renamed" });
    expect(await replay(stuck.deaf, stuck.library, { stepWaitMs: 600 }), `stuck, read ${at}`).toMatchObject({
      outcome: "unclear",
      reason: "credential_screen_returned",
    });
    expect(stuck.site.clicks).toEqual([]);
  }
}, 20_000);

it("presses a saved button drawn while the replay waits before Enter, looking for nothing more", async () => {
  const { site, library } = drawsButton({ late: 4 });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { events })).toMatchObject({ outcome: "signed_in" });
  expect(site.fills).toEqual(["email", "password"]);
  expect(site.clicks).toEqual(["#continue", "#go"]);
  expect(skips(events)).toEqual([]);
});

it("presses no Enter in a password or code box whose form shows a button no known state has", async () => {
  for (const [screen, field] of [[passwordScreen, password], [codeScreen, code]] as const) {
    const site = scriptedSite({ start: screen }, () => "home", { resubmit: true });
    const inspect: typeof site.hooks.inspect = (step) =>
      Effect.map(site.hooks.inspect(step), (found) =>
        "outcome" in found || step.submitKey === undefined
          ? found
          : { ...found, screen: { ...found.screen, submitKey: { key: "Enter" as const, field: 0, submitControls: 1 } } },
      );
    const events: Readonly<Record<string, unknown>>[] = [];
    const library = libraryOf([{ fingerprint: arrival(screen), step: stepAt(screen.path, [field]) }]);
    expect((await replay({ ...site, hooks: { ...site.hooks, inspect } }, library, { events })).outcome).toBe("unclear");
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toContain("submit_control");
  }
});

it("presses nothing on an identifier page that shows a recorded error, or whose form turned to another site", async () => {
  const marked = drawsButton({ button: "#renamed", start: (typed) => (typed ? { errors: ["#unknown"] } : {}) });
  const wrong = stepAt("/sign-in", [email], undefined, { rejectedMarkers: [{ selector: "#unknown", slot: "email" }] });
  const library = libraryOf([{ fingerprint: marked.alone, step: wrong }]);
  expect(await replay(marked.site, library)).toMatchObject({ outcome: "unclear", reason: "username_rejected" });
  expect(marked.site.clicks).toEqual([]);
  const turned = drawsButton({ button: "#renamed" });
  const inspect: typeof turned.site.hooks.inspect = (step) =>
    Effect.map(turned.site.hooks.inspect(step), (found) =>
      "outcome" in found || !turned.site.site.typed.has("#email")
        ? found
        : {
            ...found,
            targets: {
              ...found.targets,
              fields: found.targets.fields.map((field) => ({ ...field, actions: ["https://other.example.test/session"] })),
            },
          },
    );
  expect(await replay({ ...turned.site, hooks: { ...turned.site.hooks, inspect } }, turned.library)).toMatchObject({
    outcome: "unclear",
    reason: "credential_target_refused",
  });
  expect(turned.site.clicks).toEqual([]);
});

it("ends an identifier it typed and never pressed as not submitted on a host that can't press again, and says why", async () => {
  const { site, library } = drawsButton({ button: "#renamed", resubmit: false });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay(site, library, { events })).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(site.fills).toEqual(["email"]);
  expect(site.clicks).toEqual([]);
  expect(skips(events)).toEqual(["no_press_again"]);
});

/**
 * A page whose identifier box is recorded with its button, and a page of the same box beside a
 * password box, which holds it, so the box is typed alone. `after` changes what the page shows once
 * the box was typed, by the page reads since then: its `Screen`, whether the box's
 * form shows a `submit`, which it does as recorded, and whether the box comes back `empty`. The host
 * tells whether the page sent what was typed itself (`sent`), or has no such reading (`deaf`) or one
 * it doesn't vouch for (`unflagged`).
 */
const redraws = (
  after: (since: number) => Partial<Screen> & { readonly submit?: boolean; readonly empty?: boolean },
  options: {
    readonly sent?: () => Effect.Effect<boolean, Error>;
    readonly deaf?: boolean;
    readonly unflagged?: boolean;
    readonly step?: object;
    readonly screens?: Readonly<Record<string, Screen>>;
    readonly more?: readonly { readonly fingerprint: StateFingerprint; readonly step: AutofillRecipeStep }[];
    readonly next?: (screen: string, clicked: string) => string | undefined;
  } = {},
) => {
  const { sent, deaf = false } = options;
  let typedAt: number | undefined;
  const now = () => {
    if (typedAt === undefined && !scripted.site.typed.has("#email")) return {};
    typedAt ??= scripted.site.looks;
    const shows = after(scripted.site.looks - typedAt);
    if (shows.empty === true) scripted.site.typed.delete("#email");
    return shows;
  };
  const scripted: ReturnType<typeof scriptedSite> = scriptedSite(
    { start: () => ({ ...emailOnly, ...now() }), ...options.screens },
    options.next ?? ((_at, clicked) => (clicked === "#continue" ? "home" : undefined)),
    { resubmit: true },
  );
  const inspect: typeof scripted.hooks.inspect = (step) =>
    Effect.map(scripted.hooks.inspect(step), (found) =>
      "outcome" in found
        ? found
        : {
            ...found,
            targets: {
              fields: found.targets.fields.map((field) => ({ ...field, topFrame: true as const, empty: field.empty === true })),
              submit: found.targets.submit && { ...found.targets.submit, topFrame: true as const },
            },
          },
    );
  const observe = Effect.suspend(() => {
    const submit = scripted.site.screen !== "start" || now().submit !== false;
    return Effect.map(scripted.observe, (read) => ({
      ...read,
      fingerprint: { ...read.fingerprint, submit: read.fingerprint.boxes.length > 0 && submit },
      boxes: read.boxes.map((box) => ({ ...box, submit })),
    }));
  });
  const library = libraryOf(
    [{ fingerprint: arrival(emailOnly), step: stepAt("/", [email], "#continue", options.step) }],
    [{ fingerprint: arrival(combined), step: stepAt("/", [email, password], "#continue") }],
    ...(options.more === undefined ? [] : [options.more]),
  );
  const { checksCodeSent: _checks, ...hooks } = scripted.hooks;
  return {
    site: {
      ...scripted,
      hooks: { ...hooks, inspect, ...(deaf ? {} : { checksCodeSent: options.unflagged !== true, codeSent: sent ?? (() => Effect.succeed(false)) }) },
      observe,
    },
    library,
  };
};
const blank = { boxes: [], buttons: [] } as const;
const blinks = (since: number) => (since < 3 ? blank : {});
// Long enough that no page is cut off, or read as holding still while it is away, on a slow machine.
const slow = { quietMs: 100, capMs: 5_000 };

it("presses the saved button once after a submit of its page came or went, or its form or button went for a moment", async () => {
  for (const after of [
    () => ({ submit: false }),
    blinks,
    (since: number) => (since < 3 ? { buttons: [], submit: false } : {}),
    // The page redraws once the replay already waits for it to hold still.
    (since: number) => (since >= 2 && since < 5 ? blank : {}),
  ]) {
    const { site, library } = redraws(after);
    const events: Readonly<Record<string, unknown>>[] = [];
    expect(await replay(site, library, { ...slow, events })).toMatchObject({ outcome: "signed_in" });
    expect(site.fills).toEqual(["email"]);
    expect(site.clicks).toEqual(["#continue"]);
    expect(skips(events)).toEqual([]);
  }
});

it("presses nothing after a page moved on a host that can't tell whether it sent the identifier", async () => {
  for (const after of [() => ({ submit: false }), (since: number) => (since < 3 ? { buttons: [], submit: false } : {}), blinks])
    for (const host of [{ deaf: true }, { unflagged: true }, { sent: () => Effect.fail(new Error("unread")) }]) {
      const { site, library } = redraws(after, host);
      const events: Readonly<Record<string, unknown>>[] = [];
      expect(await replay(site, library, { ...slow, events })).toMatchObject({
        outcome: "unclear",
        reason: after === blinks ? "credential_screen_returned" : "identifier_not_submitted",
      });
      expect(site.fills).toEqual(["email"]);
      expect(site.clicks).toEqual([]);
      expect(skips(events)).toEqual(["page_moved"]);
    }
});

it("presses nothing after a page that moved and sent the identifier itself", async () => {
  for (const after of [() => ({ submit: false }), blinks]) {
    const { site, library } = redraws(after, { sent: () => Effect.succeed(true) });
    const events: Readonly<Record<string, unknown>>[] = [];
    expect(await replay(site, library, { ...slow, events })).toMatchObject({ outcome: "unclear", reason: "credential_screen_returned" });
    expect(site.fills).toEqual(["email"]);
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual(["page_sent"]);
  }
});

it("presses nothing and types nothing again on a page whose box or button did not come back, or that never holds still", async () => {
  for (const [after, reason] of [
    [() => blank, undefined],
    [(since: number) => (since < 3 ? blank : { empty: true }), "identifier_not_submitted"],
    [() => ({ buttons: [], submit: false }), "identifier_not_submitted"],
    [(since: number) => ({ submit: since % 2 === 1 }), "identifier_not_submitted"],
  ] as const) {
    const { site, library } = redraws(after);
    const events: Readonly<Record<string, unknown>>[] = [];
    const ended = await replay(site, library, { events });
    expect(ended.outcome).toBe("unclear");
    if (reason !== undefined) expect(ended).toMatchObject({ reason });
    expect(site.fills).toEqual(["email"]);
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual(["page_moved"]);
  }
});

it("presses nothing on the same controls at another address, in another document or in a frame", async () => {
  for (const moved of ["url", "document", "frame"] as const) {
    const { site, library } = redraws(blinks);
    const inspect: typeof site.hooks.inspect = (step) =>
      Effect.map(site.hooks.inspect(step), (found) => {
        if ("outcome" in found || !site.site.typed.has("#email")) return found;
        if (moved === "url") return { ...found, url: `${found.url}?step=reset` };
        if (moved === "document") return { ...found, document: 2 };
        const fields = found.targets.fields.map((field) => ({ ...field, topFrame: undefined }));
        return { ...found, targets: { ...found.targets, fields } };
      });
    const events: Readonly<Record<string, unknown>>[] = [];
    const ended = await replay({ ...site, hooks: { ...site.hooks, inspect } }, library, { ...slow, events });
    expect(ended).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual(["page_moved"]);
  }
});

it("presses nothing after a page moved and waits no longer where the box or the button sat in a frame", async () => {
  // Far past the test's own time, so a wait for the page to hold still fails it.
  const never = { quietMs: 600_000, capMs: 600_000 };
  for (const framed of ["fields", "submit"] as const) {
    const { site, library } = redraws(() => ({ submit: false }));
    const inspect: typeof site.hooks.inspect = (step) =>
      Effect.map(site.hooks.inspect(step), (found) => {
        if ("outcome" in found) return found;
        const { fields, submit } = found.targets;
        return {
          ...found,
          targets:
            framed === "fields"
              ? { submit, fields: fields.map((field) => ({ ...field, topFrame: undefined })) }
              : { fields, submit: submit && { ...submit, topFrame: undefined } },
        };
      });
    const events: Readonly<Record<string, unknown>>[] = [];
    const ended = await replay({ ...site, hooks: { ...site.hooks, inspect } }, library, { ...never, events });
    expect(ended).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
    expect(site.clicks).toEqual([]);
    expect(skips(events)).toEqual(["page_moved"]);
  }
});

it("goes on from a page that moved as soon as it holds still or shows another known state", async () => {
  // Far past the test's own time, so a wait to its end fails it.
  const capMs = 600_000;
  const others = redraws(() => ({ boxes: [{ selector: "#phone", kind: "identifier", takes: "phone" }, { selector: "#pin", kind: "code" }] }));
  expect((await replay(others.site, others.library, { capMs })).outcome).not.toBe("signed_in");
  expect(others.site.fills).toEqual(["email"]);
  expect(others.site.clicks).toEqual([]);
  const offer: Screen = { path: "/", boxes: [], texts: ["stay signed in?"], labels: ["no thanks"], buttons: ["#no-thanks"] };
  const { site, library } = redraws(() => offer, {
    more: [{ fingerprint: arrival(offer), step: stepAt("/", [], "#no-thanks") }],
    next: (_at, clicked) => (clicked === "#no-thanks" ? "home" : undefined),
  });
  expect(await replay(site, library, { capMs })).toMatchObject({ outcome: "signed_in" });
  expect(site.clicks).toEqual(["#no-thanks"]);
});

it("signs in without waiting for a form that went as the page signed in by itself", async () => {
  // Far past the test's own time, so a wait to its end fails it.
  const capMs = 600_000;
  const alone = redraws((since) => {
    if (since >= 3) alone.site.site.screen = "home";
    return blank;
  });
  expect(await replay(alone.site, alone.library, { capMs })).toMatchObject({ outcome: "signed_in" });
  expect(alone.site.clicks).toEqual([]);
});

it("types a fuller known state whole where a page that moved redraws it empty", async () => {
  let emptied = false;
  for (const first of [{ submit: false }, { buttons: [], submit: false }]) {
    emptied = false;
    const { site, library } = redraws((since) => {
      if (since < 3) return first;
      const shows = { ...combined, empty: !emptied };
      emptied = true;
      return shows;
    });
    expect(await replay(site, library, slow)).toMatchObject({ outcome: "signed_in", visited: library.states.map(({ key }) => key) });
    expect(site.fills).toEqual(["email", "email", "password"]);
    expect(site.clicks).toEqual(["#continue"]);
  }
});

it("never presses Enter in place of a saved button that went again right before its press", async () => {
  const { site, library } = redraws(blinks);
  const resubmit: typeof site.hooks.resubmit = ({ step }) =>
    Effect.succeed({
      outcome: "refused",
      reason: "not_found",
      target: step.submit === undefined ? 0 : "submit",
    });
  const events: Readonly<Record<string, unknown>>[] = [];
  expect(await replay({ ...site, hooks: { ...site.hooks, resubmit } }, library, { ...slow, events })).toMatchObject({
    outcome: "unclear",
    reason: "identifier_not_submitted",
  });
  expect(site.clicks).toEqual([]);
  expect(entered(events)).toBe(0);
  expect(skips(events)).toEqual(["submit_gone"]);
});

it("never presses a saved button whose form came back submitting by GET", async () => {
  const { site, library } = redraws(blinks);
  expect(await replay(getOnceTyped(site, "#email"), library, slow)).toMatchObject({ reason: "credential_target_refused" });
  expect(site.clicks).toEqual([]);
});

it("still presses nothing after a page that moved in a state that offers methods, or on a host that can't press again", async () => {
  const methods = { methods: [{ method: "sms", selector: "#continue" }] };
  const offered = redraws(() => ({ submit: false }), { step: methods });
  const events: Readonly<Record<string, unknown>>[] = [];
  await replay(offered.site, offered.library, { events });
  expect(offered.site.clicks).toEqual([]);
  expect(skips(events)).toEqual(["page_moved"]);
  const { site, library } = redraws(() => ({ submit: false }));
  const { resubmit: _resubmit, ...hooks } = site.hooks;
  expect(await replay({ ...site, hooks }, library)).toMatchObject({ outcome: "unclear", reason: "identifier_not_submitted" });
  expect(site.clicks).toEqual([]);
});
