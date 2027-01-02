import { Effect, Either, Option, Schema } from "effect";
import { keyHolds, typingPauses } from "../runtime/typing-pace.js";
import { holdsFocusCode } from "./field-focus-code.js";

/**
 * How the host types a sign-in value: `paste` inserts it at once, `keyboard` presses a key per
 * character (`InsertionOptions.trustedKeys`).
 */
export type CredentialTypingMode = "paste" | "keyboard";

/** The one-use, value-free binding a Kernel focus call placed on the original field. */
interface CredentialTarget {
  /** The host-inspected popup target only; absent binds to the stable primary tab. */
  readonly targetId?: string | undefined;
  readonly bindingKey: string;
  readonly documentOrigin: string;
}

/** Why native insertion inserted nothing, as one finite cause: never the binding key, a selector or a value. */
export const InsertionRefusal = Schema.Literal(
  /** No node carries the binding's marker in the target's sessions the host could read and walk. */
  "binding_not_found",
  /** More than one node carries it, in one session or across sessions. */
  "binding_ambiguous",
  /** The host could not find the binding's world or resolve the marked node in it. */
  "binding_unresolved",
  /** The marked node holds no binding in the private world: page code copied the marker. */
  "binding_not_in_world",
  /** The bound field left its document. */
  "detached",
  /** The bound field moved to another document. */
  "document_changed",
  /** The bound document no longer fills the frame it was bound in. */
  "frame_changed",
  /** That frame's origin is no longer the approved one. */
  "origin_changed",
  /** The bound field no longer holds its document's focus: another element, or none, does. */
  "focus_moved",
  /**
   * No longer given: a field that holds its document's focus takes the value even when the browser
   * reports the window unfocused, as some headless browsers do. Kept for hosts that map each refusal.
   */
  "document_unfocused",
  /** A private answer's observed question no longer reads as it did when the host inspected it. */
  "question_changed",
  /** The browser's native insertion inserted nothing. */
  "insertion_rejected",
);
export type InsertionRefusal = typeof InsertionRefusal.Type;
/** A native insertion's answer: inserted, or why not. */
export const CredentialInsertion = Schema.Union(Schema.Literal("inserted"), InsertionRefusal);
const PartialInsertion = Schema.Struct({
  partial: InsertionRefusal,
  keys: Schema.Positive.pipe(Schema.int()),
});
/**
 * An insertion's answer when the host asked it to read a phone field back (`InsertionOptions`):
 * also `changed`, inserted, but the field then held other digits than the number's, or
 * `cut_short`, changed in a field whose `maxLength` is shorter than the text (`phoneDigitsCode`).
 * Trusted key typing can instead report a refusal after some keys reached the page (`partial`).
 */
export const CredentialReadBack = Schema.Union(
  CredentialInsertion,
  Schema.Literal("changed", "cut_short"),
  PartialInsertion,
);

/** What the host asks of an insertion besides typing. */
export interface InsertionOptions {
  /**
   * The field takes a phone number: once the page had `phoneReadBackMs` to reformat it, read the
   * field back and answer `changed` or `cut_short` when it holds other digits than the number's
   * (`phoneDigitsCode`). A read that fails or finds no value answers `inserted`, as without it.
   */
  readonly phone?: true | undefined;
  /**
   * Type the text one character at a time, each between a keydown, keypress and keyup on the field,
   * for a page that reacts only to key presses. The guard holds before each character, so a
   * refusal after the first may leave part of the text typed.
   */
  readonly keys?: true | undefined;
  /**
   * Press a key per character with the browser's own trusted key events (`Input.dispatchKeyEvent`
   * on the private socket, a key down carrying the character and a key up), at a person's pace
   * (`typingPauses`), for a page that takes only typed text. It takes precedence over `keys`. The
   * guard holds before each key; page code that moves the focus in the moment between the guard
   * and the key can take that key. A refusal after the first key may leave part of the text
   * typed. A field that dropped a letter or digit then takes the whole text at once, as without
   * this option. A text with a control character is inserted at once instead, so no key it holds
   * presses Enter or Tab.
   */
  readonly trustedKeys?: true | undefined;
  /**
   * With `trustedKeys`, hold each key down for a person's press, 60 to 150 ms (`keyHolds`), before
   * its key up, and space key downs about 120 ms apart, as a person types a one-time code.
   */
  readonly held?: true | undefined;
  /**
   * With `trustedKeys`, the fields the second key on goes into, one key each in turn, as a row of
   * one-character boxes takes a code typed into its first box while its page moves the focus box
   * to box: each key's own field's guard holds before it, so a field that does not hold the focus
   * by then ends the typing with `focus_moved`. Every binding is found in one read of each
   * session's document. The fields are left as typed, with no look for dropped keys.
   */
  readonly across?: readonly CredentialTarget[] | undefined;
}

