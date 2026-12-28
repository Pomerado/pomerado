import { Effect } from "effect";
import type {
  AutofillInspection,
  AutofillField,
  AutofillMarkersShown,
  AutofillRefusal,
  AutofillScreens,
  AutofillSignedIn,
  AutofillSignedInCheck,
  AutofillSlot,
  AutofillStep,
  AutofillStepReport,
  ExtraSecretSlot,
  IdentifierKind,
  SecretSlot,
} from "../destinations/autofill-step.js";
import {
  type AutofillRecipeStep,
  isSecondFactor,
  recipeStep,
  type RefillSlot,
} from "../destinations/autofill-recipe.js";
import type { ControlIdentity } from "../destinations/autofill-page-code.js";
import type { TypedBox } from "../destinations/autofill-fill.js";
import { recordedRejections } from "./autofill-rejection.js";
import { report, type SignInReportContext } from "./sign-in-telemetry.js";

/**
 * Where a signed-in check of a tool with a workspace relation runs: the origin its account page
 * opens on, and, for `confirm`, the workspace origin its identity verification pins to the login.
 */
export interface SignInCheckAt {
  readonly origin: string;
  readonly workspace?: string;
}

/** The identifiers besides the username a sign-in submitted, which a host may bind to the login. */
export interface SentIdentifiers {
  readonly email?: string;
  readonly phone?: string;
}

/**
 * The page the browser is on, read without moving it: whether its document has parsed, a shape of
 * its DOM that changes as the page renders (its address, element count and text length), and the
 * HTTP status its navigation got, when the browser reports one.
 */
export interface PageState {
  readonly parsed: boolean;
  readonly shape: string;
  readonly status?: number;
}

/**
 * The host's sign-in calls on the browser a sign-in runs on: `inspect` finds a step's controls and
 * judges where they submit, `fill` types the host's values into them and clicks the submit, `check`
 * reads the signed-in marker alone, and `confirm` checks it and verifies the login as the host
 * does. `E` is the host's failure; `V` names a challenge vendor.
 */
