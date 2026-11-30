import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { YieldableError } from "effect/Cause";
import { choicePicks, type SignInMethodChoice } from "../destinations/autofill-contracts.js";
import type { FailureContextValue } from "./failure-detail.js";
import type { InputAsker, InputRequest, Question, ValidAnswers } from "./input-request.js";
import {
  asksPrivateIdentifier,
  kindNames,
  parsedAnswer,
  privateIdentifierLimit,
  type AnsweredLoginField,
  type AnsweredLoginFields,
  type Asked,
} from "./login-values.js";
import type { RegisteredEntity, SecretBroker } from "./autofill-state.js";

// What the host asks the owner during an autofill sign-in and how it reads the answer: the
// question for each kind of value and its parse.

export type { Asked } from "./login-values.js";

/** The entity a value the host asked or computed is registered under, for its placeholder. */
const entities = {
  email: "EMAIL",
  phone: "PHONE",
  account_number: "ACCOUNT_NUMBER",
  private_identifier: "PRIVATE_IDENTIFIER",
  date_of_birth: "DATE_OF_BIRTH",
  zip: "ZIP",
  recovery_code: "RECOVERY_CODE",
  code: "ONE_TIME_CODE",
  private_answer: "SECURITY_ANSWER",
} as const satisfies Record<string, RegisteredEntity>;
export type Registered = keyof typeof entities;
/** A value an ask returns for a field the login does not hold; a security answer has its own. */
type AskedSlot = Exclude<Registered, "private_answer">;

/** The longest prompt a question may have, as the input request allows. */
const promptLimit = 2_000;