/**
 * Inserts only into the original field, or refuses with the finite cause. It fails only at or after
 * the call that carries the value, so a failure may have typed it. A keyboard that does not read
 * back (`options`) answers as it would without them: `changed` comes only from one that does.
 */
export interface CredentialKeyboard {
  readonly insertText: (
    target: CredentialTarget,
    text: string,
    options?: InsertionOptions,
  ) => Effect.Effect<typeof CredentialReadBack.Type, Error>;
}

/**
 * How long a page has to reformat a phone number once it was typed, as an input mask, a country
 * picker's formatter or a framework's next render does, before the host reads the field back.
 */
export const phoneReadBackMs = 250;

/**
 * Page code, called on the field the host typed `text`, a phone number, into: whether the field
 * kept its digits. A field may drop up to three leading digits of the number, its country calling
 * code or trunk prefix, and may show up to three of its own before them, such as the picker's
 * calling code: what follows must be the rest of the number, every digit to the last. A number
 * dialed with an international prefix (`00`, or `011`) may also drop the prefix with them. A
 * number shifted into another country's digits or cut short is `changed`, and `cut_short` when the
 * field's `maxLength` is shorter than the text, as a box that takes only the local number may be
 * for a number typed with its calling code. A field gone from its document, one with no text value
 * or no digits, or a number with no digits is `unread`, so a field the page emptied stays the
 * empty-field failure the next call finds. Only digits 0 to 9 count.
 */
export const phoneDigitsCode = `function(text) {
  const field = this;
  if (!field.isConnected || typeof field.value !== "string") return "unread";
  const digits = (value) => value.replace(/[^0-9]/g, "");
  const typed = digits(text);
  const kept = digits(field.value);
  if (typed.length === 0 || kept.length === 0) return "unread";
  const numbers = [typed];
  if (typed.startsWith("00")) numbers.push(typed.slice(2));
  if (typed.startsWith("011")) numbers.push(typed.slice(3));
  for (const number of numbers)
    for (let dropped = 0; dropped <= 3; dropped++)
      for (let shown = 0; shown <= 3; shown++) {
        const rest = number.slice(dropped);
        if (rest.length > 0 && rest === kept.slice(shown)) return "kept";
      }
  const limit = field.maxLength;
  if (typeof limit === "number" && limit >= 0 && limit < text.length) return "cut_short";
  return "changed";
}`;

/**
 * The execution context a host's page calls bound the field in, for a host whose page calls
 * evaluate in a world other than the page's main one. `frameId` is the field's frame when it is
 * not the session's own. Without it, the field resolves in the main world.
 */
export type CredentialBindingWorld = (
  cdp: PrivateCredentialCdp,
  binding: { readonly sessionId: string; readonly frameId: string | undefined },
) => Effect.Effect<number, Error>;

export interface PrivateCredentialCdp {
  readonly sessions: (targetId?: string) => readonly string[];
  readonly send: (
    method: string,
    params: Record<string, unknown>,
    sessionId: string,
  ) => Promise<unknown>;
}

const RemoteResult = Schema.Struct({
  result: Schema.Struct({
    objectId: Schema.optional(Schema.String),
    value: Schema.optional(Schema.Unknown),
  }),
  exceptionDetails: Schema.optional(Schema.Unknown),
});

const NativeNode = Schema.Struct({
  backendNodeId: Schema.Number,
  frameId: Schema.optional(Schema.String),
  attributes: Schema.optional(Schema.Array(Schema.String)),
  children: Schema.optional(Schema.Array(Schema.Unknown)),
  contentDocument: Schema.optional(Schema.Unknown),
  shadowRoots: Schema.optional(Schema.Array(Schema.Unknown)),
});
const NativeDocument = Schema.Struct({ root: Schema.Unknown });
const ResolvedNode = Schema.Struct({
  object: Schema.Struct({ objectId: Schema.optional(Schema.String) }),
});

