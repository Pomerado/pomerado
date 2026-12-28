/**
 * Supply-chain check for GitHub Actions workflows, run by `pnpm test`.
 *
 * A tag or branch can be moved to other code after review, so everything a workflow runs from
 * outside this repository names the exact content it runs:
 *
 * - `uses:` names a full 40-character commit SHA, such as `actions/checkout@<sha> # v7.0.1`. A local
 *   `./` action or reusable workflow is reviewed with the change, and a `docker://` image needs an
 *   `@sha256:` digest.
 * - A job's `container:` or a service's `image:` names an `@sha256:` digest.
 * - No step pipes a download into a shell, such as `curl ... | bash`. Download a pinned version
 *   and check its SHA-256 before running it, as the gitleaks step in check.yml does.
 *
 * Each step is checked too:
 *
 * - Every `actions/checkout` sets `persist-credentials: false`, so the job's token isn't left in
 *   `.git/config` for the steps after it.
 * - Every `actions/setup-node` has its own `timeout-minutes`, and comes as a pair: a first try with
 *   an `id` and `continue-on-error: true`, then a second try that runs only
 *   `if: steps.<id>.outcome != 'success'`, or `if: (<first try's if>) && steps.<id>.outcome !=
 *   'success'` when the first try has an `if:` of its own, since a skipped try's outcome is
 *   `skipped`. The two are the same apart from `name`, `id`, `if` and `continue-on-error`, so a
 *   retry never installs another Node. check.yml says why.
 * - A workflow step that uses a local `./` action comes after an `actions/checkout` in its job
 *   that runs whenever the step does, with no `if:` or the step's own, and isn't sparse, so the
 *   action's files are there.
 *
 * It reads `.github/workflows/`, `.github/actions/` and a root `action.yml`, one line at a time.
 *
 * Usage, from the repository root:
 *   node tools/check-workflows.ts
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

export interface Finding {
  readonly path: string;
  /** 1-based. */
  readonly line: number;
  readonly message: string;
}