/** `text` cut to `room` characters with an ellipsis, never leaving half a surrogate pair. */
const cutTo = (text: string, room: number) =>
  text.length <= room ? text : `${text.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;

/**
 * How the site sent a code, as its code screen showed it: a text or a call to a phone, an email,
 * or an authenticator app, with the destination only as the site masked it, such as
 * `(•••) •••-1234` or `a•••@example.com`. The host reads it; the shared code only words it, and
 * leaves out a destination that is not masked (`maskedDestination`).
 */
export interface CodeChannel {
  readonly kind: "text" | "email" | "call" | "authenticator";
  readonly destination?: string | undefined;
}

/** The longest masked destination a code question names; a longer one is left out. */
const destinationLimit = 80;

/** Whether `text` shows five digits in a row, more than any masked destination does. */
const unmaskedDigits = (text: string) => /\p{Nd}{5}/u.test(text);

/** A glyph a site hides a character of a destination behind. */
const maskGlyph = /[•●*…]/gu;

/**
 * The site's destination for a code only when it is masked, as the question may name it, or
 * undefined. Curly quotes are dropped, and five digits in a row, more than 80 characters, or any
 * other shape leaves it out. A phone's is digits, mask glyphs (`•`, `●`, `*`, `…`, or `x` for a
 * hidden digit) and the spaces, parentheses, plus signs, hyphens and dots between them, with a
 * mask glyph and a digit or `xx`; or "ending in" its last 2 to 4 digits. An email's has one `@`,
 * at least 2 mask glyphs and at most 3 other characters before it, and a domain after it.
 */
const maskedDestination = (kind: "text" | "email" | "call", text: string) => {
  const shown = text.replaceAll(/[“”‘’]/gu, "").replaceAll(/\s+/gu, " ").trim();
  if (shown === "" || shown.length > destinationLimit || unmaskedDigits(shown)) return undefined;
  if (kind === "email") {
    const [name, domain, ...more] = shown.split("@");
    if (name === undefined || domain === undefined || more.length > 0) return undefined;
    const masks = name.match(maskGlyph)?.length ?? 0;
    const visible = Array.from(name.replaceAll(maskGlyph, "")).length;
    const masked = /^[^\s@]+$/u.test(name) && masks >= 2 && visible <= 3;
    return masked && /^[\p{L}\p{Nd}.\-•●*…]+$/u.test(domain) ? shown : undefined;
  }
  const ending = /^ending in (\p{Nd}{2,4})$/iu.exec(shown)?.[1];
  if (ending !== undefined) return { ending };
  const phone =
    /^[\p{Nd}•●*…xX\s()+\-.]+$/u.test(shown) &&
    /[•●*…xX]/u.test(shown) &&
    /\p{Nd}|xx/iu.test(shown);
  return phone ? shown : undefined;
};

/**
 * How the code came, as the end of "Enter the sign-in code …", with the site's destination only
 * when it is masked (`maskedDestination`), in quotes.
 */
const sentBy = (site: string, channel: CodeChannel | undefined) => {
  const to = (kind: "text" | "email" | "call", verb: string, alone: string) => {
    const destination =
      channel?.destination === undefined
        ? undefined
        : maskedDestination(kind, channel.destination);
    if (destination === undefined) return `${site} ${alone}`;
    return typeof destination === "string"
      ? `${site} ${verb} to “${destination}”`
      : `${site} ${verb} to the number ending in “${destination.ending}”`;
  };
  if (channel?.kind === "text") return to("text", "texted", "texted you");
  if (channel?.kind === "email") return to("email", "emailed", "emailed you");
  if (channel?.kind === "call") return to("call", "read out in a call", "read out in a call");
  return `${site} sent you`;
};

/**
 * Why the code is asked for soon: a sent code expires within minutes, and an authenticator's
 * changes about every 30 seconds.
 */
const codeClock = (channel: CodeChannel | undefined) =>
  channel?.kind === "authenticator"
    ? "It changes about every 30 seconds, so enter the one it shows now."
    : "Codes expire in a few minutes, so enter it as soon as it arrives.";

/**
 * A code screen's code fields when it has several, or the names of the choices it has the code
 * picked from, and whether the last answer did not fit them.
 */
interface CodeBoxes {
  readonly count: number | readonly string[];
  readonly misfit: boolean;
}

/**
 * The code question's prompt, which says how soon to enter it (`codeClock`). With the screen's own
 * instruction for the code (`instruction`), such as to call a number or approve in an app, it
 * quotes that, cut to fit, so the owner does what the site asks; without one it names the code the
 * site sent, and how it came when the host read that from the code screen (`channel`). On a screen
 * of several code fields (`boxes`) it ends naming the code's length; asked again after an answer
 * that did not fit them, it opens saying so in place of `notice`, and asks for the same code, since
 * nothing was typed.
 */
const codePrompt = (
  site: string,
  notice: string | undefined,
  instruction: string | undefined,
  boxes: CodeBoxes | undefined,
  channel?: CodeChannel,
) => {
  const misfit = boxes?.misfit === true;
  const count = boxes?.count;
  // A screen that has the code picked from named choices lists them each time it asks.
  const choices =
    count === undefined || typeof count === "number"
      ? ""
      : ` The sign-in screen takes the code as a pick of these choices, so enter the ones your code shows: ${count.join(", ")}.`;
  const said = !misfit
    ? notice
    : choices === ""
      ? `That answer didn't fit the sign-in screen's ${String(count)}-character code boxes. Nothing was typed, so the website's code still works.`
      : "That answer didn't match the sign-in screen's choices one for one, so nothing was picked and the website's code still works.";
  const lead = said === undefined ? "" : `${said} `;
  const newest = notice === undefined || misfit ? "" : "newest ";
  const end =
    typeof count !== "number" || misfit
      ? choices
      : ` The sign-in screen takes a ${count}-character code, one character per box.`;
  const clock = codeClock(channel);
  if (instruction === undefined)
    return channel?.kind === "authenticator"
      ? `${lead}Enter the ${newest}sign-in code your authenticator app shows for ${site}. ${clock}${end}`
      : `${lead}Enter the ${newest}sign-in code ${sentBy(site, channel)}. ${clock}${end}`;
  const opening = `${lead}${site} shows this on its sign-in screen: “`;
  const closing = `” Follow it, then enter the ${newest}code here. ${clock}${end}`;
  return `${opening}${cutTo(instruction, promptLimit - opening.length - closing.length)}${closing}`;
};