const nativeDescendants = (node: typeof NativeNode.Type, frameId: string | undefined) => {
  const descendants = [...(node.children ?? []), ...(node.shadowRoots ?? [])].map((value) => ({
    value,
    frameId,
  }));
  if (node.contentDocument !== undefined) {
    if (node.frameId === undefined) throw new Error("Credential frame unavailable");
    descendants.push({ value: node.contentDocument, frameId: node.frameId });
  }
  return descendants;
};

/**
 * Ephemeral, bounded native traversal: each key's one opaque marker, never a selector fallback.
 * A key two nodes carry is `binding_ambiguous`.
 */
const findMarkedNodes = (value: unknown, keys: ReadonlySet<string>) => {
  const document = Schema.decodeUnknownOption(NativeDocument)(value);
  if (document._tag === "None") throw new Error("Credential target document unavailable");
  const { root } = document.value;
  const pending: { value: unknown; frameId: string | undefined }[] = [
    { value: root, frameId: undefined },
  ];
  const found = new Map<
    string,
    { backendNodeId: number; frameId: string | undefined } | "binding_ambiguous"
  >();
  let visited = 0;
  while (pending.length > 0) {
    if (++visited > 50_000) throw new Error("Credential target document too large");
    const next = pending.pop();
    if (next === undefined) break;
    const decoded = Schema.decodeUnknownOption(NativeNode)(next.value);
    if (decoded._tag === "None") throw new Error("Credential target node unavailable");
    const node = decoded.value;
    const attributes = node.attributes ?? [];
    for (let index = 0; index < attributes.length; index += 2) {
      const key = attributes[index];
      if (key === undefined || !keys.has(key)) continue;
      found.set(
        key,
        found.has(key)
          ? "binding_ambiguous"
          : { backendNodeId: node.backendNodeId, frameId: next.frameId },
      );
    }
    pending.push(...nativeDescendants(node, next.frameId));
  }
  return found;
};

/**
 * Page code that takes the field's one-use binding off it and returns its guard: a function that
 * answers why the field may no longer take the value, or nothing while it may. Without a binding
 * in this world it returns nothing.
 */
const bindingGuard = `(field, key, origin) => {
  const binding = field[key];
  field.removeAttribute(key);
  delete field[key];
  if (!binding) return undefined;
  const { document, frame } = binding;
  const holdsFocus = ${holdsFocusCode};
  return () => {
    if (!field.isConnected) return "detached";
    if (field.ownerDocument !== document) return "document_changed";
    if (document.defaultView !== frame || frame.document !== document) return "frame_changed";
    if (frame.origin !== origin) return "origin_changed";
    if (!holdsFocus(field)) return "focus_moved";
    if (binding.questionRequired &&
        (typeof binding.checkQuestion !== "function" || !binding.checkQuestion())) return "question_changed";
  };
}`;

/**
 * Guard and insertion share this synchronous call on the original DOM object. Native insertion
 * emits a trusted InputEvent without key events. A stale document's object cannot run on a new
 * document; a moved focus never receives a value. Typed by keys, each character's key events run
 * page code, so the guard holds again before the host inserts each character.
 */
const atomicInsert = `function(key, origin, text, keys) {
  const field = this;
  const guard = (${bindingGuard})(field, key, origin);
  if (!guard) return "binding_not_in_world";
  const refused = guard();
  if (refused) return refused;
  if (!keys) return document.execCommand("insertText", false, text) ? "inserted" : "insertion_rejected";
  let inserted = 0;
  const interrupted = (reason) => inserted === 0 ? reason : { partial: reason, keys: inserted };
  for (const char of Array.from(text)) {
    const keyCode = /^[a-z0-9]$/i.test(char) ? char.toUpperCase().charCodeAt(0) : 0;
    const press = (type, code = keyCode) => field.dispatchEvent(new KeyboardEvent(type, {
      key: char, keyCode: code, which: code, charCode: type === "keypress" ? code : 0,
      bubbles: true, cancelable: true, composed: true,
    }));
    if (press("keydown") && press("keypress", char.charCodeAt(0))) {
      const moved = guard();
      if (moved) return interrupted(moved);
      if (!document.execCommand("insertText", false, char)) return interrupted("insertion_rejected");
      inserted++;
    }
    press("keyup");
  }
  return "inserted";
}`;