const commit = /^[^@\s]+@[0-9a-f]{40}$/;
const digest = /@sha256:[0-9a-f]{64}$/;
const uses = /^\s*(?:-\s+)?uses:\s*(.*)$/;
const image = /^\s*(?:-\s+)?(?:container|image):\s*(.*)$/;
const pipedDownload = [
  /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:env\s+)?(?:\S*\/)?(?:ba|z|da|k)?sh\b/,
  /\b(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*<\(\s*(?:curl|wget)\b/,
  /\b(?:ba|z|da|k)?sh\s+-c\s+["']?\$\(\s*(?:curl|wget)\b/,
];

/** The value of a YAML scalar on one line, without quotes or a trailing comment. */
const scalar = (value: string): string => {
  const trimmed = value.trim();
  const quoted = /^(["'])(.*?)\1/.exec(trimmed);
  if (quoted) return quoted[2] ?? "";
  return trimmed.replace(/\s+#.*$/, "").trim();
};

const usesProblem = (reference: string): string | undefined => {
  if (reference.startsWith("./")) return undefined;
  if (reference.startsWith("docker://"))
    return digest.test(reference)
      ? undefined
      : `uses ${reference}, which must name an @sha256: digest`;
  return commit.test(reference)
    ? undefined
    : `uses ${reference}, which must be pinned to a full 40-character commit SHA`;
};

export function scanWorkflowText(path: string, text: string): Finding[] {
  const findings: Finding[] = [];
  text.split("\n").forEach((content, index) => {
    if (/^\s*#/.test(content)) return;
    const add = (message: string): void => {
      findings.push({ path, line: index + 1, message });
    };
    const reference = uses.exec(content);
    if (reference) {
      const problem = usesProblem(scalar(reference[1] ?? ""));
      if (problem) add(problem);
    }
    const named = image.exec(content);
    if (named) {
      const value = scalar(named[1] ?? "");
      // An empty value opens a mapping, whose own `image:` line is checked. An expression is
      // resolved at run time, from inputs this check can't see.
      if (value !== "" && !value.includes("${{") && !digest.test(value))
        add(`runs image ${value}, which must name an @sha256: digest`);
    }
    if (pipedDownload.some((pattern) => pattern.test(content)))
      add("pipes a download into a shell; pin its version and check its SHA-256 before running it");
  });
  return findings;
}

interface Step {
  /** 1-based line of its `uses:`, or of its first line. */
  readonly line: number;
  /** Each of its keys' values, as `scalar` reads them. */
  readonly keys: ReadonlyMap<string, string>;
  /** Each `with:` input's value. */
  readonly inputs: ReadonlyMap<string, string>;
  /** Its keys' lines, sorted by key, leaving out the keys two tries of one step may differ in. */
  readonly body: string;
}

interface Line {
  readonly content: string;
  /** 1-based. */
  readonly at: number;
}

const depth = (content: string): number => content.length - content.trimStart().length;
const key = /^([\w-]+):(?:\s+(.*))?$/;
const triesDiffer = new Set(["name", "id", "if", "continue-on-error"]);

const readStep = (lines: readonly Line[]): Step => {
  const keys = new Map<string, string>();
  const inputs = new Map<string, string>();
  const entries: { key: string; lines: string[] }[] = [];
  let line = lines[0]?.at ?? 0;
  let indent: number | undefined;
  let inner: number | undefined;
  for (const [index, { content: raw, at }] of lines.entries()) {
    // The dash opens the step. Read as a space, it leaves the first key where the others sit.
    const content = index === 0 ? raw.replace("-", " ") : raw;
    if (content.trim() === "") continue;
    indent ??= depth(content);
    const pair = key.exec(content.trim());
    if (pair && depth(content) === indent) {
      const name = pair[1] ?? "";
      keys.set(name, scalar(pair[2] ?? ""));
      if (name === "uses") line = at;
      entries.push({ key: name, lines: [] });
      inner = undefined;
    } else if (entries.at(-1)?.key === "with") {
      inner ??= depth(content);
      if (pair && depth(content) === inner) inputs.set(pair[1] ?? "", scalar(pair[2] ?? ""));
    }
    entries.at(-1)?.lines.push(content.slice(indent).trimEnd());
  }
  const body = entries
    .filter((entry) => !triesDiffer.has(entry.key))
    .map((entry) => entry.lines.join("\n"))
    .sort()
    .join("\n");
  return { line, keys, inputs, body };
};

/** Each `steps:` list's steps, read by indentation. Comment lines are left out. */
const stepLists = (text: string): Step[][] => {
  const all = text.split("\n");
  const lists: Step[][] = [];
  all.forEach((content, index) => {
    const opener = /^(\s*)steps:\s*(?:#.*)?$/.exec(content);
    if (!opener) return;
    const steps: Line[][] = [];
    let item: number | undefined;
    for (let next = index + 1; next < all.length; next++) {
      const text = all[next] ?? "";
      if (text.trim() === "" || /^\s*#/.test(text)) continue;
      const dash = /^\s*-(?:\s|$)/.test(text);
      if (item === undefined) {
        if (!dash || depth(text) < (opener[1] ?? "").length) break;
        item = depth(text);
      }
      if (depth(text) < item || (depth(text) === item && !dash)) break;
      if (depth(text) === item) steps.push([]);
      steps.at(-1)?.push({ content: text, at: next + 1 });
    }
    lists.push(steps.map(readStep));
  });
  return lists;
};

const checkout = (step: Step | undefined): boolean =>
  (step?.keys.get("uses") ?? "").startsWith("actions/checkout@");
const setupNode = (step: Step | undefined): boolean =>
  (step?.keys.get("uses") ?? "").startsWith("actions/setup-node@");
const firstTry = (step: Step | undefined): boolean =>
  setupNode(step) && step?.keys.get("continue-on-error") === "true";

/** The steps' findings in a workflow or action: checkouts, local actions and setup-node pairs. */
export function scanWorkflowSteps(path: string, text: string): Finding[] {
  const findings: Finding[] = [];
  // A composite action has no job of its own: the job that calls it checks out the repository.
  const workflow = /^jobs:/m.test(text);
  for (const steps of stepLists(text))
    steps.forEach((step, index) => {
      const add = (message: string): void => {
        findings.push({ path, line: step.line, message });
      };
      const reference = step.keys.get("uses") ?? "";
      if (checkout(step) && step.inputs.get("persist-credentials") !== "false")
        add("checks out without persist-credentials: false, which leaves the token in .git/config");
      if (
        workflow &&
        reference.startsWith("./") &&
        !steps
          .slice(0, index)
          .some(
            (earlier) =>
              checkout(earlier) &&
              !earlier.inputs.has("sparse-checkout") &&
              (!earlier.keys.has("if") || earlier.keys.get("if") === step.keys.get("if")),
          )
      )
        add(
          `uses ${reference} with no checkout before it that runs whenever it does and isn't ` +
            "sparse, so the action's files may not be there",
        );
      if (!setupNode(step)) return;
      if (!step.keys.has("timeout-minutes"))
        add("runs actions/setup-node with no timeout-minutes of its own");
      const before = steps[index - 1];
      if (firstTry(step)) {
        if (!setupNode(steps[index + 1]))
          add("is a first setup-node try with continue-on-error, so a second try must follow it");
      } else if (firstTry(before)) {
        const outcome = `steps.${before?.keys.get("id") ?? "<id>"}.outcome != 'success'`;
        // A skipped first try's outcome is `skipped`, so the second keeps the first's condition.
        const own = before?.keys.get("if")?.replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
        const condition = own === undefined ? outcome : `(${own}) && ${outcome}`;
        if (step.keys.get("if") !== condition)
          add(`is a second setup-node try, which must run only if: ${condition}`);
        if (step.body !== before?.body)
          add("differs from its first try in more than name, id, if and continue-on-error");
      } else
        add(
          "runs actions/setup-node with no second try; pair it with one as check.yml does, " +
            "after a first try with an id and continue-on-error: true",
        );
    });
  return findings;
}

const yamlFiles = (directory: string): string[] =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter((name) => /\.ya?ml$/.test(name))
        .map((name) => join(directory, name))
    : [];

export function scanWorkflows(root: string): Finding[] {
  const files = [
    ...yamlFiles(join(root, ".github", "workflows")),
    ...yamlFiles(join(root, ".github", "actions")),
    ...["action.yml", "action.yaml"].map((name) => join(root, name)).filter(existsSync),
  ];
  return files.flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return [
      ...scanWorkflowText(relative(root, file), text),
      ...scanWorkflowSteps(relative(root, file), text),
    ];
  });
}

const main = (): number => {
  const findings = scanWorkflows(process.cwd());
  for (const finding of findings)
    process.stdout.write(`${finding.path}:${finding.line}: ${finding.message}\n`);
  if (findings.length > 0) {
    process.stdout.write(`Workflow check: ${findings.length} finding(s).\n`);
    return 1;
  }
  process.stdout.write("Workflow check: no findings.\n");
  return 0;
};

if (import.meta.main) process.exitCode = main();