export interface AutofillHooks<E = unknown, V extends string = string> {
  readonly inspect: (step: AutofillStep) => Effect.Effect<AutofillRefusal | AutofillInspection, E>;
  readonly fill: (input: {
    readonly step: AutofillStep;
    readonly values: readonly string[];
    readonly inspection: AutofillInspection;
    /** The open sign-in's record of the identifier boxes it typed (core's fill `typedBoxes`). */
    readonly typedBoxes?: TypedBox[];
  }) => Effect.Effect<AutofillStepReport>;
  /**
   * Clicks again the submit of the open sign-in's `blocked` screen, typing nothing, after its
   * `dismiss` when the step names one (`resubmitAutofillStep`). A host without it fills that
   * screen again as any other. A step with a submit key has that key, or its `codeKey`, pressed in
   * its last field, as a replay does once after typing a state whose page was to send itself.
   */
  readonly resubmit?: (input: {
    readonly step: AutofillStep;
    readonly inspection: AutofillInspection;
  }) => Effect.Effect<AutofillStepReport>;
  /** The marker check alone, which verifies nothing: a replay polls it. */
  readonly check: (
    indicator: AutofillSignedIn,
    screens: AutofillScreens,
    challengeScreens?: AutofillScreens,
    at?: SignInCheckAt,
  ) => Effect.Effect<AutofillSignedInCheck>;
  /**
   * Which of `indicators` show on the page now, read in one call, as `check` reads each one's
   * marker (core's `autofillMarkersShown`); undefined where it could not read them. A replay then
   * checks alone only a marker that shows. A host without it has each marker checked alone.
   */
  readonly markersShown?: (
    indicators: readonly AutofillSignedIn[],
    screens: AutofillScreens,
  ) => Effect.Effect<AutofillMarkersShown | undefined>;
  /**
   * The marker check that ends a sign-in: a password field of the sign-in's own `screens` left on
   * the page fails it, as does a recorded code, recovery-code or security-answer control of
   * `challengeScreens` (`screens` when absent) that still shows. A host may verify the identifiers
   * the sign-in sent when the marker holds.
   */
  readonly confirm: (
    indicator: AutofillSignedIn,
    identifiers: SentIdentifiers,
    screens: AutofillScreens,
    challengeScreens?: AutofillScreens,
    at?: SignInCheckAt,
  ) => Effect.Effect<AutofillSignedInCheck, E>;
  /** Opens a page on the sign-in's tab, as a replay starts from the login URL. */
  readonly open: (url: string) => Effect.Effect<void, E>;
  /**
   * Runs `effect`, the opening of a sign-in link the owner pasted (`delivery: "paste"`), with no
   * recording of the browser's screen or requests, since the address holds the link. A host that
   * records neither leaves it out.
   */
  readonly withoutRecording?: <A, E2, R>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, R>;
  /** Reads a recorded error marker without reading a field's value or verifying a login. */
  readonly markerVisible?: (
    selector: string,
    screenPage: string,
    popup?: AutofillStep["popup"],
  ) => Effect.Effect<boolean, E>;
  /**
   * The number a device approval's screen shows for the owner to pick on their device: the trimmed
   * text of the first visible element `selector` names on the screen's page, or undefined. The
   * shared code keeps it only when it is 1 to 3 digits (`approvalNumberOf`). A host without it
   * asks for the approval with no number.
   */
  readonly approvalNumber?: (
    selector: string,
    screenPage: string,
    popup?: AutofillStep["popup"],
  ) => Effect.Effect<string | undefined, E>;
  /**
   * Lets a replay that sent the login cleanly and ended on a page that can't tell, such as an
   * account picker the site shows before the marker, go on signed in. A host may check the
   * identifiers the sign-in used, binding nothing. Absent, such a replay fails its sign-in check.
   */
  readonly confirmCantTell?: (identifiers: SentIdentifiers) => Effect.Effect<void, E>;
  /**
   * Hears each same-site load that failed, as it fails; returns the removal. A host marks with
   * `answersPress: true`, beside its `status` and `origin`, the site's error answer (400 or more)
   * to the request a press itself made, such as the first POST of the page's own that started after
   * the host's click for it. One after a press that has the site send a code tells a replay of
   * screens the site couldn't send it (`code_not_sent`); a host that marks none keeps the replay
   * asking for the code.
   */
  readonly onLoadFailure?: (listener: (failure: unknown) => void) => () => void;
  /**
   * A recorded screen that has not shown, once the page settled without it and at its wait's
   * deadline: the host's look for a challenge on the page and its work on one it confirms there;
   * undefined when none shows.
   */
  readonly challenge?: Effect.Effect<
    { readonly outcome: "cleared" | "failed"; readonly vendor: V } | undefined
  >;
  /**
   * Whether this browser started on a new, empty profile, never a saved one that may already be
   * signed in: only then is a page it shows before any sign-in a signed-out page.
   */
  readonly startedEmpty?: boolean;
  /**
   * Whether this host already signed in on this browser, as a library scope's later run on the
   * browser it reuses: a page off the screens before its password or code went in may then be its
   * landing (`loginUnproved` holds none). A host that reads no page state keeps `startedEmpty` set
   * on such a browser, so its entry page still never ends a check without values.
   */
  readonly signedInBefore?: boolean;
  /**
   * Whether this host's `fill` reads the tab's own requests for a code the page sent itself
   * (`codeSent`). Only then does a replay press its code key in a code box in no form, and Tab
   * after it (`AutofillStep.codeKey`).
   */
  readonly checksCodeSent?: boolean;
  /**
   * Whether the page itself sent `code` from `since` (epoch ms) on, up to now, as the host's own
   * reading of the tab's requests tells, as its fill's `codeSent` does. A replay of states asks it
   * right before each press after typing a code its fill did not see the page send, so a page that
   * sends the code a few seconds after its last digit gets no second send. A host that has it keeps
   * reading the tab's requests from a fill's start until that press. One that fails says no.
   * Before an Enter in an identifier box whose form shows a submit, it asks the same of the
   * identifier it typed, given as `code`: any typed text, matched whole. There, one that fails
   * can't tell, and nothing is pressed.
   */
  readonly codeSent?: (typed: {
    readonly since: number;
    readonly code: string;
  }) => Effect.Effect<boolean, Error>;
  /**
   * The primary tab as it is, read without moving it: whether its document parsed, a shape of
   * its DOM and its navigation's HTTP status, for a check's settling.
   */
  readonly pageState?: () => Effect.Effect<PageState | undefined>;
}

/** The host's masking of the values a sign-in types, and its check of a text for them. */
export interface SecretBroker {
  readonly register: (value: {
    readonly kind: "secret";
    readonly entity: RegisteredEntity;
    readonly value: string;
  }) => Effect.Effect<void, unknown>;
  readonly registeredSecretMatches: (text: string) => Effect.Effect<readonly unknown[], unknown>;
}