/**
 * Takes the binding for typing by trusted keys: the binding's guard as a remote function the host
 * calls before each key (`guardCheck`), or the refusal when this world holds no binding.
 */
const claimForKeys = `function(key, origin) {
  return (${bindingGuard})(this, key, origin) ?? "binding_not_in_world";
}`;
const guardCheck = `function() { return this() ?? "ready"; }`;
/**
 * Runs on the field once its last key went in. A field that kept some of the typed characters, each
 * of them one of the text's in order, but lost a letter or digit, as one that drops keys does, gets
 * the whole text at once in place of what it kept, guarded as each key was: the atomic insertion
 * typing replaced. A field that lost only other characters, as one that filters spaces or a plus
 * does, and a field at its `maxLength` are left as typed, and so is a field left empty, for the next
 * call's check, as one the page emptied was before. A field that shows anything else, as one that
 * formats or masks its value with its own marks, is left as typed, and so is a field the call can
 * no longer read, as on a page that sent itself on the last key. An editable's text is selected
 * before the guard, so the guard also checks whatever page code that selection runs.
 */
const replaceDropped = `function(guard, text) {
  const kept = Array.from(String(this.value ?? this.textContent ?? ""));
  const typed = Array.from(text);
  const lettersAndDigits = (characters) => characters.filter((character) => /[\\p{L}\\p{N}]/u.test(character)).length;
  let at = 0;
  const dropped = kept.length > 0 && lettersAndDigits(kept) < lettersAndDigits(typed) &&
    !(this.maxLength >= 0 && kept.length >= this.maxLength) &&
    kept.every((character) => (at = typed.indexOf(character, at) + 1) > 0);
  if (!dropped) return "inserted";
  const editable = typeof this.select !== "function";
  if (editable) document.execCommand("selectAll");
  const refused = guard();
  if (refused) return refused;
  if (!editable) this.select();
  return document.execCommand("insertText", false, text) ? "inserted" : "insertion_rejected";
}`;

/** A US keyboard's key for each character it types, with its code and legacy key code, as Playwright's layout has them. */
const usKeys = new Map<string, readonly [code: string, keyCode: number]>([
  ...[..."0123456789"].map((digit, at) => [digit, [`Digit${at}`, 48 + at]] as const),
  ...[...")!@#$%^&*("].map((shifted, at) => [shifted, [`Digit${at}`, 48 + at]] as const),
  ...(
    [
      [" ", "Space", 32],
      ["`~", "Backquote", 192],
      ["-_", "Minus", 189],
      ["=+", "Equal", 187],
      ["[{", "BracketLeft", 219],
      ["]}", "BracketRight", 221],
      ["\\|", "Backslash", 220],
      [";:", "Semicolon", 186],
      ["'\"", "Quote", 222],
      [",<", "Comma", 188],
      [".>", "Period", 190],
      ["/?", "Slash", 191],
    ] as const
  ).flatMap(([characters, code, keyCode]) =>
    [...characters].map((character) => [character, [code, keyCode]] as const),
  ),
]);

