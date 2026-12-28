import {
  isOptional,
  longestPrompt,
  orderNotice,
  type InputRequest,
  type Question,
} from "../runtime/input-request.js";
import type {
  ScriptQuestionDeclaration,
  ScriptQuestionDeclarations,
} from "../runtime/script-input.js";

// The host's check that a running script asks only what publication reviewed. The questions come
// from the script input (`makeScriptInput`), so these bounds follow how it builds each one.

type Typed = Extract<ScriptQuestionDeclaration, { readonly type: string }>;
/** Per declared type: whether the asked question keeps the declared bounds on its answer. */
const keepsBounds: Readonly<
  Record<Typed["type"], (question: Question, declaration: Typed) => boolean>
> = {
  choice: (question, declaration) =>
    declaration.type === "choice" &&
    question.type === "choice" &&
    (question.allowOther === true) === (declaration.allowOther === true),
  multi_choice: (question, declaration) =>
    declaration.type === "multi_choice" &&
    question.type === "multi_choice" &&
    question.minSelections === (declaration.minSelections ?? 1) &&
    question.maxSelections ===
      Math.min(declaration.maxSelections ?? question.options.length, question.options.length),
  text: (question, declaration) =>
    declaration.type === "text" &&
    question.type === "text" &&
    question.maxLength === declaration.maxLength,
  confirm: (question, declaration) =>
    declaration.type === "confirm" &&
    question.type === "confirm" &&
    question.followUp?.prompt === declaration.followUp?.prompt &&
    question.followUp?.defaultText === declaration.followUp?.defaultText,
  secret: (question, declaration) =>
    declaration.type === "secret" &&
    question.type === "secret" &&
    question.secretKind === declaration.secretKind &&
    question.maxLength === declaration.maxLength,
  // The inputs shown beside the browser are the declared ones, in the declared order.
  browser_handoff: (question, declaration) =>
    declaration.type === "browser_handoff" &&
    question.type === "browser_handoff" &&
    JSON.stringify(question.show_inputs) === JSON.stringify(declaration.show_inputs ?? []),
  // The page's label is the prompt, so only its length is checked. It is a text question or a
  // choice the caller answers from the page's options alone, never another kind.
  site_field: (question, declaration) =>
    declaration.type === "site_field" &&
    question.prompt.length <= longestPrompt &&
    ((question.type === "text" && question.maxLength === undefined) ||
      (question.type === "choice" && question.allowOther !== true && question.allowNote !== true)),
};
const typed = (declaration: ScriptQuestionDeclaration): Typed =>
  // The pre-unification `{ prompt }` declaration is a plain choice.
  "type" in declaration ? declaration : { type: "choice", prompt: declaration.prompt };

/**
 * Whether one asked question is exactly one its operation declared: the same id, type and prompt,
 * and the same bounds on what the caller may answer. Only a choice's options come from the page
 * at ask time, and a site field's label. It carries no sign-in mark (`signIn`), which only the
 * host sets, and no optional mark (`isOptional`), which no declaration takes. The host checks this
 * against the declarations publication reviewed, never against the ones the running script
 * reports, since the sandbox runs the minted code.
 */
const matchesDeclaration = (
  question: Question,
  declaration: ScriptQuestionDeclaration | undefined,
): boolean => {
  if (
    declaration === undefined ||
    ("signIn" in question && question.signIn !== undefined) ||
    isOptional(question)
  )
    return false;
  const declared = typed(declaration);
  if (declared.type !== "site_field" && question.prompt !== declared.prompt) return false;
  return keepsBounds[declared.type](question, declared);
};

/** Whether one of the request's questions is declared a choice or a confirm, which take an order. */
const confirmsOrder = (request: InputRequest, declared: ScriptQuestionDeclarations) =>
  request.questions.some((question) => {
    const declaration = Object.hasOwn(declared, question.id) ? declared[question.id] : undefined;
    const type = declaration === undefined ? undefined : typed(declaration).type;
    return type === "choice" || type === "confirm";
  });

/**
 * Whether a script's request asks only what `declared` allows, and adds no text of its own: its
 * only notice is the facts of the order a choice or a confirm asks about, in the host's words
 * (`orderNotice`), or as a tool on an earlier core wrote them, its lines' totals unlabeled.
 */
export const asksAsDeclared = (
  request: InputRequest,
  declared: ScriptQuestionDeclarations,
): boolean =>
  request.source === "script" &&
  (request.order === undefined
    ? request.notice === undefined
    : [orderNotice(request.order), orderNotice(request.order, { unlabeledTotals: true })].includes(
        request.notice ?? "",
      ) && confirmsOrder(request, declared)) &&
  request.questions.every((question) =>
    matchesDeclaration(
      question,
      Object.hasOwn(declared, question.id) ? declared[question.id] : undefined,
    ),
  );