/** The entity a value the host asked or computed is registered under, for its placeholder. */
export type RegisteredEntity =
  | "EMAIL"
  | "PHONE"
  | "ACCOUNT_NUMBER"
  | "PRIVATE_IDENTIFIER"
  | "DATE_OF_BIRTH"
  | "ZIP"
  | "RECOVERY_CODE"
  | "ONE_TIME_CODE"
  | "SECURITY_ANSWER"
  /** A sign-in link the owner pasted for the host to open (`delivery: "paste"`). */
  | "SIGN_IN_LINK";

/**
 * A host's record of the security answers it typed from the login's saved answers, which it keeps
 * to flag one the site refused. The shared sign-in code tells it when a screen's values start
 * resolving (`begin`), when that screen's fill starts (`arm`) and returns (`settle`, which fields
 * it reached), and when its values were submitted (`submitted`). A host without saved answers
 * keeps none.
 */
export interface SecurityAnswerFills {
  readonly begin: () => void;
  readonly arm: (step: AutofillStep, values: readonly string[]) => void;
  readonly settle: (step: AutofillStep, filled: readonly boolean[]) => void;
  readonly submitted: () => void;
}

/**
 * One screen of an autofill sign-in as the host ran it, value-free: what a run replays.
 * `submittedBy` is `minter` when the host's click failed and the minter clicked it itself.
 */
interface AutofillRecordedStep {
  readonly popup?: AutofillRecipeStep["popup"];
  readonly approval?: AutofillRecipeStep["approval"];
  /** A device approval's element that shows the number the owner picks on their device. */
  readonly matchSelector?: string;
  /** `paste` for an email-link approval whose link the owner pasted for the host to open. */
  readonly delivery?: AutofillRecipeStep["delivery"];
  readonly rejectedMarkers?: AutofillRecipeStep["rejectedMarkers"];
  /**
   * With each identifier field's accepted, held and sent kinds, never a value, and what named each
   * control when the host inspected it (`identity`), for the signed-in check alone.
   */
  readonly fields: readonly (AutofillField & { readonly identity?: ControlIdentity })[];
  readonly submit?: string;
  /** The key the host pressed in the last field to submit its form, on a form with no submit. */
  readonly submitKey?: AutofillRecipeStep["submitKey"];
  /**
   * A code screen whose page sent the code itself and took its `submit` or `submitKey` away in
   * place before the host pressed it (`closedInPlace`), on a sign-in that keeps that control
   * (`recordsPageSends`): its screens press it only on a host that tells a code the page sent
   * itself (`checksCodeSent`), and only when the page didn't send.
   */
  readonly pageSends?: true;
  readonly submittedBy?: "host" | "minter";
  /**
   * `keyboard` once the host pressed the screen's covered submit from the keyboard, `click_layer`
   * once it clicked through the site's own control over it.
   */
  readonly submitVia?: AutofillRecipeStep["submitVia"];
  /** A two-factor method choice's recorded methods. */
  readonly methods?: AutofillRecipeStep["methods"];
  /** The picked method's `option`, with `submit`, when it was chosen from a native select. */
  readonly option?: string;
  /**
   * The password an earlier screen took that this one asked for again beside a second factor, or
   * the code, on a second code screen.
   */
  readonly refills?: AutofillRecipeStep["refills"];
  /** The covering notice's own control the host clicks on this screen (`AutofillStep.dismiss`). */
  readonly dismiss?: string;
  /** The action with a lasting effect on the account the submit takes (`AutofillStep.choice`). */
  readonly choice?: AutofillRecipeStep["choice"];
  /** The page the step ran on, origin and path only. */
  readonly page: string;
}

/**
 * A screen's popup, how it submits, from the keyboard included, and the covering notice's control
 * it dismisses, which a step rebuilt for that screen keeps.
 */
export const screenSubmit = (
  screen: Pick<AutofillStep, "popup" | "submit" | "submitKey" | "submitVia" | "dismiss">,
) => ({
  ...(screen.popup === undefined ? {} : { popup: screen.popup }),
  ...(screen.submit === undefined ? {} : { submit: screen.submit }),
  ...(screen.submitKey === undefined ? {} : { submitKey: screen.submitKey }),
  ...(screen.submitVia === undefined ? {} : { submitVia: screen.submitVia }),
  ...(screen.dismiss === undefined ? {} : { dismiss: screen.dismiss }),
});

/** A recorded screen as the minter reads it back: without what only the signed-in check uses. */
export const withoutIdentity = (step: AutofillRecordedStep): AutofillRecordedStep => ({
  ...step,
  fields: step.fields.map(({ identity: _identity, ...field }) => field),
});