/** The key down and up a person's press of `character` sends; a character no key types has no code. */
const keyEvents = (character: string) => {
  const letter = /^[a-z]$/iu.test(character) ? character.toUpperCase() : undefined;
  const [code, keyCode] =
    letter === undefined ? (usKeys.get(character) ?? ["", 0]) : [`Key${letter}`, letter.charCodeAt(0)];
  const key = { key: character, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  return [
    { type: "keyDown", ...key, text: character, unmodifiedText: character },
    { type: "keyUp", ...key },
  ];
};

const command = (
  cdp: PrivateCredentialCdp,
  sessionId: string,
  method: string,
  params: Record<string, unknown>,
) =>
  Effect.tryPromise({
    try: () => cdp.send(method, params, sessionId),
    catch: (error) =>
      error instanceof Error ? error : new Error("Credential insertion unavailable"),
  });

const resultOf = (value: unknown) => {
  const decoded = Schema.decodeUnknownOption(RemoteResult)(value);
  if (decoded._tag === "None" || decoded.value.exceptionDetails !== undefined)
    throw new Error("Credential target binding unavailable");
  return decoded.value.result;
};

type Bound = { readonly sessionId: string; readonly objectId: string };
/** A target's field, resolved in its world (`findBindings`). */
type BoundField = Bound & { readonly target: CredentialTarget };

const releaseObject = (cdp: PrivateCredentialCdp, bound: Bound) =>
  command(cdp, bound.sessionId, "Runtime.releaseObject", { objectId: bound.objectId });

/**
 * The fields the targets' bindings mark, each resolved in its world, in the targets' order, or why
 * not, sending no value; one read of each session's document finds them all. A session whose
 * document the browser refuses to read, or the host cannot walk, such as a large third-party
 * frame's, is skipped: when it held the field, the binding is not found, and a marker copied
 * elsewhere holds no binding in the private world. A binding world that fails and a node the
 * browser refuses to resolve leave the binding unresolved. So nothing before the insertion fails.
 * The first target that is not resolved answers for all, and the fields resolved before it are
 * released.
 */
const findBindings = (
  cdp: PrivateCredentialCdp,
  [first, ...rest]: readonly [CredentialTarget, ...CredentialTarget[]],
  bindingWorld: CredentialBindingWorld | undefined,
  release: (effect: Effect.Effect<unknown, Error>) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const keys = new Set([first, ...rest].map((target) => target.bindingKey));
    const found = new Map<
      string,
      { sessionId: string; backendNodeId: number; frameId: string | undefined } | "binding_ambiguous"
    >();
    for (const sessionId of cdp.sessions(first.targetId)) {
      const read = yield* Effect.either(
        command(cdp, sessionId, "DOM.getDocument", { depth: -1, pierce: true }),
      );
      if (read._tag === "Left") continue;
      const walked = yield* Effect.either(Effect.try(() => findMarkedNodes(read.right, keys)));
      if (walked._tag === "Left") continue;
      for (const [key, node] of walked.right)
        found.set(
          key,
          node === "binding_ambiguous" || found.has(key) ? "binding_ambiguous" : { sessionId, ...node },
        );
    }
    const worlds = new Map<string, Either.Either<number, Error>>();
    const resolve = (target: CredentialTarget) =>
      Effect.gen(function* () {
        const node = found.get(target.bindingKey);
        if (node === undefined) return "binding_not_found" as const;
        if (node === "binding_ambiguous") return node;
        let executionContextId: number | undefined;
        if (bindingWorld !== undefined) {
          const at = `${node.sessionId} ${node.frameId ?? ""}`;
          const world =
            worlds.get(at) ??
            (yield* Effect.either(
              bindingWorld(cdp, { sessionId: node.sessionId, frameId: node.frameId }),
            ));
          worlds.set(at, world);
          if (world._tag === "Left") return "binding_unresolved" as const;
          executionContextId = world.right;
        }
        const resolved = yield* Effect.either(
          command(cdp, node.sessionId, "DOM.resolveNode", {
            backendNodeId: node.backendNodeId,
            ...(executionContextId === undefined ? {} : { executionContextId }),
          }),
        );
        const objectId =
          resolved._tag === "Left"
            ? undefined
            : Option.getOrUndefined(Schema.decodeUnknownOption(ResolvedNode)(resolved.right))
                ?.object.objectId;
        return objectId === undefined
          ? ("binding_unresolved" as const)
          : { sessionId: node.sessionId, objectId, target };
      });
    const firstBound = yield* resolve(first);
    if (typeof firstBound === "string") return firstBound;
    const bound: [BoundField, ...BoundField[]] = [firstBound];
    for (const target of rest) {
      const next = yield* resolve(target);
      if (typeof next === "string") {
        for (const each of bound) yield* release(releaseObject(cdp, each));
        return next;
      }
      bound.push(next);
    }
    return bound;
  });

/**
 * A phone field read back once the page had `phoneReadBackMs` to reformat it: `changed` or
 * `cut_short` when it kept other digits than the number's (`phoneDigitsCode`), else `inserted`.
 * The number goes in as an argument on the private socket, as the insertion's did, and only the
 * finite answer comes back. A read that fails or answers anything else can't tell, so it answers
 * `inserted`.
 */