/** The question for a value the login does not hold; a code's with its screen's instruction. */
const question = (
  asked: Asked,
  site: string,
  notice?: string,
  instruction?: string,
  boxes?: CodeBoxes,
  channel?: CodeChannel,
): Question => {
  const withNotice = (prompt: string) => (notice === undefined ? prompt : `${notice} ${prompt}`);
  // A code asked with a notice is asked again, so it asks for the newest code the site sent.
  // Nothing tells the host the site sent another: after a refusal with no resend, the newest is
  // the refused code, which the host never fills again.
  if (asked === "code")
    return {
      id: "code",
      type: "secret",
      secretKind: "one_time_code",
      prompt: codePrompt(site, notice, instruction, boxes, channel),
    };
  if (asked === "recovery_code")
    return {
      id: "recovery_code",
      type: "secret",
      // Not a one-time code: a host that reads texted codes must never answer it with one.
      secretKind: "private_text",
      prompt: withNotice(`Enter one of your ${site} recovery codes.`),
    };
  if (asked === "date_of_birth")
    return {
      id: "date_of_birth",
      type: "secret",
      secretKind: "private_text",
      prompt: withNotice(
        `What's the date of birth on your ${site} account? Enter it as YYYY-MM-DD.`,
      ),
    };
  if (asked === "zip")
    return {
      id: "zip",
      type: "secret",
      secretKind: "private_text",
      prompt: withNotice(`What's the ZIP or postal code on your ${site} account?`),
    };
  // Asked by the site's own label for the field, and kept like a password.
  if (asksPrivateIdentifier(asked))
    return {
      id: "private_identifier",
      type: "secret",
      secretKind: "private_text",
      maxLength: privateIdentifierLimit,
      prompt: withNotice(
        `Enter the ${asked.privateIdentifier} you use to sign in to ${site}. Pomerado keeps it private, like a password.`,
      ),
    };
  return {
    id: asked.join("_or_"),
    type: "text",
    maxLength: 320,
    prompt: withNotice(
      `What's the ${asked.map((kind) => kindNames[kind]).join(" or ")} for your ${site} account?`,
    ),
  };
};

/** Why the host could not get a value: the caller's question went unanswered or failed. */
export class Unanswered {
  constructor(
    readonly cause: unknown,
    /**
     * The field whose in-place corrections ran out, for `field_corrections_exhausted`, or the
     * security answer (`private_answer`) the owner did not give.
     */
    readonly field?: string,
  ) {}
}

/**
 * A host's offer to keep an answer with the login it signs in with: the yes/no it adds to an ask
 * for an identifier, a private identifier, a date of birth or a ZIP (`field`), and to a sign-in
 * method choice (`method`), and what it hears of each answered ask, with or without its offer. A
 * private identifier's answer comes with the field's label it was asked by (`label`), for the host
 * to keep beside it. A host that keeps no logins offers none.
 */
export interface SaveOffer {
  readonly field: Question;
  readonly method?: Question | undefined;
  readonly answered: (
    answered:
      | { readonly field: AnsweredLoginField; readonly label?: string | undefined }
      | { readonly method: SignInMethodChoice },
    answers: ValidAnswers,
  ) => void;
}

/** A request's binding of its value question to the save offer it carries, if it carries one. */
export const savedLoginFieldSaveOffer = (
  questions: readonly Question[],
): Pick<InputRequest, "savedLoginFieldSave"> => {
  const saveOffer = questions.find((question) => question.type === "confirm");
  return saveOffer === undefined
    ? {}
    : {
        savedLoginFieldSave: {
          valueQuestionIds: [questions[0]?.id ?? "code"],
          consentQuestionId: saveOffer.id,
        },
      };
};

/** The questions an ask sends: with a host's save offer for a field a saved login may keep. */
const askedQuestions = (
  asked: Asked,
  site: string,
  notice: string | undefined,
  offered: Question | undefined,
  instruction: string | undefined,
  boxes: CodeBoxes | undefined,
  channel?: CodeChannel,
): Question[] => [
  question(asked, site, notice, instruction, boxes, channel),
  ...(offered !== undefined && asked !== "code" && asked !== "recovery_code" ? [offered] : []),
];

/**
 * The question for a security answer: the question the page shows, cut to fit; else that the
 * recorded question could not be read; else the answer field's label. Only the first may be saved.
 */