/**
 * The attempt's open autofill sign-in: the browser hooks it runs on and its steps so far.
 * Read-only looks run between its steps, and its later steps and its `signedIn` spend no further
 * sign-in.
 */
export interface AutofillSignInState<E = unknown, V extends string = string> {
  readonly hooks: AutofillHooks<E, V>;
  /**
   * Each screen as the host ran it, value-free: what a run replays. `submittedBy` is `minter` when
   * the host's click failed and the minter clicked it itself.
   */
  readonly steps: AutofillRecordedStep[];
  /**
   * Values a screen filled that no submit has sent yet, by slot, held in memory only and never
   * logged, until a submit is clicked or the minter goes on (`settleMinterSubmit`).
   */
  readonly filled: Map<AutofillSlot, string>;
  /**
   * Slots filled on a screen whose submit was clicked after the fill, by the host or, after the
   * host's click failed, by the minter once it went on, or whose fill's answer was lost.
   * `signedIn` needs an identifier and a password or code among them.
   */
  readonly submittedSlots: Set<AutofillSlot>;
  /** The identifiers besides the username submitted, which a host may bind to the login. */
  readonly sentIdentifiers: { email?: string; phone?: string; accountNumber?: string };
  /** Set once a screen's host click ran or its fill's answer was lost: it may have sent a value. */
  mayHaveSent?: true;
  /**
   * The screen just filled whose host click another element caught (`blocked`): nothing of it was
   * sent, and its fields still hold what was typed, so the same screen sent again is clicked again
   * without typing (`blockedScreen`). Cleared by the next screen's fill.
   */
  blocked?: AutofillStep | undefined;
  /**
   * The host's record of saved security answers a fill typed, which counts one as sent once its
   * screen's submit was clicked (`submitFilled`).
   */
  readonly securityAnswers?: SecurityAnswerFills;
  /**
   * Whether a code screen that sent itself and took its submit away in place keeps that submit or
   * submit key, marked `pageSends`, rather than losing it (`recordStep`). A core before the one
   * that reads `pageSends` leaves out a state that has it, so a host sets this once every core
   * that replays the screens it records is this one or later, and only when its fill tells a code
   * the page sent itself (`codeSent`, `checksCodeSent`), as the recipe keeps that submit too.
   */
  readonly recordsPageSends?: boolean;
}

export const isIdentifier = (slot: AutofillSlot): slot is IdentifierKind =>
  slot === "username" ||
  slot === "email" ||
  slot === "phone" ||
  slot === "account_number" ||
  slot === "private_identifier";
/**
 * A security answer (`private_answer`): read or asked for each screen that asks one, and never
 * held as filled, so no sign-in counts it toward `signedIn`; only a saved one is tracked as sent,
 * by the host's record of security answers.
 */
const isPrivateAnswer = (slot: AutofillSlot): slot is "private_answer" => slot === "private_answer";
/** The secrets a sign-in fills at most twice (a password or code) or once (any other). */
export type AutofillSecret = Exclude<SecretSlot, "private_answer">;
/** Whether a field's slot is a tracked secret's: the password, a code or an extra secret. */
export const isSecret = (slot: AutofillSlot): slot is AutofillSecret =>
  !isIdentifier(slot) && !isPrivateAnswer(slot);
/** The secrets that prove the login: a sign-in verifies only once a submit sent one. */
export const provesLogin = (slot: AutofillSlot) => slot === "password" || slot === "code";

/** What a host keeps of the secrets its open sign-in filled, and whether its last one verified. */
interface FilledSecrets {
  readonly managedAuthenticationComplete: { readonly current: boolean };
  readonly autofillSecretsFilled: { readonly current: readonly AutofillSecret[] };
  readonly autofillSecretsRefilled: { readonly current: readonly AutofillSecret[] };
}

/**
 * The field of `step` that names a secret this sign-in may not fill again, or -1. A fill is not a
 * write, so a password or code filled once may be filled once more; any other secret never is. A
 * sign-in after one that completed starts with nothing filled (`open` false).
 */
export const exhaustedSecret = (h: FilledSecrets, open: boolean, step: AutofillStep) => {
  if (!open && h.managedAuthenticationComplete.current) return -1;
  return step.fields.findIndex(
    (field) =>
      isSecret(field.slot) &&
      h.autofillSecretsFilled.current.includes(field.slot) &&
      (!provesLogin(field.slot) || h.autofillSecretsRefilled.current.includes(field.slot)),
  );
};
/**
 * Whether the sign-in under way filled the login's password as often as it may, and none verified
 * since: every further screen that needs the password is refused (`exhaustedSecret`) until a
 * sign-in verifies, or a corrected login starts its fills again.
 */