const readBackPhone = (
  cdp: PrivateCredentialCdp,
  bound: { readonly sessionId: string; readonly objectId: string },
  text: string,
) =>
  Effect.sleep(phoneReadBackMs).pipe(
    Effect.zipRight(
      command(cdp, bound.sessionId, "Runtime.callFunctionOn", {
        objectId: bound.objectId,
        functionDeclaration: phoneDigitsCode,
        arguments: [{ value: text }],
        returnByValue: true,
      }),
    ),
    Effect.map((value) => {
      const read = Option.getOrUndefined(Schema.decodeUnknownOption(RemoteResult)(value))?.result
        .value;
      return read === "changed" || read === "cut_short" ? read : ("inserted" as const);
    }),
    // error-reporting-allow: typed-recovery the value is already typed and a read that fails can't tell what the field kept, so the fill goes on as it did before reading back
    Effect.orElseSucceed(() => "inserted" as const),
  );

/** A credential call's finite answer, read from its reply; any other leaves whether the value landed unknown. */
const answerOf = <A, I>(reply: unknown, answers: Schema.Schema<A, I>) =>
  Effect.try({
    try: () => resultOf(reply).value,
    catch: (error) =>
      error instanceof Error ? error : new Error("Credential insertion unavailable"),
  }).pipe(
    Effect.flatMap((answer) =>
      Schema.decodeUnknown(answers)(answer).pipe(
        Effect.mapError((cause) => new Error("Credential insertion unavailable", { cause })),
      ),
    ),
  );

/** The guard's answer before a key: the field may take it, or why not. */
const GuardAnswer = Schema.Union(Schema.Literal("ready"), InsertionRefusal);

/** Guards and inserts the whole text in one call (`atomicInsert`). */
const insertAtOnce = (
  cdp: PrivateCredentialCdp,
  bound: Bound,
  target: CredentialTarget,
  text: string,
  keys: boolean,
) =>
  command(cdp, bound.sessionId, "Runtime.callFunctionOn", {
    objectId: bound.objectId,
    functionDeclaration: atomicInsert,
    arguments: [
      { value: target.bindingKey },
      { value: target.documentOrigin },
      { value: text },
      { value: keys },
    ],
    returnByValue: true,
  }).pipe(Effect.flatMap((reply) => answerOf(reply, Schema.Union(CredentialInsertion, PartialInsertion))));

/**
 * Types the text by trusted keys (`InsertionOptions.trustedKeys`): takes each binding's guard, then
 * for each character runs its field's guard and, while the field may take the key, presses the key
 * on the field's own session. Each key goes into the field at its place (`across`), the last taking
 * any keys left, so with one field every key goes into it. A person's pause (`typingPauses`) runs
 * from one key's guard to the next; `held` holds each key down for a person's press (`keyHolds`)
 * and spaces the pauses about 120 ms. A single field that dropped keys then takes the text at once
 * (`replaceDropped`). Every guard's remote function is released however the typing ends.
 */