const answerQuestion = (site: string, shown: ShownAnswerField | undefined): Question => {
  const label = shown?.label ?? shown?.ariaLabel ?? shown?.placeholder ?? null;
  const prompt = (() => {
    if (shown?.questionText !== undefined && shown.questionUnread !== true) {
      const lead = `${site} asks this security question: `;
      return `${lead}${cutTo(shown.questionText, promptLimit - lead.length)}`;
    }
    if (shown?.questionUnread === true)
      return `Enter your ${site} security answer. The question it answers could not be read from the page.${label === null ? "" : ` The answer field reads "${label.slice(0, 200)}".`}`;
    return label === null
      ? `Enter your ${site} security answer.`
      : `Enter your ${site} answer for "${label.slice(0, 200)}".`;
  })();
  return { id: "private_answer", type: "secret", secretKind: "private_text", prompt };
};

/**
 * What the inspection read of a security answer's field: its question and its own words. A code
 * field's `questionText` is the screen's own instruction for the code, and its `codeChoices` the
 * names of the choices the screen has the code picked from.
 */
export interface ShownAnswerField {
  readonly questionText?: string | undefined;
  readonly questionUnread?: true | undefined;
  readonly codeChoices?: readonly string[] | undefined;
  readonly label: string | null;
  readonly ariaLabel: string | null;
  readonly placeholder: string | null;
}

/** The caller's own failure for a host dependency that did not answer. */
export type AutofillValueFailure<E> = (
  operation: string,
  detail: {
    readonly error?: unknown;
    readonly context?: Readonly<Record<string, FailureContextValue | undefined>>;
  },
) => E;

/** A code without the spaces and hyphens it is often written with (`123 456`). */
export const bareCode = (code: string) => code.replaceAll(/[\s-]/gu, "");

/** Whether a code fills `boxes` code fields one character each, without its spaces and hyphens. */
export const fitsCodeBoxes = (code: string, boxes: number) =>
  Array.from(bareCode(code)).length === boxes;

/**
 * Whether a kept code answer does not fill its screen's code fields one character each, or does
 * not name its screen's choices one for one (`choicePicks`).
 */
const misfitCode = (
  kept: { readonly value: string } | undefined,
  codeBoxes?: number | readonly string[],
) =>
  kept !== undefined &&
  codeBoxes !== undefined &&
  (typeof codeBoxes === "number"
    ? !fitsCodeBoxes(kept.value, codeBoxes)
    : choicePicks(kept.value, codeBoxes) === undefined);

/**
 * Why a step of several code fields got no code: the code the owner or the host gave does not
 * fill them one character each, so none was typed. It is the owner's to correct, never the
 * tool's.
 */
export const codeDoesNotFit = "code_does_not_fit_boxes";

/**
 * Asks the owner, in place, for a value the login does not hold, as the same `system` source as
 * every login ask, and registers the answer with the broker. An answer the field cannot take is
 * asked again, twice at most: for a code, also one that does not fill its screen's code fields one
 * character each (`codeBoxes`), or does not name the screen's choices one for one, whose third
 * ends the step unanswered (`codeDoesNotFit`); such a question names the code's length or lists
 * the choices, and is asked again saying the answer did not fit. An
 * identifier, date of birth or ZIP is kept for the attempt (`given`), and a host's save offer
 * (`saveOffer`) hears the answers; a code is not kept.
 */
