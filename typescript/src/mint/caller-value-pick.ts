import { sourceSyntax } from "../runtime/source-syntax.js";
import {
  attribute,
  field,
  fields,
  isReference,
  memberName,
  nameOf,
  parseTree,
  plainPropertyKey,
  quasiText,
} from "./inert-ast.js";
import type { AstNode, Tree } from "./inert-ast.js";

/**
 * Clicks on a menu's or list's option found by a caller's value, with nothing first to tell
 * whether the site offers it, such as `page.getByRole("option", { name: <the caller's cabin> })
 * .click()` in a tool's Playwright code. A value the site doesn't list leaves that locator
 * empty, so the click waits out its timeout and the tool fails with a timeout no one can act on,
 * instead of refusing in seconds with the options the site offers, as `pickValue` and
 * `pickRefusal` do.
 *
 * The analysis is an inert parse of each template literal in a bundle file whose text parses as
 * Playwright code; nothing is imported or run. A value counts as the caller's when it comes from
 * the operation's `input`, directly or through variables. It finds a click, double click, tap or
 * check on a locator found by such a value: an option or menu item by its accessible name, or
 * text, a label or a CSS selector inside a listbox or menu. Such a click is fine once the code
 * looks before it: it passes the value to a picker helper (`pickValue`, `pickValues`,
 * `pickerOptions`, `chooseOption`), uses a locator found by it other than to click, such as
 * `count()`, `isVisible()` or `waitForOutcome`, or compares the value or looks it up in a list,
 * such as the options the page lists. A fixed locator, a fill or typing into a text box, and a
 * native select's `selectOption` are never this finding. It is a lead for the minter, never proof
 * that the page lacks the option.
 */

/** A click this check finds: the file as given, and the click's UTF-8 byte range in it. */
export interface CallerValuePick {
  readonly path: string;
  readonly byteStart: number;
  readonly byteEnd: number;
}