const pressKeys = (
  cdp: PrivateCredentialCdp,
  [first, ...rest]: readonly [BoundField, ...BoundField[]],
  text: string,
  held: boolean,
  release: (effect: Effect.Effect<unknown, Error>) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const claimed: Bound[] = [];
    const claim = (field: BoundField) =>
      Effect.gen(function* () {
        const reply = yield* command(cdp, field.sessionId, "Runtime.callFunctionOn", {
          objectId: field.objectId,
          functionDeclaration: claimForKeys,
          arguments: [{ value: field.target.bindingKey }, { value: field.target.documentOrigin }],
          returnByValue: false,
        });
        const objectId = yield* Effect.try({
          try: () => resultOf(reply).objectId,
          catch: (error) =>
            error instanceof Error ? error : new Error("Credential insertion unavailable"),
        });
        if (objectId === undefined) return yield* answerOf(reply, CredentialInsertion);
        const guard = { sessionId: field.sessionId, objectId };
        claimed.push(guard);
        return guard;
      });
    const typing = Effect.gen(function* () {
      const firstGuard = yield* claim(first);
      if (typeof firstGuard === "string") return firstGuard;
      const guards: [Bound, ...Bound[]] = [firstGuard];
      for (const field of rest) {
        const guard = yield* claim(field);
        if (typeof guard === "string") return guard;
        guards.push(guard);
      }
      const characters = Array.from(text);
      const pauses = typingPauses(text, undefined, held ? 120 : undefined);
      const holds = held ? keyHolds(characters.length) : [];
      let keyAt = Date.now();
      for (const [index, character] of characters.entries()) {
        if (index > 0)
          yield* Effect.sleep(Math.max(0, (pauses[index - 1] ?? 0) - (Date.now() - keyAt)));
        keyAt = Date.now();
        const guard = guards[Math.min(index, guards.length - 1)] ?? firstGuard;
        const checked = yield* command(cdp, guard.sessionId, "Runtime.callFunctionOn", {
          objectId: guard.objectId,
          functionDeclaration: guardCheck,
          arguments: [],
          returnByValue: true,
        });
        const answer = yield* answerOf(checked, GuardAnswer);
        if (answer !== "ready") return index === 0 ? answer : { partial: answer, keys: index };
        for (const [at, event] of keyEvents(character).entries()) {
          if (at > 0 && held) yield* Effect.sleep(holds[index] ?? 0);
          yield* command(cdp, guard.sessionId, "Input.dispatchKeyEvent", event);
        }
      }
      if (rest.length > 0) return "inserted" as const;
      return yield* command(cdp, first.sessionId, "Runtime.callFunctionOn", {
        objectId: first.objectId,
        functionDeclaration: replaceDropped,
        arguments: [{ objectId: firstGuard.objectId }, { value: text }],
        returnByValue: true,
      }).pipe(
        Effect.flatMap((landed) => answerOf(landed, CredentialInsertion)),
        Effect.map((landed) => landed === "inserted" || characters.length === 0
          ? landed
          : { partial: landed, keys: characters.length }),
        // error-reporting-allow: typed-recovery every key went in, and a read that fails, as on a page that sent itself on the last key, inserted nothing and can't tell what the field kept
        Effect.orElseSucceed(() => "inserted" as const),
      );
    });
    return yield* typing.pipe(
      Effect.ensuring(
        Effect.forEach(claimed, (guard) => release(releaseObject(cdp, guard)), { discard: true }),
      ),
    );
  });

/**
 * The credential-only native DOM reads and Runtime calls on the private socket resolve the original
 * field binding, insert atomically into that remote object, then release it. No parameters enter
 * recorder history or logs, and the secret is an argument, never Kernel REST script text. Typed by
 * trusted keys, each character also goes as an `Input.dispatchKeyEvent` parameter on that same
 * socket. A phone number (`InsertionOptions.phone`) is read back from that same object before its
 * release.
 */
export const makeCredentialKeyboard = (
  cdp: PrivateCredentialCdp,
  // error-reporting-allow: typed-recovery releasing the temporary DOM object cannot undo inserted credentials; the owned browser context also releases it when closed
  release: (effect: Effect.Effect<unknown, Error>) => Effect.Effect<void> = Effect.ignore,
  bindingWorld?: CredentialBindingWorld,
): CredentialKeyboard => ({
  insertText: (target, text, options) =>
    Effect.gen(function* () {
      const keyed = options?.trustedKeys === true && !/\p{Cc}/u.test(text);
      const targets: readonly [CredentialTarget, ...CredentialTarget[]] = [
        target,
        ...(keyed ? (options.across ?? []) : []),
      ];
      const bound = yield* findBindings(cdp, targets, bindingWorld, release);
      if (typeof bound === "string") return bound;
      const typing = keyed
        ? pressKeys(cdp, bound, text, options.held === true, release)
        : insertAtOnce(cdp, bound[0], target, text, options?.keys === true);
      return yield* typing.pipe(
        Effect.flatMap((inserted): Effect.Effect<typeof CredentialReadBack.Type> =>
          inserted === "inserted" && options?.phone === true
            ? readBackPhone(cdp, bound[0], text)
            : Effect.succeed(inserted),
        ),
        Effect.ensuring(
          Effect.forEach(bound, (field) => release(releaseObject(cdp, field)), { discard: true }),
        ),
      );
    }),
});