export const passwordFillsSpent = (h: FilledSecrets) =>
  !h.managedAuthenticationComplete.current &&
  h.autofillSecretsFilled.current.includes("password") &&
  h.autofillSecretsRefilled.current.includes("password");
/**
 * Whether a sign-in submitted the login's identifier and its password or code (`submittedSlots`:
 * a submit clicked after the fill, `submitFilled`), or passed a step the owner approves: the proof
 * the host's sign-in needs before its indicator may verify the login, and a replay's
 * `loginProved`.
 */
export const submittedLoginProof = (
  state: Pick<AutofillSignInState, "submittedSlots" | "steps">,
) => {
  const submitted = [...state.submittedSlots];
  return (
    submitted.some(isIdentifier) &&
    (submitted.some(provesLogin) || state.steps.some((step) => step.approval !== undefined))
  );
};
/**
 * A date of birth, ZIP or recovery code: the site checks it, but it never proves the login. A
 * dropdown sends an option's own value, never the text the host chose, so it counts as
 * filled, and is never filled again in the sign-in, once its fill reached the page.
 */
export const isExtraSecret = (
  slot: AutofillSlot,
): slot is Exclude<ExtraSecretSlot, "private_answer"> =>
  slot === "date_of_birth" || slot === "zip" || slot === "recovery_code";

/**
 * The filled values went out with a submit clicked after the fill, by the host or the minter, or a
 * lost answer may have sent them: each counts as submitted, an email, phone or account number is
 * one a host may bind, and a saved security answer typed on the way counts as sent. Returns the
 * slots it moved.
 */
export const submitFilled = (state: AutofillSignInState): readonly AutofillSlot[] => {
  const moved = [...state.filled.keys()];
  // A username guessed into an email or phone field is none a host binds (`AutofillField.guessed`).
  const guessed = state.steps.at(-1)?.fields.flatMap((field) => (field.guessed ? [field.slot] : []));
  for (const [slot, value] of state.filled) {
    if ((slot === "email" || slot === "phone") && !guessed?.includes(slot))
      state.sentIdentifiers[slot] = value;
    if (slot === "account_number") state.sentIdentifiers.accountNumber = value;
    state.submittedSlots.add(slot);
  }
  state.filled.clear();
  state.securityAnswers?.submitted();
  return moved;
};

/**
 * The minter went on from a screen whose fill reached the page but no host click sent: it clicked
 * that screen's submit itself, which records the screen as submitted by the minter, or the screen
 * had none and sent itself, as a code box that submits on its last digit does, or kept the submit
 * the page took away as it sent itself (`pageSends`), or its values went with the next screen's
 * submit. Either way they count as submitted once the minter goes on.
 */
export const settleMinterSubmit = (state: AutofillSignInState): readonly AutofillSlot[] => {
  if (state.filled.size === 0) return [];
  const last = state.steps.at(-1);
  if (last?.submit !== undefined && last.submittedBy === undefined && last.pageSends !== true)
    state.steps[state.steps.length - 1] = { ...last, submittedBy: "minter" };
  return submitFilled(state);
};

/**
 * Whether a text carries a secret the broker holds, for what armStep records of a control; a
 * broker that cannot tell is reported and counts it as carrying one.
 */
export const registeredSecretIn =
  (
    broker: Pick<SecretBroker, "registeredSecretMatches">,
    context: Pick<SignInReportContext, "component" | "correlation">,
  ) =>
  (text: string) =>
    broker.registeredSecretMatches(text).pipe(
      Effect.map((found) => found.length > 0),
      Effect.catchAll((error) =>
        report
          .failure(error, {
            ...context,
            operation: "broker.registeredSecretMatches",
            phase: "autofill_step",
            subCause: "autofill_step_failed",
          })
          .pipe(Effect.as(true)),
      ),
    );

/**
 * What named a control when the inspection read it, and nothing else of it, so the signed-in
 * check knows that control from another its selector matches: none when any of it carries a
 * secret the broker holds (`secretIn`), such as a typed password page code copied into a
 * placeholder, since that check sends it to the browser in its code.
 */
const namedControl = (
  named: ControlIdentity | undefined,
  secretIn: (text: string) => Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    if (named === undefined) return undefined;
    const { label, ariaLabel, placeholder, type, autocomplete, name, id } = named;
    const identity: ControlIdentity = {
      label,
      ariaLabel,
      placeholder,
      type,
      autocomplete,
      name,
      id,
    };
    for (const text of [label, ariaLabel, placeholder, type, autocomplete, name, id])
      if (text !== null && (yield* secretIn(text))) return undefined;
    return identity;
  });