/** Roles whose element is one choice of a list or menu. */
const optionRoles = new Set(["option", "menuitem", "menuitemradio", "menuitemcheckbox"]);
/** Roles whose element holds choices; text found inside one names a choice. */
const listRoles = new Set([...optionRoles, "listbox", "menu", "menubar"]);
/** A CSS selector naming one of those roles. */
const listRoleSelector =
  /\[\s*role\s*=\s*["']?(?:option|menuitem|menuitemradio|menuitemcheckbox|listbox|menu|menubar)["'\]\s]/iu;
/** Locator methods that find within their receiver by a value. */
const findsByValue = new Set(["getByText", "getByLabel", "getByTitle", "getByTestId"]);
/** Locator methods that keep pointing at the same choice. */
const narrowing = new Set(["first", "last", "nth", "filter"]);
/** Actions that wait for the locator's element to exist. */
const actions = new Set(["click", "dblclick", "tap", "check"]);
/** Calls that look a value up in a list. */
const lookups = new Set(["includes", "indexOf", "has", "some", "find", "findIndex"]);
/** The SDK's picker helpers, which refuse a value the control doesn't offer. */
const pickerHelpers = new Set(["pickValue", "pickValues", "pickerOptions", "chooseOption"]);
const comparisons = new Set(["===", "!==", "==", "!="]);

const callerMarker = (index: number) => `__pomeradoCallerValue${index}__`;
const callerMarkers = /__pomeradoCallerValue(\d+)__/gu;
const holdsCallerMarker = /__pomeradoCallerValue\d+__/u;
const otherMarker = (index: number) => `__pomeradoValue${index}__`;
/** Wraps Kernel code the way Kernel runs it: an async function body with `page` in scope. */
const codePrefix = "(async () => {\n";

/** Each tree's nodes by their place in its depth-first order, where a subtree is one run. */
const places = new WeakMap<Tree, Map<AstNode, number>>();

/** A node and its descendants. */
const within = (tree: Tree, node: AstNode) => {
  let place = places.get(tree);
  if (place === undefined) {
    place = new Map(tree.nodes.map((other, index) => [other, index]));
    places.set(tree, place);
  }
  const first = place.get(node);
  if (first === undefined) return [];
  let last = first + 1;
  for (; last < tree.nodes.length; last++) {
    const next = tree.nodes[last];
    if (next === undefined || next.start < node.start || next.end > node.end) break;
  }
  return tree.nodes.slice(first, last);
};

const declaredName = (declarator: AstNode) => nameOf(field(declarator, "id"));

const holdsAwait = (tree: Tree, node: AstNode) =>
  within(tree, node).some((other) => other.type === "AwaitExpression");

/** A string literal's or template element's text. */
const textOf = (node: AstNode): string | undefined => {
  if (node.type === "Literal") {
    const value = attribute(node, "value");
    return typeof value === "string" ? value : undefined;
  }
  return node.type === "TemplateElement" ? quasiText(node).cooked : undefined;
};

/**
 * Which caller values reach each name, through declarations that hold a caller value. A value
 * an awaited call returned is the page's or another call's, never the caller's value as given, and
 * so is one a call that reads such a value returns: a value matched against the options the page
 * listed, such as `offered.find(…)` or `rankChoices(offered, …)`, is the page's option. A caller
 * value a declaration holds outside those, such as `offered[0] ?? input.cabin`, still reaches it.
 */
const callerNames = (
  tree: Tree,
  seed: (node: AstNode) => readonly number[],
): ((node: AstNode) => ReadonlySet<number>) => {
  const names = new Map<string, Set<number>>();
  const rootsIn = (nodes: readonly AstNode[]) => {
    const roots = new Set<number>();
    for (const other of nodes) {
      for (const root of seed(other)) roots.add(root);
      const name = nameOf(other);
      if (typeof name === "string" && isReference(tree, other))
        for (const root of names.get(name) ?? []) roots.add(root);
    }
    return roots;
  };
  const rootsOf = (node: AstNode) => rootsIn(within(tree, node));
  const declarators = tree.nodes.filter((node) => node.type === "VariableDeclarator");
  // Names that hold what an awaited call returned, directly or through other such names.
  const pageNames = new Set<string>();
  const readsPageName = (node: AstNode) =>
    within(tree, node).some((other) => {
      const name = nameOf(other);
      return typeof name === "string" && pageNames.has(name) && isReference(tree, other);
    });
  for (let changed = true; changed; ) {
    changed = false;
    for (const declarator of declarators) {
      const name = declaredName(declarator);
      const init = field(declarator, "init");
      if (typeof name !== "string" || init === undefined || pageNames.has(name)) continue;
      if (holdsAwait(tree, init) || readsPageName(init)) {
        pageNames.add(name);
        changed = true;
      }
    }
  }
  /** A declaration's nodes, less those inside an await or a call that reads a page value. */
  const callerPart = (init: AstNode) => {
    const shielded = new Set<AstNode>();
    for (const node of within(tree, init))
      if (
        !shielded.has(node) &&
        (node.type === "AwaitExpression" ||
          (node.type === "CallExpression" && readsPageName(node)))
      )
        for (const inner of within(tree, node)) shielded.add(inner);
    return within(tree, init).filter((node) => !shielded.has(node));
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const declarator of declarators) {
      const name = declaredName(declarator);
      const init = field(declarator, "init");
      if (typeof name !== "string" || init === undefined) continue;
      const known = names.get(name) ?? new Set<number>();
      const before = known.size;
      for (const root of rootsIn(callerPart(init))) known.add(root);
      names.set(name, known);
      if (known.size > before) changed = true;
    }
  }
  return rootsOf;
};

/** A string's static text: its literal parts, with any other part left out. */
const staticText = (node: AstNode | undefined): string => {
  if (node === undefined) return "";
  if (node.type === "Literal") return textOf(node) ?? "";
  if (node.type === "TemplateLiteral")
    return fields(node, "quasis")
      .map((quasi) => (quasi === undefined ? "" : (textOf(quasi) ?? "")))
      .join("");
  if (node.type === "BinaryExpression" && attribute(node, "operator") === "+")
    return staticText(field(node, "left")) + staticText(field(node, "right"));
  return node.type === "ParenthesizedExpression" ? staticText(field(node, "expression")) : "";
};

/** A property of an object literal by its key, shorthand `{ name }` included. */
const objectProperty = (object: AstNode | undefined, key: string) =>
  object?.type === "ObjectExpression"
    ? fields(object, "properties").find(
        (property) =>
          plainPropertyKey(property) === key ||
          (property?.type === "Property" &&
            attribute(property, "shorthand") === true &&
            nameOf(field(property, "key")) === key),
      )
    : undefined;

/** A plain member's property name, such as `click` in `option.click`. */
const propertyName = (member: AstNode | undefined) => {
  const name = memberName(member);
  return typeof name === "string" ? name : undefined;
};

const methodCall = (call: AstNode) => {
  const callee = field(call, "callee");
  return call.type === "CallExpression" && callee?.type === "MemberExpression"
    ? { name: propertyName(callee), receiver: field(callee, "object") }
    : undefined;
};

/** Whether a locator chain is found within a listbox, a menu or one of their choices. */
const inList = (
  node: AstNode | undefined,
  listNames: ReadonlySet<string>,
  depth = 0,
): boolean => {
  if (node === undefined || depth > 32) return false;
  if (node.type === "ParenthesizedExpression" || node.type === "AwaitExpression")
    return inList(field(node, "expression") ?? field(node, "argument"), listNames, depth + 1);
  const name = nameOf(node);
  if (typeof name === "string") return listNames.has(name);
  const method = methodCall(node);
  if (method === undefined) return false;
  const [first] = fields(node, "arguments");
  if (method.name === "getByRole" && listRoles.has(staticText(first))) return true;
  if (method.name === "locator" && listRoleSelector.test(`${staticText(first)} `)) return true;
  return inList(method.receiver, listNames, depth + 1);
};

/** The caller values a locator call finds a list's choice by; empty for any other call. */
const choiceRoots = (
  call: AstNode,
  rootsOf: (node: AstNode) => ReadonlySet<number>,
  listNames: ReadonlySet<string>,
): ReadonlySet<number> => {
  const method = methodCall(call);
  if (method === undefined) return new Set();
  const [first, second] = fields(call, "arguments");
  const valueOf = (property: AstNode | undefined) =>
    property === undefined ? new Set<number>() : rootsOf(property);
  if (method.name === "getByRole")
    return optionRoles.has(staticText(first))
      ? valueOf(field(objectProperty(second, "name"), "value"))
      : new Set();
  if (method.name !== undefined && findsByValue.has(method.name))
    return first !== undefined && inList(method.receiver, listNames) ? rootsOf(first) : new Set();
  if (method.name === "locator") {
    const scoped =
      listRoleSelector.test(`${staticText(first)} `) || inList(method.receiver, listNames);
    if (!scoped) return new Set();
    return new Set([
      ...(first === undefined ? [] : rootsOf(first)),
      ...valueOf(field(objectProperty(second, "hasText"), "value")),
    ]);
  }
  if (method.name === "filter")
    return inList(method.receiver, listNames)
      ? valueOf(field(objectProperty(first, "hasText"), "value"))
      : new Set();
  return new Set();
};

type Use =
  | { readonly kind: "action"; readonly call: AstNode }
  | { readonly kind: "variable"; readonly name: string }
  | { readonly kind: "other" };

/** What code does with a locator: clicks it, keeps it in a variable, or uses it otherwise. */
const useOf = (tree: Tree, locator: AstNode): Use => {
  let node = locator;
  for (;;) {
    const holder = tree.parent(node);
    if (holder === undefined) return { kind: "other" };
    if (holder.node.type === "ParenthesizedExpression") {
      node = holder.node;
      continue;
    }
    if (holder.node.type === "VariableDeclarator" && holder.key === "init") {
      const name = declaredName(holder.node);
      return typeof name === "string" ? { kind: "variable", name } : { kind: "other" };
    }
    if (holder.node.type !== "MemberExpression" || holder.key !== "object") return { kind: "other" };
    const name = propertyName(holder.node);
    const call = tree.parent(holder.node);
    if (call?.node.type !== "CallExpression" || call.key !== "callee" || name === undefined)
      return { kind: "other" };
    if (actions.has(name)) return { kind: "action", call: call.node };
    if (!narrowing.has(name)) return { kind: "other" };
    node = call.node;
  }
};

/** The clicks in one Playwright code's tree that no earlier look at their caller value excuses. */
const uncheckedClicks = (tree: Tree, seed: (node: AstNode) => readonly number[]) => {
  const rootsOf = callerNames(tree, seed);
  const listNames = new Set<string>();
  const declarators = tree.nodes.filter((node) => node.type === "VariableDeclarator");
  for (let changed = true; changed; ) {
    changed = false;
    for (const declarator of declarators) {
      const name = declaredName(declarator);
      if (typeof name !== "string" || listNames.has(name)) continue;
      if (inList(field(declarator, "init"), listNames)) {
        listNames.add(name);
        changed = true;
      }
    }
  }
  // Where code looks at a caller value before it clicks, by root: a helper anywhere counts.
  const looked: { readonly root: number; readonly at: number }[] = [];
  const look = (roots: ReadonlySet<number>, at: number) => {
    for (const root of roots) looked.push({ root, at });
  };
  const clicks: { readonly roots: ReadonlySet<number>; readonly call: AstNode }[] = [];
  const references = (name: string) =>
    tree.nodes.filter(
      (node) =>
        nameOf(node) === name &&
        isReference(tree, node) &&
        !(tree.parent(node)?.node.type === "VariableDeclarator" && tree.parent(node)?.key === "id"),
    );
  for (const node of tree.nodes) {
    if (node.type === "BinaryExpression" && comparisons.has(String(attribute(node, "operator")))) {
      look(rootsOf(node), node.start);
      continue;
    }
    if (node.type !== "CallExpression") continue;
    const callee = field(node, "callee");
    const args = fields(node, "arguments").filter((arg) => arg !== undefined);
    const helper = nameOf(callee);
    if (typeof helper === "string" && pickerHelpers.has(helper))
      for (const arg of args) look(rootsOf(arg), -1);
    const method = methodCall(node);
    if (method?.name !== undefined && lookups.has(method.name))
      for (const arg of args) look(rootsOf(arg), node.start);
    const roots = choiceRoots(node, rootsOf, listNames);
    if (roots.size === 0) continue;
    // A locator that a `filter` by the caller's text narrows is that filter's to judge.
    const outer = tree.parent(node);
    const narrowed = outer === undefined ? undefined : tree.parent(outer.node);
    if (
      outer?.node.type === "MemberExpression" &&
      outer.key === "object" &&
      propertyName(outer.node) === "filter" &&
      narrowed?.node.type === "CallExpression" &&
      choiceRoots(narrowed.node, rootsOf, listNames).size > 0
    )
      continue;
    const use = useOf(tree, node);
    if (use.kind === "action") clicks.push({ roots, call: use.call });
    else if (use.kind === "other") look(roots, node.start);
    else {
      const uses = references(use.name).map((reference) => ({
        at: reference.start,
        use: useOf(tree, reference),
      }));
      const firstLook = Math.min(
        ...uses.flatMap(({ at, use: held }) => (held.kind === "action" ? [] : [at])),
      );
      for (const { use: held } of uses)
        if (held.kind === "action" && !(firstLook < held.call.start))
          clicks.push({ roots, call: held.call });
    }
  }
  return clicks
    .filter(
      ({ roots, call }) =>
        ![...roots].some((root) =>
          looked.some((entry) => entry.root === root && entry.at < call.start),
        ),
    )
    .map(({ call }) => call)
    .sort((left, right) => left.start - right.start);
};

/** The Playwright code a template literal holds, each `${…}` a marker, mapped back to the file. */
const templateCode = (template: AstNode, source: string, caller: (expression: AstNode) => boolean) => {
  const expressions = fields(template, "expressions");
  let code = "";
  const segments: { codeStart: number; sourceStart: number; length: number }[] = [];
  for (const [index, quasi] of fields(template, "quasis").entries()) {
    const { cooked } = quasiText(quasi);
    if (quasi === undefined || cooked === undefined) return undefined;
    // A TypeScript parse starts a template element at its opening "`" or "}", a JavaScript one
    // after it.
    const sourceStart = source.startsWith(cooked, quasi.start) ? quasi.start : quasi.start + 1;
    // Only text the file holds as written maps back; escapes and CRLF line ends do not.
    if (source.slice(sourceStart, sourceStart + cooked.length) === cooked)
      segments.push({ codeStart: code.length, sourceStart, length: cooked.length });
    code += cooked;
    const expression = expressions[index];
    if (index < expressions.length)
      code +=
        expression !== undefined && caller(expression) ? callerMarker(index) : otherMarker(index);
  }
  const offset = (at: number) => {
    const segment = segments.find(
      (candidate) => candidate.codeStart <= at && at <= candidate.codeStart + candidate.length,
    );
    return segment === undefined ? undefined : segment.sourceStart + at - segment.codeStart;
  };
  return { code, offset };
};

/** The markers a node of Playwright code holds, as an identifier or inside a string. */
const markersIn = (node: AstNode): readonly number[] => {
  const text = nameOf(node) ?? textOf(node);
  return typeof text === "string"
    ? [...text.matchAll(callerMarkers)].map((match) => Number(match[1]))
    : [];
};

const byteOffset = (source: string, at: number) => Buffer.byteLength(source.slice(0, at));

/**
 * Each click in a bundle file on a list's or menu's choice found by the caller's value with no
 * look first that the site offers it. Only JavaScript and TypeScript files hold one; a file that
 * does not parse holds none.
 */
export const callerValuePicks = (path: string, source: string): readonly CallerValuePick[] => {
  const syntax = sourceSyntax(path);
  if (syntax === undefined || !/option|menuitem|listbox|menu/u.test(source)) return [];
  const tree = parseTree(source, syntax === "typescript" ? "ts" : "js");
  if (tree === undefined) return [];
  // The operation's `input` and what code derives from it without awaiting anything.
  const outerRoots = callerNames(tree, (node) =>
    (nameOf(node) === "input" && isReference(tree, node)) || propertyName(node) === "input"
      ? [0]
      : [],
  );
  // Code that looks the caller's value up in a list before it runs Playwright code checks there.
  const outerLooks = tree.nodes.flatMap((node) => {
    const method = methodCall(node);
    return method?.name !== undefined &&
      lookups.has(method.name) &&
      fields(node, "arguments").some((arg) => arg !== undefined && outerRoots(arg).size > 0)
      ? [node.start]
      : [];
  });
  return tree.nodes.flatMap((template) => {
    if (template.type !== "TemplateLiteral" || fields(template, "expressions").length === 0)
      return [];
    if (outerLooks.some((at) => at < template.start)) return [];
    const kernel = templateCode(template, source, (expression) => outerRoots(expression).size > 0);
    if (kernel === undefined || !holdsCallerMarker.test(kernel.code) || !/option|menu|listbox/u.test(kernel.code))
      return [];
    const inner = parseTree(`${codePrefix}${kernel.code}\n})`, "js");
    if (inner === undefined) return [];
    return uncheckedClicks(inner, markersIn).map((call) => {
      const start = kernel.offset(call.start - codePrefix.length);
      const end = kernel.offset(call.end - codePrefix.length);
      const [from, to] =
        start === undefined || end === undefined || end <= start
          ? [template.start, template.end]
          : [start, end];
      return { path, byteStart: byteOffset(source, from), byteEnd: byteOffset(source, to) };
    });
  });
};

/** The finding's words: what the click risks and the fix, without the file's text. */
export const callerValuePickExplanation =
  "Own picker: this clicks a list or menu option found by the caller's value, with no pickValue and no check first that the site offers that value. A value the site doesn't list leaves the locator empty, so the click waits out its timeout and the tool fails with a timeout instead of refusing. Choose it with pickValue and throw pickRefusal(outcome, field) when it returns picked: false, which lists the options the site offers. Only for a control pickValue was seen failing on, check the option first, such as with count() or waitForOutcome, and refuse with the options the page lists.";
