import { createInterface, emitKeypressEvents } from "node:readline";
import { Effect } from "effect";
import { makeInputAsker } from "./callback.js";
import { browserHandoffWaitMs, InputRequestFailure, isOptional } from "../runtime/input-request.js";
import type { InputAnswers, Question } from "../runtime/input-request.js";

/**
 * The owner pressed Ctrl-C or Ctrl-D, or closed the input, at a question. It stays `NoResponse` for
 * everything that reads the code. A run's popup decision tells it apart from a window that ended
 * unanswered: the owner's cancel stops the step, where an unanswered popup is dismissed.
 */
export class OwnerCancelled extends InputRequestFailure {}
const cancelled = () => new OwnerCancelled({ code: "NoResponse" });
const cancelKeys = new Set<string | undefined>(["c", "d"]);
const submitKeys = new Set<string | undefined>(["return", "enter"]);
const containsControlCharacters = (text: string) =>
  Array.from(text).some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  );

const line = (prompt: string, masked = false) =>
  Effect.async<string, InputRequestFailure>((resume) => {
    const input = process.stdin;
    const output = process.stderr;
    if (masked && !input.isTTY) {
      resume(
        Effect.fail(
          new InputRequestFailure({ code: "Unavailable", operation: "secret_input_requires_tty" }),
        ),
      );
      return;
    }
    if (!masked) {
      const reader = createInterface({ input, output, terminal: input.isTTY });
      let answered = false;
      const stop = () => {
        if (!answered) resume(Effect.fail(cancelled()));
      };
      reader.on("SIGINT", stop);
      reader.on("close", stop);
      reader.question(prompt, (value) => {
        answered = true;
        reader.close();
        resume(Effect.succeed(value));
      });
      return Effect.sync(() => {
        answered = true;
        reader.close();
      });
    }
    const previousRaw = input.isRaw;
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    output.write(prompt);
    let value = "";
    let done = false;
    const cleanup = () => {
      input.off("keypress", keypress);
      input.off("end", end);
      input.setRawMode(previousRaw);
      input.pause();
    };
    const finish = (result: Effect.Effect<string, InputRequestFailure>) => {
      if (done) return;
      done = true;
      cleanup();
      output.write("\n");
      resume(result);
    };
    const end = () => finish(Effect.fail(cancelled()));
    const keypress = (
      text: string | undefined,
      key: { name?: string; ctrl?: boolean; meta?: boolean },
    ) => {
      if (key.ctrl && cancelKeys.has(key.name)) return end();
      if (submitKeys.has(key.name)) return finish(Effect.succeed(value));
      if (key.name === "backspace") {
        const last = Array.from(new Intl.Segmenter().segment(value)).at(-1);
        value = value.slice(0, last?.index ?? 0);
        return;
      }
      if (!key.ctrl && !key.meta && text !== undefined && !containsControlCharacters(text)) {
        if (value.length + text.length <= 16_384) value += text;
      }
    };
    input.on("keypress", keypress);
    input.on("end", end);
    return Effect.sync(cleanup);
  });

const answerChoices = (question: Extract<Question, { readonly type: "choice" | "multi_choice" }>) =>
  Effect.gen(function* () {
    const recommended: readonly string[] =
      typeof question.recommended === "string" ? [question.recommended] : (question.recommended ?? []);
    for (const [index, option] of question.options.entries())
      process.stderr.write(
        `${index + 1}. ${option.label}${recommended.includes(option.id) ? " (recommended)" : ""}\n`,
      );
    const reply = (yield* line(
      question.type === "multi_choice" ? "Numbers separated by commas: " : "> ",
    )).trim();
    if (reply === "" && isOptional(question)) return undefined;
    const selected = (part: string) => question.options[Number(part) - 1]?.id ?? part;
    const offered = (id: string) => question.options.some((option) => option.id === id);
    const ownWords = question.allowOther === true;
    const parts =
      question.type === "multi_choice"
        ? reply === ""
          ? []
          : reply.split(",").map((part) => selected(part.trim()))
        : [selected(reply)];
    // Anything but an option's number or id is the caller's own text, where it is allowed.
    const picks = ownWords ? parts.filter(offered) : parts;
    const own =
      ownWords && picks.length < parts.length
        ? question.type === "choice"
          ? reply
          : parts.filter((id) => !offered(id)).join(", ")
        : undefined;
    if (question.type === "choice" && own !== undefined) return { other: own };
    const note =
      question.allowNote === true
        ? (yield* line("Add a note (optional, Enter to skip): ")).trim()
        : "";
    if (question.type === "choice") return note === "" ? picks[0] : { option: picks[0], note };
    return own === undefined && note === ""
      ? picks
      : {
          options: picks,
          ...(own === undefined ? {} : { other: own }),
          ...(note === "" ? {} : { note }),
        };
  });

const answerQuestion = (question: Question): Effect.Effect<unknown, InputRequestFailure> =>
  Effect.gen(function* () {
    process.stderr.write(`\n${question.prompt}\n`);
    // A confirm's Enter says no, so only another kind of question is skipped with it.
    if (isOptional(question) && question.type !== "confirm")
      process.stderr.write("(optional, Enter to skip)\n");
    switch (question.type) {
      case "text":
        if (question.recommended !== undefined)
          process.stderr.write(`Recommended: ${question.recommended}\n`);
        return yield* line("> ");
      case "secret": {
        if (question.allowDecline !== true) return yield* line("> ", true);
        // An empty answer, where the question offers it, declines to give it.
        const value = yield* line("Leave empty to decline and stop the build: ", true);
        return value === "" ? { declined: true } : value;
      }
      case "credential": {
        const username =
          question.fields === "username_password"
            ? yield* line(
                question.allowDecline === true
                  ? "Username (leave empty to go on without signing in): "
                  : "Username: ",
              )
            : undefined;
        // An empty username, where the question offers it, declines the login.
        if (question.allowDecline === true && username?.trim() === "")
          return { declined: "public_only", saveLogin: false };
        const password = yield* line("Password: ", true);
        return { ...(username === undefined ? {} : { username }), password, saveLogin: false };
      }
      case "confirm": {
        const reply = (yield* line("[y/N] ")).trim().toLowerCase();
        const confirmed = ["y", "yes"].includes(reply);
        const text =
          confirmed && question.followUp !== undefined
            ? yield* line(`${question.followUp.prompt} `)
            : undefined;
        return { confirmed, ...(text === undefined ? {} : { text }) };
      }
      case "choice":
      case "multi_choice":
        return yield* answerChoices(question);
      // The person works in the run's own browser window; Enter hands it back.
      case "browser_handoff":
        yield* line(
          `Do this in the open browser window. The run waits up to ${browserHandoffWaitMs / 60_000} minutes. Press Enter here once you are done: `,
        );
        return { done: true };
    }
  });

/** Terminal is one caller surface, with secrets collected without echo or persistence. */
export const makeTerminalAsker = () =>
  makeInputAsker((request) =>
    Effect.gen(function* () {
      if (request.notice !== undefined) process.stderr.write(`\n${request.notice}\n`);
      const answers: Record<string, unknown> = {};
      for (const question of request.questions) {
        const answer = yield* answerQuestion(question);
        // An optional question left empty is skipped.
        if (!isOptional(question) || (answer !== "" && answer !== undefined))
          answers[question.id] = answer;
      }
      return answers satisfies InputAnswers;
    }),
  );