export const makeLoginFieldAsk = <E extends YieldableError>(dependencies: {
  readonly broker: Pick<SecretBroker, "register">;
  readonly unavailable: AutofillValueFailure<E>;
  readonly site: string;
  readonly given: { current: AnsweredLoginFields };
  readonly saveOffer?: SaveOffer | undefined;
}) => {
  const { given, saveOffer } = dependencies;
  const fail = (operation: string, context: Readonly<Record<string, FailureContextValue>>) =>
    Effect.fail(dependencies.unavailable(operation, { context }));
  const register = (slot: Registered, value: string) =>
    dependencies.broker
      .register({ kind: "secret", entity: entities[slot], value })
      .pipe(Effect.mapError((error) => dependencies.unavailable("broker.register", { error })));
  /** The answer as the record keeps it, typed and kept: masked both ways, and remembered. */
  const keep = (
    kept: { readonly slot: AskedSlot; readonly value: string },
    typed: string,
    answers: ValidAnswers,
    label: string | undefined,
  ) =>
    Effect.gen(function* () {
      yield* register(kept.slot, typed);
      if (kept.value !== typed) yield* register(kept.slot, kept.value);
      // One-digit boxes take a code without its spaces and hyphens, as the site then sends it.
      const bare = bareCode(typed);
      if (kept.slot === "code" && bare !== typed && bare !== "") yield* register(kept.slot, bare);
      if (kept.slot === "code" || kept.slot === "recovery_code") return;
      given.current = { ...given.current, [kept.slot]: kept.value };
      saveOffer?.answered(
        label === undefined ? { field: kept.slot } : { field: kept.slot, label },
        answers,
      );
    });
  const ask = (
    asker: InputAsker,
    asked: Asked,
    notice?: string,
    offerSave = false,
    attempt = 0,
    /**
     * A code's screen's code fields, when it has several, such as one-character boxes, or the
     * names of the choices it has the code picked from (`choicePicks`).
     */
    codeBoxes?: number | readonly string[],
    /** A code screen's own instruction for the code, as the host read it (`codeInstruction`). */
    instruction?: string,
    /** Whether the last answer did not fit `codeBoxes`, so the code is asked again saying so. */
    didNotFit = false,
    /** How the site sent the code, as the host read it from the code screen (`codeChannel`). */
    channel?: CodeChannel,
  ): Effect.Effect<Unanswered | { slot: AskedSlot; value: string }, E> =>
    Effect.gen(function* () {
      const questions = askedQuestions(
        asked,
        dependencies.site,
        notice,
        offerSave ? saveOffer?.field : undefined,
        asked === "code" ? instruction : undefined,
        codeBoxes === undefined ? undefined : { count: codeBoxes, misfit: didNotFit },
        asked === "code" ? channel : undefined,
      );
      const response = yield* Effect.either(
        asker({
          id: randomUUID(),
          source: "system",
          questions,
          ...savedLoginFieldSaveOffer(questions),
        }),
      );
      if (response._tag === "Left") return new Unanswered(response.left);
      const answer = response.right[questions[0]?.id ?? "code"];
      if (answer?.type !== "text" && answer?.type !== "secret")
        return yield* fail("autofill.ask", { check: "answer_shape" });
      const kept = parsedAnswer(asked, answer.value);
      const misfit = misfitCode(kept, codeBoxes);
      if (kept === undefined || misfit) {
        if (attempt < 2)
          return yield* ask(
            asker,
            asked,
            notice,
            offerSave,
            attempt + 1,
            codeBoxes,
            instruction,
            misfit,
            channel,
          );
        return misfit
          ? new Unanswered(codeDoesNotFit)
          : yield* fail("autofill.ask", { check: "answer_kind" });
      }
      yield* keep(
        kept,
        answer.value,
        response.right,
        asksPrivateIdentifier(asked) ? asked.privateIdentifier : undefined,
      );
      return kept;
    });
  /**
   * Asks the owner, in place, for the answer to the security question a screen shows, as the same
   * `system` source as every login ask, and registers it with the broker. It is never kept for the
   * attempt (`given`): the caller holds it only for its fill, and with a host's save offer, its
   * owner's yes (`consented`).
   */
  const askAnswer = (
    asker: InputAsker,
    shown: ShownAnswerField | undefined,
    offerSave: boolean,
    attempt = 0,
  ): Effect.Effect<Unanswered | { value: string; consented: boolean }, E> =>
    Effect.gen(function* () {
      const offered = offerSave ? saveOffer?.field : undefined;
      const questions = [
        answerQuestion(dependencies.site, shown),
        ...(offered === undefined ? [] : [offered]),
      ];
      const response = yield* Effect.either(
        asker({
          id: randomUUID(),
          source: "system",
          questions,
          ...savedLoginFieldSaveOffer(questions),
        }),
      );
      // The field names what went unanswered, so the failure says a security answer was missing.
      if (response._tag === "Left") return new Unanswered(response.left, "private_answer");
      const answer = response.right["private_answer"];
      if (answer?.type !== "secret") return yield* fail("autofill.ask", { check: "answer_shape" });
      if (answer.value.trim() === "")
        return attempt < 2
          ? yield* askAnswer(asker, shown, offerSave, attempt + 1)
          : yield* fail("autofill.ask", { check: "answer_kind" });
      yield* register("private_answer", answer.value);
      const save = offered === undefined ? undefined : response.right[offered.id];
      return { value: answer.value, consented: save?.type === "confirm" && save.value.confirmed };
    });
  return { register, ask, askAnswer, fail };
};