/**
 * The `dismiss` a recorded step keeps for runs: none when the step cites the owner's answers that
 * allowed it to accept a notice (`confirmedBy`), so a run never accepts it by itself.
 */
const recordedDismiss = (step: Pick<AutofillStep, "dismiss" | "confirmedBy">) =>
  (step.confirmedBy ?? []).length > 0 ? undefined : step.dismiss;

/** `armStep` once what named each control is screened (`identities`, per field). */
const armScreened = (
  state: AutofillSignInState,
  step: AutofillStep,
  inspection: Pick<AutofillInspection, "page" | "targets">,
  values: readonly string[],
  identities: readonly (ControlIdentity | undefined)[],
) => {
  step.fields.forEach((field, index) => {
    if (!isExtraSecret(field.slot) && !isPrivateAnswer(field.slot))
      state.filled.set(field.slot, values[index] ?? "");
  });
  // A date of birth records the control the host found for it, never its value.
  const control = (index: number) => {
    const found = inspection.targets.fields[index]?.control;
    return found === undefined || found === "other" ? undefined : found;
  };
  const identified = (field: AutofillField, index: number) => {
    const identity = identities[index];
    return identity === undefined ? field : { ...field, identity };
  };
  const dismiss = recordedDismiss(step);
  state.steps.push({
    ...(step.popup === undefined ? {} : { popup: step.popup }),
    ...(step.rejectedMarkers === undefined ? {} : { rejectedMarkers: step.rejectedMarkers }),
    fields: step.fields.map((field, index) =>
      identified(
        field.slot === "date_of_birth" ? { ...field, control: control(index) } : field,
        index,
      ),
    ),
    ...(step.submit === undefined ? {} : { submit: step.submit }),
    ...(step.submitKey === undefined ? {} : { submitKey: step.submitKey }),
    ...(step.methods === undefined ? {} : { methods: step.methods }),
    ...(step.option === undefined ? {} : { option: step.option }),
    ...(dismiss === undefined ? {} : { dismiss }),
    ...(step.choice === undefined ? {} : { choice: step.choice }),
    page: inspection.page,
  });
  state.securityAnswers?.arm(step, values);
};

/**
 * Records a fill about to run and holds the step's values as filled until a submit goes out
 * (`submitFilled`). Each field keeps what named its control (`namedControl`), and a saved security
 * answer among the values counts as typed from here.
 */
export const armStep = (
  state: AutofillSignInState,
  step: AutofillStep,
  inspection: Pick<AutofillInspection, "page" | "targets"> & {
    readonly screen?: { readonly fields: readonly ControlIdentity[] };
  },
  values: readonly string[],
  /** Whether a control's naming carries a secret the broker holds (`registeredSecretIn`). */
  secretIn: (text: string) => Effect.Effect<boolean>,
) =>
  Effect.forEach(step.fields, (_, index) =>
    namedControl(inspection.screen?.fields[index], secretIn),
  ).pipe(Effect.map((identities) => armScreened(state, step, inspection, values, identities)));

/**
 * Whether a screen of the open sign-in (`open`, none for a sign-in it starts or a successor's
 * restart) asks for the password an earlier screen of it took, as its fill refills (`refills`),
 * beside a second factor none of its earlier screens took, as a site that wants the password
 * re-entered with a one-time code does: the recipe records the refill there, and only there a
 * run's replay makes it. A screen with no second factor is `reasksPasswordAlone`'s.
 */
export const reasksPassword = (
  open: AutofillSignInState | undefined,
  step: AutofillStep,
  refills: readonly AutofillSlot[],
) => {
  const earlier = (which: (slot: AutofillSlot) => boolean) =>
    open?.steps.some((taken) => taken.fields.some((field) => which(field.slot))) === true;
  return (
    refills.includes("password") &&
    step.fields.some((field) => isSecondFactor(field.slot)) &&
    earlier((slot) => slot === "password") &&
    !earlier(isSecondFactor)
  );
};

/**
 * Whether a screen of the open sign-in (`open`) asks for the password again with no second factor,
 * right after the screen that took it, as its fill refills (`refills`), as a site that asks for
 * the password on each of two screens does, while the site showed none of the sign-in's recorded
 * error markers: neither right after the last submit (`shownAfterSubmit`, their slots) nor now
 * (`recordedRejections`). The recipe records the refill there, and only there a run's replay
 * makes it. A look that fails records none.
 */
export const reasksPasswordAlone = (
  open: AutofillSignInState | undefined,
  step: AutofillStep,
  refills: readonly AutofillSlot[],
  shownAfterSubmit: readonly string[],
  correlation?: unknown,
) =>
  open === undefined ||
  !refills.includes("password") ||
  step.fields.some((field) => isSecondFactor(field.slot)) ||
  open.steps.at(-1)?.fields.some((field) => field.slot === "password") !== true ||
  shownAfterSubmit.length > 0
    ? Effect.succeed(false)
    : recordedRejections(open.hooks, open.steps.map(recipeStep), correlation).pipe(
        Effect.map((shown) => shown !== "unavailable" && shown.length === 0),
      );

/** What named a control when the host found it: its `id` and `name` attributes. */
type ControlNames = Pick<ControlIdentity, "id" | "name">;
/** A screen's fields, each with what named its control when the host found it, if known. */
export interface NamedFields {
  readonly fields: readonly {
    readonly slot: string;
    readonly selector: string;
    readonly identity?: ControlNames | undefined;
  }[];
}

/** A step's fields with what named each control on the screen the host inspected, in order. */
export const namedFields = (
  step: Pick<AutofillStep, "fields">,
  screen: readonly ControlNames[],
): NamedFields => ({
  fields: step.fields.map((field, index) => ({ ...field, identity: screen[index] })),
});

/** An `id` or `name` a control showed, never an empty one. */
const shown = (value: string | null | undefined) =>
  value !== undefined && value !== null && value !== "";

/**
 * Whether two code boxes are the same field: the same selector, `id` or `name`. A box named under
 * another selector is still the same box, and so is one whose `id` or `name` the sign-in kept
 * none of, as when its naming held a secret.
 */
const sameBox = (here: NamedFields["fields"][number], before: NamedFields["fields"][number]) => {
  const a = here.identity;
  const b = before.identity;
  return (
    here.selector === before.selector ||
    (shown(a?.id) && a?.id === b?.id) ||
    (shown(a?.name) && a?.name === b?.name)
  );
};

/**
 * Whether `step` takes a code in boxes the earlier code screen (`earlier`) did not: none of its
 * code boxes is one of the earlier screen's (`sameBox`), so the same code screen shown again never
 * reads as a second one. Two codes typed into the same box are not told apart.
 */
export const takesAnotherCode = (step: NamedFields, earlier: NamedFields | undefined) => {
  const codes = (fields: NamedFields | undefined) =>
    (fields?.fields ?? []).filter((field) => field.slot === "code");
  const before = codes(earlier);
  const here = codes(step);
  return (
    before.length > 0 &&
    here.length > 0 &&
    here.every((box) => !before.some((previous) => sameBox(box, previous)))
  );
};

/**
 * Whether a screen of the open sign-in (`open`) asks for a second, different code after the code
 * an earlier screen took went out (`refills`, the secrets filled before, is the code alone): its
 * code boxes, as the host found them on the screen (`screen`), are not the last code screen's
 * (`takesAnotherCode`), as a sign-in that sends one code by text and then another by email does.
 * The recipe records the refill there, and only there a run's replay makes it, once.
 */
export const reasksCode = (
  open: AutofillSignInState | undefined,
  step: AutofillStep,
  refills: readonly AutofillSlot[],
  screen: readonly ControlNames[],
) =>
  refills.includes("code") &&
  refills.every((slot) => slot === "code") &&
  takesAnotherCode(
    namedFields(step, screen),
    open?.steps.findLast((taken) => taken.fields.some((field) => field.slot === "code")),
  );

/**
 * Marks the screen just armed as asking again for the password (`reasksPassword`), or for a
 * second code (`reasksCode`).
 */
export const noteRefill = (state: AutofillSignInState, slot: RefillSlot = "password") => {
  const armed = state.steps.at(-1);
  if (armed !== undefined) state.steps[state.steps.length - 1] = { ...armed, refills: [slot] };
};

/**
 * Records what a fill did once it returns: a field it did not fill is not held as filled, nor a
 * saved security answer typed, a step that reached nothing leaves the recipe, a step the host
 * clicked records it, with `submitVia` when it pressed the submit from the keyboard or clicked
 * through the site's own control over it (a consent banner over it is no part of the screen, so a
 * click behind one records none), a code screen that closed in place before the host
 * clicked anything (`closedInPlace`) records no submit or submit key, as the page sends it, or, on
 * a sign-in that keeps it (`recordsPageSends`), keeps it marked `pageSends`, and one whose click
 * another element caught is the open sign-in's `blocked` screen. Returns whether anything reached
 * the page.
 */
export const recordStep = (
  state: AutofillSignInState,
  step: AutofillStep,
  stepReport: AutofillStepReport,
) => {
  const filled = step.fields.map(
    (_, index) =>
      stepReport.outcome === "uncertain" ||
      (stepReport.outcome === "filled" && stepReport.fields[index]?.status === "filled"),
  );
  step.fields.forEach((field, index) => {
    if (!filled[index] && !state.submittedSlots.has(field.slot)) state.filled.delete(field.slot);
  });
  state.securityAnswers?.settle(step, filled);
  const reached = filled.includes(true);
  const submit = stepReport.outcome === "filled" ? stepReport.submit : stepReport.outcome;
  state.blocked = submit === "blocked" && reached ? step : undefined;
  const last = state.steps.at(-1);
  if (!reached && submit !== "clicked" && submit !== "uncertain") state.steps.pop();
  else if (submit === "clicked" && last)
    state.steps[state.steps.length - 1] = {
      ...last,
      submittedBy: "host",
      ...(stepReport.outcome === "filled" &&
      stepReport.via !== undefined &&
      stepReport.via !== "behind_consent"
        ? { submitVia: stepReport.via }
        : {}),
    };
  else if (stepReport.outcome === "filled" && stepReport.closedInPlace === true && last) {
    const { submit: _gone, submitKey: _key, ...sentByPage } = last;
    state.steps[state.steps.length - 1] =
      state.recordsPageSends === true ? { ...last, pageSends: true } : sentByPage;
  }
  return reached || submit === "clicked" || submit === "uncertain";
};

/**
 * The open sign-in's `blocked` screen when `request` names it again, by its popup, its fields'
 * selectors in order, its submit, submit key and methods, with the request's `dismiss` and
 * `confirmedBy`: the host clicks its submit again and types nothing (`resubmitAutofillStep`).
 * Undefined for any other screen, which is a fill of its own.
 */
export const blockedScreen = (
  state: AutofillSignInState | undefined,
  request: Pick<
    AutofillStep,
    "popup" | "submit" | "submitKey" | "methods" | "dismiss" | "confirmedBy"
  > & {
    readonly fields: readonly { readonly selector: string }[];
  },
): AutofillStep | undefined => {
  const blocked = state?.blocked;
  if (
    blocked === undefined ||
    blocked.submit !== request.submit ||
    blocked.submitKey !== request.submitKey ||
    JSON.stringify(blocked.popup) !== JSON.stringify(request.popup) ||
    JSON.stringify(blocked.methods) !== JSON.stringify(request.methods) ||
    blocked.fields.length !== request.fields.length ||
    blocked.fields.some((field, index) => field.selector !== request.fields[index]?.selector)
  )
    return undefined;
  const { dismiss: _dismiss, confirmedBy: _confirmedBy, ...screen } = blocked;
  return {
    ...screen,
    ...(request.dismiss === undefined ? {} : { dismiss: request.dismiss }),
    ...(request.confirmedBy === undefined ? {} : { confirmedBy: request.confirmedBy }),
  };
};

/**
 * Records the host's click again of the `blocked` screen (`resubmitAutofillStep`) once it returns:
 * the screen's recorded step, the open sign-in's last, takes the `dismiss` the host clicks there,
 * which a run's replay clicks too, unless the step cites the owner's answers that allowed it
 * (`recordedDismiss`), and the report settles it as a fill's would (`recordStep`). A
 * refusal clicked nothing, so the screen stays blocked with what it holds. A field found empty
 * before the click clicked nothing either, and nothing of the screen was sent: its step leaves the
 * recipe, so the screen filled again records it once, with its dismiss, and what the blocked fill
 * typed is no longer held. Returns those slots, which the host counts as filled, so the screen
 * filled again is a refill and a password or code is typed twice at most.
 */
export const recordResubmit = (
  state: AutofillSignInState,
  step: AutofillStep,
  stepReport: AutofillStepReport,
): readonly AutofillSlot[] => {
  if (stepReport.outcome === "refused") return [];
  if (stepReport.outcome === "filled" && stepReport.submit === "not_attempted") {
    state.blocked = undefined;
    state.steps.pop();
    const typed = [...state.filled.keys()];
    state.filled.clear();
    return typed;
  }
  const last = state.steps.at(-1);
  const dismiss = recordedDismiss(step);
  if (last !== undefined && dismiss !== undefined)
    state.steps[state.steps.length - 1] = { ...last, dismiss };
  recordStep(state, step, stepReport);
  return [];
};
