import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import type { SkillDescriptor } from "@openai/agents/sandbox";
import { Effect, Either, JSONSchema, Schema } from "effect";
import { expect, it } from "vitest";
import parser from "../../authoring/examples/parser.js";
import { detailNavigation } from "../../authoring/examples/navigation.js";
import authEntry from "../../authoring/examples/auth-entry.js";
import bookSeat from "../../authoring/examples/caller-choice.js";
import dialogPicker from "../../authoring/examples/dialog-picker.js";
import placeOrder from "../../authoring/examples/write-session.js";
import { selectInvoiceLayout } from "../../authoring/examples/variants.js";
import {
  guardianPublicationPolicy,
  publicationApprovedChoicePolicy,
  publicationLiveTestsPolicy,
  publicationOutputPolicy,
  publicationWriteOutcomePolicy,
  publicationWritePathPolicy,
} from "../../src/guardian/publication.js";
import {
  guardianExecutionPolicy,
  nativeExecutionEnvironment,
} from "../../src/guardian/execution-policy.js";
import { ExecutionRequest } from "../../src/mint/contracts.js";
import { inputFeedbackInstruction } from "../../src/mint/input-feedback.js";
import {
  type AuthoringOptions,
  loadAuthoringSkills,
  loadWorkspaceGuide,
  skillReferenceFiles,
} from "../../src/mint/skills.js";
import { skillPagePath, skillReadLength } from "../../src/mint/workspace.js";
import { ExecutionContext, makeEffectJournal } from "../../src/runtime/context.js";
import { Deadline } from "../../src/runtime/deadline.js";
import { readBackMatches, sameText } from "../../src/runtime/text.js";
import { offlineKernel } from "../support/offline-kernel.js";
import { executeKernelOperation } from "../../src/runtime/kernel-operation-run.js";
import { runLocalOperation } from "../../src/execution/local-operation.js";
import { createLocalWorkspace } from "../../src/execution/local-workspace.js";

it("loads modular skill references and keeps auth discovery outside managed login", async () => {
  expect("websiteAuth" in authEntry).toBe(false);
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const skill = (name: string) => skills.find((entry) => entry.name === name);
  expect(new Set(skills.map((entry) => entry.name)).size).toBe(skills.length);
  // Host tool descriptions, failure guidance and AGENTS.md send the agent to these skills by path.
  for (const name of ["writes"]) expect(skill(name)).toBeDefined();
  expect(skill("writes")?.references).toHaveProperty("write-session.ts");
  expect(skill("writes")?.references).toHaveProperty("write-readback.ts");
  expect(skill("core")?.references).toHaveProperty("native-page.ts");
  expect(skill("core")?.references).toHaveProperty("navigation.ts");
  expect(skill("auth")?.references).toHaveProperty("auth-entry.ts");
  expect(skill("forms")?.references).toHaveProperty("custom-selection.ts");
  expect(skill("forms")?.references).toHaveProperty("dialog-picker.ts");
  expect(skill("caller-input")?.references).toHaveProperty("caller-choice.ts");
  // The testing skill is shared text; its capture reference is another host's.
  expect(skills.map((entry) => entry.name)).toStrictEqual([
    "core",
    "search",
    "auth",
    "testing",
    "pagination",
    "forms",
    "writes",
    "cart",
    "caller-input",
    "publication",
  ]);
  expect(skill("testing")?.references).toStrictEqual({});
});

/*
 * The shared text names a few skills and reference sections only another host installs, for
 * features the local minter's preamble tells it to ignore: browser recovery, offline commands,
 * captures and maintenance. Every other name loads or installs locally.
 */
const hostedOnlyGuides = new Set([
  ".agents/browser-recovery/SKILL.md",
  "reference/offline-commands.md",
  "reference/captures.md",
  "reference/maintenance.md",
]);

it("names only skills that load and workspace sections that install, or hosted-only ones", async () => {
  const skills = new Set(
    (await Effect.runPromise(loadAuthoringSkills("typescript/authoring"))).map(
      (skill) => skill.name,
    ),
  );
  const guide = await Effect.runPromise(loadWorkspaceGuide("typescript/authoring"));
  expect(guide.files.get("AGENTS.md")).toBe(guide.instructions);
  const hostedNamed = new Set<string>();
  for (const text of guide.files.values()) {
    for (const [path, name = ""] of text.matchAll(/\.agents\/([a-z-]+)\/SKILL\.md/gu))
      if (hostedOnlyGuides.has(path)) hostedNamed.add(path);
      else expect(skills).toContain(name);
    for (const [path] of text.matchAll(/reference\/[a-z-]+\.md/gu))
      if (hostedOnlyGuides.has(path)) hostedNamed.add(path);
      else expect(guide.files.has(path)).toBe(true);
  }
  // A hosted-only name that loads locally, or that no shared text names, is a stale entry.
  expect([...hostedNamed].sort()).toStrictEqual([...hostedOnlyGuides].sort());
  for (const path of hostedOnlyGuides) {
    expect(guide.files.has(path)).toBe(false);
    expect(skills.has(/^\.agents\/([a-z-]+)\//u.exec(path)?.[1] ?? "")).toBe(false);
  }
});

const sectionMarker =
  /<!-- pomerado:section ([a-z0-9.-]+)(?: -->|:start\n[\s\S]*?\npomerado:section \1:end -->)/g;

const authoringCopy = async (edit: (path: string, text: string) => string) => {
  const root = await mkdtemp(join(tmpdir(), "pomerado-authoring-"));
  await cp("typescript/authoring", root, { recursive: true });
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }))
    if (entry.isFile() && entry.name.endsWith(".md")) {
      const path = join(entry.parentPath, entry.name);
      await writeFile(path, edit(path, await readFile(path, "utf8")));
    }
  return root;
};

/** What a host that supplies its own text does first: every section gets the host's text. */
const composeHostText = (text: string) =>
  text.replace(sectionMarker, (_match, id: string) => `host text for ${id}`);

const contents = (skills: readonly SkillDescriptor[]) =>
  skills.map((skill) => {
    if (!(skill.content instanceof Uint8Array)) throw new Error(`${skill.name} is not bytes`);
    return new TextDecoder().decode(skill.content);
  });

/*
 * The minter reads the publication review's rules for live tests and output while it explores, so
 * it gathers that evidence before its first publication instead of learning it from a denial. The
 * file is the text the review reads, so a policy change reaches the minter in the same release.
 */
it("installs the publication review's test, output and write path rules for the minter", async () => {
  const rules = `${publicationLiveTestsPolicy}\n\n${publicationOutputPolicy}\n\n${publicationWriteOutcomePolicy} ${publicationWritePathPolicy}`;
  for (const part of [
    publicationLiveTestsPolicy,
    publicationOutputPolicy,
    publicationWriteOutcomePolicy,
    publicationWritePathPolicy,
  ])
    expect(guardianPublicationPolicy).toContain(part);
  const root = await authoringCopy((_path, text) => composeHostText(text));
  try {
    // Every host gets the same file, whether it loads standalone text or composes its own.
    for (const guide of [
      await Effect.runPromise(loadWorkspaceGuide("typescript/authoring")),
      await Effect.runPromise(loadWorkspaceGuide(root, (text) => text)),
    ]) {
      expect(guide.files.get("reference/publication-review.md")).toBe(rules);
      expect(guide.instructions).toContain(
        "- `reference/publication-review.md` holds the rules Guardian's publication review applies",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("loads standalone text by default", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const guide = await Effect.runPromise(loadWorkspaceGuide("typescript/authoring"));
  for (const text of [...contents(skills), ...guide.files.values()])
    expect(text).not.toContain("<!-- pomerado:");
});

/*
 * One read_source of a skill page returns at most `skillReadLength` UTF-16 code units, the unit it
 * slices in, and a model that never follows `nextOffset` misses every rule past that. Each page
 * that read returns fits in one read, as the local host renders it and with the search URL fast
 * path on. The workspace AGENTS.md is the model's instructions, sent whole every turn, so the cap
 * never applies to it.
 */
it("keeps every skill page within one skill read", async () => {
  const over: string[] = [];
  for (const [render, options] of [
    ["", {}],
    ["fast path ", { searchUrlFastPath: true }],
  ] as const) {
    const skills = await Effect.runPromise(
      loadAuthoringSkills("typescript/authoring", undefined, options),
    );
    const pages = [...skillReferenceFiles(skills)].filter(([path]) => skillPagePath.test(path));
    expect(pages).toHaveLength(skills.length);
    for (const [path, text] of pages)
      if (text.length > skillReadLength) over.push(`${render}${path}: ${text.length}`);
  }
  expect(over).toStrictEqual([]);
});

it("reads every skill and guide file through a host's render, with its key", async () => {
  const root = await authoringCopy((_path, text) => composeHostText(text));
  const keys: string[] = [];
  // A host that composed the directory keeps its text and refuses any section it left.
  const composed = (text: string, sectionKey: string) => {
    keys.push(sectionKey);
    if (text.includes("pomerado:")) throw new Error("Uncomposed section");
    return text;
  };
  try {
    const skills = await Effect.runPromise(loadAuthoringSkills(root, composed));
    const guide = await Effect.runPromise(loadWorkspaceGuide(root, composed));
    for (const [index, skill] of skills.entries())
      expect(contents(skills)[index]).toBe(
        await readFile(join(root, skill.name, "SKILL.md"), "utf8"),
      );
    expect(guide.instructions).toBe(await readFile(join(root, "workspace/AGENTS.md"), "utf8"));
    expect(guide.instructions).toContain("host text for ");
    // Skills load concurrently, so their keys arrive in any order before the guide's.
    expect(keys.slice(0, skills.length).sort()).toEqual(skills.map((skill) => skill.name).sort());
    expect(keys.slice(skills.length)).toEqual(["agents", "guide"]);
    const refused = { _tag: "Left", left: { code: "Unavailable" } };
    expect(
      await Effect.runPromise(Effect.either(loadAuthoringSkills("typescript/authoring", composed))),
    ).toMatchObject(refused);
    expect(
      await Effect.runPromise(Effect.either(loadWorkspaceGuide("typescript/authoring", composed))),
    ).toMatchObject(refused);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/*
 * Guidance about the operation SDK, schemas, page readiness, sign-in, caller questions, forms,
 * pagination and writes is shared text, so a host that composes its own text into the named
 * sections keeps it, and the local host reads it too. One line from each shared place, with its
 * whitespace collapsed.
 */
const sharedGuidance: readonly (readonly [string, string])[] = [
  [
    "core",
    "A `secret` answer comes back as a handle such as `{{secret.s1}}`, never the value, which you never see.",
  ],
  [
    "core",
    "An operation is `defineOperation({ name, input, output }, async ({ kernel, sessionId, siteOrigin, siteDomain, input, decideDialog, ask, waitPastChallenge, verified, remainingMs, errors }) => ...)`.",
  ],
  ["core", "- Make one execute call per operation."],
  ["core", "- The code works for every value the schema accepts."],
  [
    "core",
    "- Match the caller's proper nouns, such as places, venues and company names, with a fuzzy match that accepts the usual forms of the same name, such as a name with or without its accents (Abaca for Abacá), or a city alone or with its state and country after a comma. Never require an exact match. A name with words added or dropped is a looser match, which a read picks and a write asks about, as above. A name input accepts the names the tool itself returns, and an exact site name beats a longer one that contains it. `sameText` from `pomerado/runtime` matches a name that differs only in case, accents, spacing, apostrophes, & for and, periods, commas or hyphens, or in a word the site writes short, such as St-Jean for Saint-Jean, but not one with a word added or dropped. Prefer it for confirming the pick, so the read-back agrees with the choice, but not for choosing from a list, where a short label can match a longer name it isn't, such as UK for Ukraine. When more than one option matches equally, a read may take the first in the site's order and return the one it used, as the site labels it; a write asks the caller to choose among them with a declared choice question, or refuses with `InvalidInput`, `field` that input and `available` listing each match, each selecting exactly one, before any commit mark. The same option listed more than once is one match. Prefer taking its listing from context: the group the page still needs filled, else the one with no extra price, else the first; return the one used, as the site labels it, with its group, and ask before taking one that may cost more than another. An address, pickup or drop-off value is the exception: only the address helpers choose it (above).",
  ],
  // A value the caller names goes through the site's own search, not only a menu the page shows.
  [
    "core",
    "- Look up anything the caller names that the site can search, such as a place, business, product, provider or record, through the site's own search, typeahead or picker, rather than matching only the options the page already shows, such as a menu of popular choices or the page's buttons, or a list or aliases of your own: the site's search finds what no menu lists. Trying the shown options first is fine when the tool falls back to that search for any other value. When the site's only control for the value is a fixed list, the input is an enum of that list, as above. In a signed-in tool where adding an entry saves it to the account, such as a new address or payee, matching the account's saved entries is fine.",
  ],
  ["search", "Look up a value the caller names as the core skill's input schema says."],
  ["core", "Take the site origin from the context's `siteOrigin`."],
  ["core", "The tools and the files you may edit are in `AGENTS.md`."],
  ["core", "Read their bodies only when useful."],
  [
    "core",
    "Inspect login markup using reviewed read-only `explore` without private credential injection.",
  ],
  ["core", "Only the host requests website credentials, and only during `authenticate`."],
  ["auth", "Sign-in pages are often slow, and the next screen can take a while to show."],
  [
    "auth",
    "After a step whose submit the host clicked, its result names `captures/after-submit/<step>.json` (`nextScreen`)",
  ],
  // A run on a saved session can start past a chooser that shows right after sign-in, so the build
  // exercises a chooser step from both starts.
  [
    "auth",
    "Record an authorized choice and its following Continue as separate steps. Prefer exercising a chooser step from both starts in the build, right after a sign-in and from a saved session already past the chooser.",
  ],
  [
    "caller-input",
    "Use a published input instead whenever the value is stable and the caller can supply it up front",
  ],
  ["caller-input", "One ask takes up to eight questions, with up to 50 options per choice."],
  [
    "caller-input",
    "A read build's example run, or a write build's `act` step, asks the build's owner through the same request",
  ],
  [
    "forms",
    "Derive `getByRole` names from a scoped `locator.ariaSnapshot()` or a retained ARIA snapshot.",
  ],
  ["forms", "Preserve add/replace and single/multiple intent."],
  ["forms", "- Walk every step for real, in the session, with the caller's values."],
  [
    "pagination",
    "Spread `listInputFields` into the input schema's fields and `listOutputFields` into the output schema's",
  ],
  ["pagination", "Never recreate a hold, draft, upload, payment token or write in order to page."],
  // A request for the whole list in one result still gets one page per call, so a call never
  // reads every page of a long list at once.
  [
    "pagination",
    "returns one page per call and a cursor for the next, even when the request asks for the whole list in one result.",
  ],
  ["writes", "A write build changes something real on the caller's account"],
  ["writes", "Prefer confirming the write from its commit request."],
  ["writes", "- When a read-back is needed, the first one that matches confirms the write; stop there."],
  ["writes", "- State from before the write never matches."],
  [
    "writes",
    "Write `src/tool.mjs`, the `playwright` version: a Kernel script running the whole flow",
  ],
  [
    "writes",
    "Call `finish_build` with entrypoint `src/tool.mjs` and the confirming step's `executionId`",
  ],
  [
    "workspace/AGENTS.md",
    "This file is the workspace `AGENTS.md`: the host loads it as your instructions on every turn",
  ],
  [
    "workspace/AGENTS.md",
    "**Load large content progressively.** Know a file's size before reading it:",
  ],
  [
    "workspace/AGENTS.md",
    "Follow these stages in order: 1. Discover the public login entry using execute purpose `explore` with `liveBrowser`.",
  ],
  [
    "workspace/AGENTS.md",
    "- When the execute receipt explicitly has `retryable:true` and `reviewDispatch:not_sent`, resubmit that same execution",
  ],
  [
    "workspace/AGENTS.md",
    "Give the evidence in `intent` and a plain one- or two-sentence `explanation` for the caller",
  ],
  ["workspace/AGENTS.md", "Do not manufacture success from model prose."],
  // Before publishing, a build looks over its own results, as a check of its own and never a hold.
  [
    "workspace/AGENTS.md",
    "Also look over the results your example and tests returned, and make sure they make sense.",
  ],
  [
    "publication",
    "Read this before your first `finish_build`. `finish_build` asks the host to review the current source and publish it against an execution that already ran",
  ],
  // One finish_build returns every refusal of its submission, so one round fixes them all.
  [
    "publication",
    "One result holds every refusal found in that submission: Guardian's findings, and in `alsoRefused` each other host refusal with its own `reason` and `instruction`.",
  ],
  [
    "publication",
    "- Published files are all of `src/`, the named entrypoints and any `explore/`, `test/` or `scratch/` module they import",
  ],
  ["publication", "## Never put these in published files"],
  [
    "testing",
    "Set `noMatch: true` for that fallback only if the host's publication rules explicitly accept it.",
  ],
  [
    "testing",
    "Observe the site's settled answer to that exact input or its own refusal at the field before choosing an expectation.",
  ],
  [
    "testing",
    "When no lookup applies or the host cannot run the case, do not invent a case, a new session or proof.",
  ],
  ["publication", "and untested (such as a later page or another layout, live)."],
  // A part of the output that only some inputs show, such as a date a record has only in one
  // state, may have no case that shows it, and the owner may have no input that does either. A
  // build that asked the owner for one and got none ended with no tool, so the publication skill
  // prefers listing that part as not tested and leaving it out of the description.
  [
    "publication",
    "When a claimed part of the output only appears for some inputs and no case you can run shows it, prefer listing it in `notTested` with the reason and leaving it out of the description. Prefer that over asking the owner for evidence they may not have.",
  ],
  [
    "publication",
    "| `reason` | `input_feedback_unresolved` | The feedback rounds are spent | End the attempt; do not execute again |",
  ],
  [
    "publication",
    "A rejection never authorizes repeating a claimed example or a write that may have committed.",
  ],
  [
    "workspace/AGENTS.md",
    "## Publication Read .agents/publication/SKILL.md before your first `finish_build`",
  ],
  [
    "workspace/AGENTS.md",
    "Keep the build's own execution and result separate from future code publication.",
  ],
  // A write proves itself with `verified()` and no argument, whatever it read back.
  [
    "core",
    "- After a write, call `verified()` with no argument just before returning, once a call has read the result back, either the site's confirmation for this submission or the saved state. Return the confirmation number or record in the output. Without it the write stays a possible effect.",
  ],
  // A browser version prefers the page's controls to URLs it builds, and opens a caller's URL on
  // the site unchanged.
  [
    "core",
    "For a detail read whose input is the record's page URL, check that it is https on the tool's site and open it unchanged.",
  ],
  [
    "workspace/AGENTS.md",
    "A URL the caller supplied, on the tool's site, may be opened unchanged: the build's start page, or a URL input such as a product or listing page, which a details tool takes as input and opens directly.",
  ],
  // A value the request gave that the site does not offer goes to the owner before the build ends.
  [
    "workspace/AGENTS.md",
    "ending, and the build goes on. Before ending blocked because a value the request gave is unavailable or invalid on the site, such as a time slot the site does not offer that day, a date outside its calendar or a name it does not list, ask the owner with `request_input` to revise it or stop, as the key rules say. End blocked only when they stop or their answer cannot be met either. A read whose bad value is its example's record proves the tool on another record first (\"Reads, writes and examples\"). In maintenance, follow the intake screen instead. Give the evidence in `intent`",
  ],
  // A form can open filled in from an earlier search, so the code first sets or clears every field
  // it fills. Only what the caller asked for decides whether a tool books or refuses, each check
  // guards the caller's request or the tool's own change and passes where the task went right,
  // every listed option gets read, a choice the site asks for first is an input, a repair fixes a broken input but keeps a caller's documented
  // design decision, a fix covers every required control the input has no value for rather than
  // the one that failed, and a format read from one sample breaks on the next value, so the
  // minter reads it off the page.
  [
    "core",
    "never just the example's value. The example's values are one case, never limits. A form can open filled in from an earlier search: first set or clear every field the code fills, and don't rely on what a field showed before. - Prefer keying only on what the caller asked for. A detail that changes from one listing to the next, such as a seating label or a room name, shouldn't decide whether the tool books or refuses unless the caller chose it. A tool's check guards what the caller asked for or what the tool itself changes: it proves the caller's request before the step it guards and the tool's own change after it, stops on anything else only for a problem the page shows, not for something it can't find, and passes on every page where the task went right. A write never stops on page state the caller did not ask for and its action does not depend on, and reads it as it is and reports it; its action depends on whether the site refuses it and, for a purchase, on what it buys and how many, each paid option, the price or total against a limit the caller set, the address, the payment and the final confirm with the items and total it showed. Compare a value with the caller's input only where the page shows it in full; a summary that shows only part of it is unknown, not a mismatch. Tax, fees or shipping can make an item's price differ between a purchase's pages, so never match its items across pages by price or refuse it only because their prices differ: the items, their options and quantities still have to match the request, and the caller's limit still caps its total. Don't require the page's text to match exactly: sites add to, shorten and reword their labels. A repair's first move on a check that stopped a run where the task went right is to loosen it, or remove it when it guards neither the caller's request nor the tool's own change, not to add another; a check on what a write's action depends on stays, and the repair fixes how it reads and matches the page. When a build, repair or change edits a tool, it may drop a check that repeats an earlier check of the same fact that the tool makes on every run that reaches it, with no action, navigation, reload or question between them. A re-check another skill asks for before a fill, a press or a commit is never such a repeat. Name in `finish_build` coverage each dropped check and the check that covers it. - Read results for every option the schema lists. When an option leads to a page with a different structure (other fields or sections), handle that layout too, and on a read signed out run it live as a test case (testing skill); an option that only reorders or filters the same rows needs no case of its own. Never return results for another option in its place. In a read, a choice the site asks for before it shows the data is an input too: left out, the tool returns the options the site offers instead of asking, and reads each option's data itself only when there are three or fewer in the call and its answer needs them all. - A repair that finds a declared input broken, never applied or always reported unsupported fixes it in the same repair, whether or not a caller is waiting. Keeping a tool's contract means every input and output it declares works, not leaving a broken one as it was. An input whose description starts \"By design:\" is applied in the use it records, a caller's decision: keep that use and its description word for word, and change them only after asking the same design question again (the input schema, \"Inputs that tailor the answer\"). - Prefer fixing the whole class of a failure over its one instance: when the page requires a control the input has no value for, prefer making every such control a declared caller question with the page's live options over throwing for it. - Never derive a format from one sample: not an input format, an element key, a selector, a URL path or a label. A key the page showed for the example's value says nothing about the next value, as when a calendar keyed December 3 as `12-3-2026` where the tool expected `12-03-2026`. Read the format off the page for the value you need, such as the day cell whose visible label or accessible name is the caller's date, or a key the page itself lists, never a key rebuilt from the one you saw. - Inputs are values a caller knows",
  ],
  // The minter reads the never-loosened needed values, the facts a caller could use, typed output
  // and kept rows before it writes the schema and the parser, so a fact the code could not read
  // fails the output check.
  [
    "core",
    "**Never loosen a value the request needs.** The values the request needs are each value it names, the record's identifier as the site shows it, and the context those depend on as the page shows it, such as dates, a party size or a location. Make each one required and non-null, typed so a value the code could not read fails the output check (`Schema.NonEmptyTrimmedString` for text, `Schema.Int` for a count), never optional, nullable or plain `Schema.Number`, whatever a description says, except as below, for a list item's fields other than its identity (List items, below) and for a write's record later cancelled, refunded or deleted (publication skill). A run whose output fails its schema goes to repair. - The owner may settle a different form for every run: in the request's own explicit words, in an answer to your design question or in a task update, such as blank fields returned as empty strings. Publication review honours that decision as stated. Build it that way, and say in the field's description what the owner chose. It never covers a value the page shows that the code failed to read, or anything personal or account-specific. - Type each output field as strictly as its value: required text is non-empty and trimmed (`Schema.NonEmptyTrimmedString`), a date or time keeps its `pattern`, and a field that reports an input's value reuses that input's enum or pattern. Make a needed value optional or nullable only where the page may genuinely not show it or the result may be unavailable, as below. Trim every string you return from the site: drop the spaces and line breaks at its ends, and keep everything inside it. - Outside a list's items, one exception is a record whose own page genuinely does not show the value, such as an item that is sold out and shows no amount, or a listing that shows no date yet. Then the value may be null only together with a field that says why, such as its availability, and both descriptions say so. In a new build, when the request asks for a value some records' own pages genuinely don't show, prefer returning it this way, as not shown and saying so, over refusing; a price limit's check and refusal, a shown total and a purchase's confirm keep their rules. - Another, in a list's items too: when a result reports an item, slot or date as unavailable, what a caller would act on, such as its quote, total or booking field, is null there, and the schema allows it. Return a price the page still lists for it, such as a general rate, in its own field described as a reference price, and keep the link to the record's own page. - Outside a list's items (List items, below), null never covers a needed value the page shows that the code failed to read: that throws `OperationFailure` naming it. Never turn a read of one that found nothing into null (`?.innerText ?? null`); a missing element is a failure, not an absence. - Before your first example, list the needed values. If the page may not show one, settle it then: find where the site shows it, on every layout its records use, or ask the owner. **Output fields.** Design the output for what a caller could use, and lean toward more fields and more information rather than the minimum: include the facts about each record or result that a caller could reasonably use to identify, choose, compare or act on it, not only the values the request names. Return what the site gives for finding, opening, acting on, changing or undoing each record the tool reads or makes, its identifiers, references and links, as the page or response shows them. What the site issues to the caller about the caller's own records is the caller's data, a link that carries a token included; only the caller's sign-in secrets and the session's credentials stay out of results. Leave out what is unrelated to the tool's purpose or of no use to a caller. - Keep each value's full displayed text. Read the element that holds the whole value, never a shorter or secondary one. When the page splits one value across elements, such as a maker line above a linked name or an author line above a title, return each part in its own field. Never drop either part. - Prefer a separate typed field for each fact over folding it into another field's text. Never derive a value the page does not show, and where it shows one, such as a total or the record's own id, return the page's value over one the tool computes or takes from another field. - A field that is not a needed value is nullable, and it is null exactly when this record does not show it, the result is unavailable as above or, in a list's item, it can't be read. - Never declare a field the code does not read. A field that is always null, empty or fixed is not a disclosed limit: read it from the page, or leave the field out.",
  ],
  // A list returns one page per call and a cursor to the next.
  [
    "core",
    "- A list that can run past one page returns one page per call and a cursor to the next, as the pagination skill says.",
  ],
  // Every field is read from the page on every run and typed as the page states it.
  [
    "core",
    "Then, for every field: - Prefer parsing what the page shows into typed fields over returning a result row, card or itinerary as one text blob or summary, and keep every result row of the main list the page shows, up to the call's `limit` (pagination skill). - A new tool's build sees only some of a list's rows, so type each row field other than the row's identity as `Schema.NullOr(...)` and pass it to `waitForRows` as `optional`; a row that lacks one stays in the list with that field null (List items, above). - Read every output from the page or response on every run, so every returned field has observable support: never a literal, a default you invented, or a constant `null`, `[]`, `false`, `0` or fixed label where the page can show the value. A flag or count whose read failed or was skipped is null, never `false` or `0`. A value the site doesn't show is null, never 0, even when its data holds a 0 for it; a value the site shows as 0 or free is 0. - Return `null` for a field that is not a needed value only when this record's page lacks it or, in a list's item, it can't be read, and an empty list only when the page shows none; never throw for either. When the code cannot read a value the request needs outside a list's items, throw `OperationFailure` naming it; never return a placeholder, a label or another record's value in its place. - One field per fact, as the page states it, and variants as the dimensions and values the page lists. - Prefer numbers for amounts and counts, ISO 8601 for dates and times and minutes for durations; type a date-only value as the runtime's `CalendarDate` (forms skill) and name its zone in its description. A value that does not parse cleanly may be the site's own text; return each time it holds as a timestamp too. Compare a site's date or time with today or now only in the site's or the place's zone, never UTC's: `todayIn` and `zonedTime` from `pomerado/runtime` give both. - Give each time its zone when you can: with a clock time alone, such as \"7:45 PM\" or \"12:38-12:59 AM\", a caller cannot tell which moment it is. Return it as a timestamp with its offset, with `zonedClock` from `pomerado/runtime` for a clock time the page shows, and name the IANA zone the site's text is in,",
  ],
  // Output a caller can filter and compare on is parsed into typed fields.
  [
    "publication",
    'did not return is refused (`contract_output_mismatch`). Values the request needs are required and non-null: never loosen one. Only a record whose own page shows no such value, or a quote, total or booking field for a result reported unavailable (core skill), may return null, together with a field saying why; a description never excuses a nullable needed value, and Guardian refuses a schema that makes one optional or nullable. A list\'s item is the exception: its fields a site might not show, other than its identity, are nullable, and Guardian refuses one that isn\'t, or a throw that fails the whole list over one item (core skill, list items). The one write exception: when the commit\'s own response or page shows the write went through, and a later read-back of that same record shows it cancelled, refunded or deleted, a value that read-back can no longer show may be optional, and the field\'s description says so. No output is a constant where the page shows a value, and titles and names are returned in full (core skill, output fields). - **Typed output.** Prefer parsing what the page shows into typed fields over returning a result row, card or itinerary as one text blob or summary. Give each fact a caller would filter, sort or compare its own field (core skill, output fields). A flight card reading "XX 234, 7:00 AM-3:31 PM, Nonstop, 5h 31m" should return `{ "flight_number": "XX 234", "departure_time": "2026-11-16T07:00:00-08:00", "arrival_time": "2026-11-16T15:31:00-05:00", "stops": 0, "duration_minutes": 331 }` rather than `{ "summary": "XX 234 7:00 AM ..." }`. The site\'s own text may stand in for one value that truly does not parse, with that field\'s description saying so; a record\'s whole text is only an `include` section (core skill, optional sections). - **Clean output.** Every string is clean displayed text: no code, styles, markup, template leftovers, control labels or repeated entries. `finish_build` refuses an example whose output holds code, styles, markup or template leftovers, and gives the publication review the host\'s other output checks as leads. Check each finding against the page and fix a wrong read in source. A check can be wrong: when a flagged value is correct as returned, such as code on a tool that returns code or the page\'s own text that only resembles code, name its path and check with the reason in `finish_build`\'s `outputOverrides`; Guardian checks the reason against the captures. A field that holds code or markup on purpose may instead declare it with `contentMediaType`, such as `text/javascript`, `text/css` or `text/html`: its findings then name that type and never block, and Guardian checks that the type fits what the field holds. - **Lists.** A tool that returns a list the site can run past one page takes `limit` and `cursor` and returns one page with `next_cursor` (pagination skill), or says the site shows the whole list at once. - **Inputs.**',
  ],
  // Rows a filter has not yet applied to are read too early, so the tool waits a bounded time for
  // most rows to pass and returns what is there after that.
  ["core", "After a search or a filter, use `waitForChange` on the rows you return"],
  // A reload after a choice such as a city can drop the search box's suggestions, so the tool
  // types into the box again.
  [
    "core",
    "After a step that reloads the page, such as choosing a city, prefer typing into the search box again when its suggestions still don't appear after the wait that passed the typing as `action`.",
  ],
  // A preselected option that only shares the caller's data, tracks or signs up for marketing is
  // turned off on every run, with no input and no question.
  ["core", "- Turn safety defaults off."],
  // An obvious refusal is labeled for the caller; one from the tool's own empty read never claims to
  // be obvious.
  [
    "caller-input",
    'When the refusal is obvious, start the message with "Caller input error:" so the caller gets it.',
  ],
  // A record whose name differs from the caller's only in case or in a usual form of the same name
  // is still that record, so a picker's "Add new" row never creates a near-duplicate of it.
  [
    "forms",
    'Prefer matching an existing record by a fuzzy match on its name (core skill), and prefer never picking an "Add new" row when an existing record matches.',
  ],
  // A build asks its owner for a file the request doesn't carry, and ends with a report that names
  // the file for the next build when the host refuses the question or no file comes.
  [
    "workspace/AGENTS.md",
    "When the task needs a file the request doesn't carry, prefer asking the owner for it with a request_input file question that names the file and why the site needs it. When the host refuses that question or no file comes, say so in report_blocked, naming the file the owner should attach when they build again.",
  ],
  // A plain go-on-or-stop decision is asked as a confirm, whose no is the owner's choice to end the
  // build: the host sends the first `owner_declined` on a plain no back, never `owner_ended`. Going on with a changed task still needs an option pick or their words.
  [
    "workspace/AGENTS.md",
    "When the owner decides only whether to go on as asked or stop, prefer a `confirm` question whose no stops the build over a stop option in a `choice` question, so you can end it as `owner_ended` on their no.",
  ],
  // A site can quietly stop answering the data request its results come from while its page shows
  // its no-results message and another part of the page still shows results for the same inputs.
  // The skills say what the publication review's "Wrong failure" rule finds, so the minter writes
  // the failure Guardian expects rather than the empty list it denies.
  [
    "search",
    "got the site's authoritative no-results answer for that search returns an empty list, never an error, unless other evidence contradicts it.",
  ],
  [
    "search",
    "that answer stands. An empty answer that other evidence on the same page contradicts for the same inputs is a failure too: throw `OperationFailure` naming what that evidence shows.",
  ],
  [
    "publication",
    'a search or filter with no results returns the empty result, never a throw, unless other evidence on the same page contradicts it for the same inputs: then it throws `OperationFailure` naming what that evidence shows ("Wrong failure");',
  ],
];

/*
 * Text both hosts now read word for word, from places that were host sections before: one line
 * from each, with its whitespace collapsed.
 */
const formerSections: readonly (readonly [string, string])[] = [
  ["core", "Unclear means possible. `websiteEffect: may_have_dispatched` makes that execution's effect possible"],
  ["auth", "The `loginUrl` you pass on `authenticate` is kept with the sign-in's screens, and every run opens it to sign in."],
  ["auth", "A run can begin partway through that flow because its bound profile or remembered device omitted an earlier stage."],
  ["caller-input", "1. Declare every question the run may ask in the contract, `defineOperation({ name, input, output, questions }, ...)`, by id, with its `type` and a short `prompt`."],
  ["forms", "Filling in or advancing a form that saves data on the site (an application, a profile, a contracting or checkout form) is a write, even when nothing is submitted yet"],
  ["pagination", "The host signs every cursor and checks it before the next run starts"],
  ["writes", "- The first `act` step claims the build's write."],
  ["publication", "- **Login URL.** The `loginUrl` you signed in from is kept with the sign-in's screens, and every run opens it."],
  ["workspace/AGENTS.md", "Testing a read signed out is your job, never the caller's (.agents/testing/SKILL.md)."],
  ["workspace/AGENTS.md", "- `src/`: your operation. It exists from the start and is empty until you write to it"],
  ["testing", "Choose cases that catch actual risk: applied filters, IDs, units, authoritative empty"],
  ["testing", "Where the host offers `live_tests`, the host runs a read signed out's cases for you in parallel."],
];

const renderedTexts = async (directory: string, render?: (text: string) => string) => {
  const skills = await Effect.runPromise(loadAuthoringSkills(directory, render));
  const guide = await Effect.runPromise(loadWorkspaceGuide(directory, render));
  const texts = new Map(skills.map((skill, index) => [skill.name, contents(skills)[index] ?? ""]));
  for (const [path, text] of guide.files) texts.set(`workspace/${path}`, text);
  return texts;
};

/*
 * A step that lost its result may have entered a mark of the recorded write path, so the
 * publication skill's row for an unfinished path asks for the read-back first and never for that
 * step again.
 */
it("never tells the minter to run a write path's step that may have committed again", async () => {
  const publication = (await renderedTexts("typescript/authoring")).get("publication") ?? "";
  const row = publication
    .split("\n")
    .find((line) => line.includes("`write_path_unfinished`"))
    ?.replace(/\s+/g, " ");
  expect(row).toContain(
    "Read back first where a receipt says so, which settles only marks a lost step entered; run only steps that never ran, or declare a revised path when the site skips a step or a step saves nothing; never redo one that finished or may have.",
  );
  expect(row).not.toMatch(/Run the steps `writePathMarks` names/);
});

it("gives the local host and a composing host the same shared guidance", async () => {
  // A host that composes empty text into every section keeps only what is shared.
  const root = await authoringCopy((_path, text) => text.replace(sectionMarker, ""));
  try {
    const hosts = [
      await renderedTexts("typescript/authoring"),
      await renderedTexts(root, (text) => {
        if (text.includes("pomerado:")) throw new Error("Uncomposed section");
        return text;
      }),
    ];
    for (const texts of hosts)
      expect(
        [...sharedGuidance, ...formerSections].filter(
          ([name, line]) => !(texts.get(name) ?? "").replace(/\s+/g, " ").includes(line),
        ),
      ).toStrictEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/*
 * Text only the local host reads stays in host sections a composing host replaces: the core
 * skill's closing summary of local execution and completion follows the shared paragraph on host
 * incidents, and a host that composes empty text there keeps that paragraph only.
 */
it("keeps the local execution and completion summary in a host section", async () => {
  const summary =
    "## Standalone execution and completion Use the ordinary `defineOperation` API and existing Kernel-shaped browser calls above.";
  const lines = [
    summary,
    "It offers no browser replacement or captured replay facility. An invalidated native executor ends this attempt; never use a new browser to repeat an uncertain effect.",
    "Correct a refused binding by reading the current screen. A rejected credential needs caller correction; do not resubmit it.",
  ];
  const shared = "so never repeat it without the read-back above.";
  const local = ((await renderedTexts("typescript/authoring")).get("core") ?? "").replace(/\s+/g, " ");
  expect(lines.filter((line) => !local.includes(line))).toStrictEqual([]);
  expect(local.indexOf(shared)).toBeGreaterThan(0);
  expect(local.indexOf(summary)).toBeGreaterThan(local.indexOf(shared));
  const root = await authoringCopy((_path, text) => text.replace(sectionMarker, ""));
  try {
    const composed = ((await renderedTexts(root)).get("core") ?? "").replace(/\s+/g, " ");
    expect(composed).toContain(shared);
    expect(composed).not.toContain("Standalone execution and completion");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The shared tool list describes another host's command sandbox; the local host's own section
// says which description holds here.
it("tells the local minter its own exec_command rule replaces the shared one", async () => {
  const guide = (await renderedTexts("typescript/authoring")).get("workspace/AGENTS.md") ?? "";
  const text = guide.replace(/\s+/g, " ");
  const shared = "`exec_command` is offline only";
  const leadIn =
    "## Standalone workspace and tools On this host, the tool rules below replace the tool list above where they differ.";
  const local = "`exec_command` runs a local process over caller-owned files";
  expect(text.indexOf(shared)).toBeGreaterThan(0);
  expect(text.indexOf(leadIn)).toBeGreaterThan(text.indexOf(shared));
  expect(text.indexOf(local)).toBeGreaterThan(text.indexOf(leadIn));
});

it("lists every installed skill in the local workspace README", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const readme = (await renderedTexts("typescript/authoring")).get("workspace/README.md") ?? "";
  const list = /Read the installed ([^.]+) skills as relevant\./u.exec(readme.replace(/\s+/g, " "));
  const named = new Set((list?.[1] ?? "").split(/, | and /u));
  expect(skills.map(({ name }) => name).filter((name) => !named.has(name))).toStrictEqual([]);
});

// A run's uncertain write status is the host's own word, so the shared sentences leave it to a
// host section: the local host says `may_have_applied`, and a composing host says its own.
it("names the local host's own status for a run's uncertain write", async () => {
  const local = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(/\s+/g, " ");
  expect(local).toContain(
    "before reporting its marks, returns `may_have_applied` with any unconfirmed result",
  );
  expect(local).toContain("An `unverifiable` write reports `may_have_applied` too");
  expect(local).not.toContain("possibly_completed");
  const root = await authoringCopy((path, text) =>
    path.endsWith("/writes/SKILL.md")
      ? text.replace(sectionMarker, (marker: string, id: string) =>
          id.endsWith("-status") ? "`OTHER-STATUS`" : marker,
        )
      : text,
  );
  try {
    const composed = ((await renderedTexts(root)).get("writes") ?? "").replace(/\s+/g, " ");
    expect(composed).toContain("returns `OTHER-STATUS` with any unconfirmed result");
    expect(composed).toContain("An `unverifiable` write reports `OTHER-STATUS` too");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/*
 * When a write's declared refusal completes a run is the host's own rule, so the writes skill's
 * declared-refusal sentences and the publication review's refusal check are host sections. Their
 * standalone text is the local host's rule, unchanged, and a composing host replaces each one.
 */
it("lets a host replace when a write's declared refusal completes the run", async () => {
  const text = (texts: Map<string, string>, name: string) =>
    (texts.get(name) ?? "").replace(/\s+/g, " ");
  const local = await renderedTexts("typescript/authoring");
  expect(text(local, "writes")).toContain(
    'with those choices. Before any commit mark is entered, the run reports that it changed nothing, so throw a refusal before the mark. A write may instead declare its refusals in its output schema: a branch that requires `status` `"refused"` and a `reason` from a listed set of stable lowercase codes, such as `over_price_limit`, beside the values the caller needs, such as the total and the limit, with no other branch whose `status` could be `"refused"`. Prefer declaring each refusal as its own branch of the output\'s top-level union, and prefer a listed `status` on every other branch, such as `Schema.Literal("rated")`, so the host can tell a refusal from any other output. A write that takes a price limit, such as `max_total`, declares `over_price_limit` so and returns it before its first commit mark, or after only steps named in `write.settings`, rather than throwing it, so a run with the limit below the price tests it without buying; a host may refuse to publish a paying one without it. Returned before the first commit mark, or after only steps named in `write.settings`, a declared refusal completes the run with that output and reports the write not applied. A refusal returned in a shape the schema does not declare, or returned or thrown after a mark outside `write.settings`, reports a possible change. See `references/write-session.ts`',
  );
  expect(text(local, "publication")).toContain(
    "never a login; - a write runs every check that can refuse, such as a limit on its total, before the mark of the commit it guards, and refuses with `InvalidInput`, or returns a refusal its output schema declares before its first mark, never in an undeclared output shape; one that takes a price limit returns `over_price_limit` that way; - a composed write",
  );
  const replaced = new Set(["writes.declared-refusal", "publication.declared-refusal"]);
  const root = await authoringCopy((_path, file) =>
    file.replace(sectionMarker, (marker: string, id: string) =>
      replaced.has(id) ? `HOST TEXT FOR ${id}` : marker,
    ),
  );
  try {
    const composed = await renderedTexts(root);
    expect(text(composed, "writes")).toContain(
      "with those choices. HOST TEXT FOR writes.declared-refusal See `references/write-session.ts`",
    );
    expect(text(composed, "writes")).not.toContain("Returned before the first commit mark");
    expect(text(composed, "publication")).toContain(
      "never a login; HOST TEXT FOR publication.declared-refusal - a composed write",
    );
    expect(text(composed, "publication")).not.toContain("never in an undeclared output shape");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A read build becomes a write through `mint_update`; `request_input` takes no write upgrade.
it("asks for no write upgrade through request_input anywhere in the shared text", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect(
    [...texts].filter(([, text]) => /writeUpgrade|write upgrade/iu.test(text)).map(([name]) => name),
  ).toStrictEqual([]);
  expect((texts.get("workspace/AGENTS.md") ?? "").replace(/\s+/g, " ")).toContain(
    "ask the caller with request_input what would change, then change the task to a write with mint_update",
  );
});

/*
 * The publication skill is one text for both hosts. The local builder reads the shared lines about
 * the private fallback, which its preamble lists as a hosted feature, and about the login URL
 * check and recorded confirm popups, which it now has too. The hosted-only checks (site metadata, the HTTP version, recorded requests,
 * session tokens, protected results) stay in host sections it never reads. It saves every file
 * under the four folders when Node could load one the operation's imports do not name.
 */
it("gives the local builder the shared publication text and no hosted-only check", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const publication = (texts.get("publication") ?? "").replace(/\s+/g, " ");
  expect(publication).toContain(
    "Never run the write again. After the last round the host publishes privately and flags it |",
  );
  expect(publication).toContain("- **Login URL.** The `loginUrl` you signed in from is kept");
  expect(publication).toContain("`confirmation_unrecorded`, `confirm_action_unmatched`,");
  expect(publication).toContain(
    "`finish_build`'s metadata names the tool and describes it in the public definition Guardian reviews (`publication/definition.json`):",
  );
  expect(publication).toContain(
    "module they import, or every file under those four folders when Node could load a saved file those imports do not name, or the workspace has a `package.json`.",
  );
  for (const hosted of [
    "siteName",
    "routes.json",
    "tool-http.mjs",
    "recorded-requests",
    "session token",
    "issuing response",
    "integration",
    "missing_protected_result",
  ])
    expect(publication).not.toContain(hosted);
  expect(texts.get("core")?.replace(/\s+/g, " ")).toContain(
    "during the run, and publication before the first `finish_build`.",
  );
});

/*
 * The testing skill's capture loading, saved HTTP and DOM fixtures and post-publication cases are
 * another host's sections, so neither the local host nor a host that composes nothing reads them.
 */
it("keeps the testing skill's capture and saved-fixture paragraphs in host sections", async () => {
  const root = await authoringCopy((_path, text) => text.replace(sectionMarker, ""));
  try {
    for (const texts of [await renderedTexts("typescript/authoring"), await renderedTexts(root)]) {
      const testing = (texts.get("testing") ?? "").replace(/\s+/g, " ");
      expect(testing).toContain(
        "- pureFiles: parsers/calculation with ordinary files and meaningful assertions. - liveBrowser: authorized fresh observation",
      );
      for (const hosted of [
        "retain_capture",
        "loadCaptureFixture",
        "network.ndjson",
        "SavedCaptureEvidence",
        "held-out",
        "## Load existing capture evidence",
      ])
        expect(testing).not.toContain(hosted);
      expect(testing.trimEnd().endsWith("silently call production from an offline test.")).toBe(
        true,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/*
 * How to build, test and publish a read's HTTP version, and the pointers to the skill on it, are
 * host sections in the shared skills and the workspace guide, so neither the local host nor a host
 * that composes nothing reads them. The sentences around each one still read whole. The package
 * ships no skill or reference for it.
 */
it("keeps the HTTP version passages in host sections", async () => {
  const root = await authoringCopy((_path, text) => text.replace(sectionMarker, ""));
  try {
    for (const texts of [await renderedTexts("typescript/authoring"), await renderedTexts(root)]) {
      const flat = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
      for (const [name, text] of texts)
        for (const hosted of [
          "http-mcp",
          "HTTP version once",
          "An HTTP version reads each input back",
          "Check `src/tool-http.mjs` once",
          "apply it there in `src/tool-http.mjs`",
          "Test the HTTP version",
          "Its HTTP version gets one offline replay",
          "It does not cover the HTTP version",
          "a batch on its HTTP version",
        ])
          expect(text.replace(/\s+/g, " "), name).not.toContain(hosted);
      const kept: readonly (readonly [string, string])[] = [
        ["core", "or designs further tests. That forbids running the write again"],
        ["core", "or the site's own data request, to opening each record's page."],
        ["search", "it never returns unfiltered results as filtered. When setting one control"],
        ["testing", "builds no offline test suite. It still checks its composed script's read-back"],
        ["testing", "second no-results case and no edge cases. Publication review reads"],
        ["testing", "own controls\"). Either way, read the input back"],
        ["testing", "count toward the same four. The example uses"],
        ["writes", "run no live test of it. That rule is about running the write"],
        ["workspace/AGENTS.md", "and your own probes. **Read back every input before returning.**"],
        ["workspace/AGENTS.md", "the request the page sends for the rows, to driving such a filter"],
        ["workspace/AGENTS.md", "runs them in parallel batches. Finish in this order"],
        ["workspace/AGENTS.md", "offline test suites beyond it. It still checks its composed"],
      ];
      for (const [name, line] of kept) expect(flat(name), name).toContain(line);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const shipped = await readdir("typescript/authoring", { recursive: true });
  expect(
    shipped.filter((path) => /http-mcp|http-version|kernel-page-fetch/u.test(path)),
  ).toStrictEqual([]);
});

it("leaves no heading, list or skill header of the local host's authoring empty", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const core = texts.get("core") ?? "";
  const kernelScripts = core.slice(core.indexOf("## Kernel scripts"), core.indexOf("**The input"));
  expect(kernelScripts.replace("## Kernel scripts", "").trim()).not.toBe("");
  expect(texts.get("workspace/AGENTS.md")).toContain("Follow these stages in order:\n\n1. ");
  expect(texts.get("writes")).toMatch(/^---\nname: writes\ndescription: \S/u);
});

/*
 * The stale-session rule is one text for both hosts: the host signs in again by itself when a reset
 * or a page load leaves the site signed out, and a step it cannot keep signed in fails with
 * `session_not_kept`. The local host does both.
 */
it("gives both hosts the same stale-session rule", async () => {
  const sentence =
    "A sign-in that started and was never verified is the exception: that reset clears cookies and site storage. When the page is signed out after that reset, or after a full page load your source asks about with `ensureSignedIn`, the host signs in again by itself; do not call `authenticate` for it. When the host cannot keep the site signed in, the step fails with `session_not_kept`: report that cause instead of signing in again. That source must perform the flow from its input, never rely on a page an exploration left open.";
  const local = (await renderedTexts("typescript/authoring")).get("core") ?? "";
  expect(local.replace(/\s+/g, " ")).toContain(sentence);
  const root = await authoringCopy((_path, text) => text.replace(sectionMarker, ""));
  try {
    const composed = (await renderedTexts(root)).get("core")?.replace(/\s+/g, " ") ?? "";
    expect(composed).toContain(sentence);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Many sign-in forms enable their submit only once the fields hold input, and the host waits for
// it. The minter records such a submit as it observes it, disabled or not.
it("lets the minter record a sign-in submit the page has not enabled yet", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const auth = contents(skills)[skills.findIndex((skill) => skill.name === "auth")] ?? "";
  expect(auth.replace(/\s+/g, " ")).toContain(
    "Record a field only after observing its unique visible enabled match in the intended frame and form, and a submit after observing its unique visible match there, even one the page enables only once the fields hold input.",
  );
  expect(auth).not.toContain("enabled submit");
});

// The email-link step asks the owner to paste the newest link the site emailed, so a request that
// rules out pasting one prefers its own fallback over that step.
it("tells the minter the email-link step asks the owner to paste the emailed link", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const auth = (contents(skills)[skills.findIndex((skill) => skill.name === "auth")] ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(auth).toContain(
    "After the identifier is submitted, the host asks the owner to approve a device, or to paste the newest link the site emailed. When the request rules out pasting a link or code, prefer its own fallback over the email-link step.",
  );
  expect(auth).not.toContain("protected confirmation");
});

// A local build asks for a username, email, phone or account number as text, which the terminal
// shows, and records a verified sign-in's screens as a recipe that each run of the tool replays.
it("tells the local minter how its sign-in values are asked, what it records and what a run does with it", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const auth = (contents(skills)[skills.findIndex((skill) => skill.name === "auth")] ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(auth).toContain(
    "The host obtains the needed value through the caller's input callback or the terminal, checks the original field/document/origin/focus binding and inserts privately. The terminal hides a password, code or other secret as it is typed, and shows a username, email, phone number or account number.",
  );
  expect(auth).toContain(
    "No saved credential, seed or SMS automation is used. The host records the screens of a verified sign-in, without values, and publishes them with the tool; each run of the tool replays them, asking for the login and any code or answer only when the site needs it.",
  );
  expect(auth).not.toContain("masked terminal");
  expect(auth).not.toContain("don't replay");
  const guide = await Effect.runPromise(loadWorkspaceGuide("typescript/authoring"));
  const instructions = guide.instructions.replace(/\s+/g, " ");
  expect(instructions).toContain(
    "The host collects credentials through the caller's input callback or the terminal, which hides a password, code or other secret and shows an identifier as it is typed, and inserts them through the guarded credential channel.",
  );
  expect(instructions).not.toContain("masked terminal");
  // A verified sign-in fixes its login URL, so only a new sign-in from another URL changes it.
  expect(instructions).toContain(
    "The login URL of the build's verified sign-in is kept with the sign-in's screens, so it never holds a value of the account, such as its email. If `finish_build` refuses it with `login_url_contains_credential`, sign in again from a login URL without one: send each sign-in screen's `signInStep` with that `loginUrl`, then `signedIn`, and call `finish_build` again with the same `executionId`. A signed-in check alone does not change it.",
  );
});

// A write committed values the page never showed matching the input; a page's own recent-search
// save looked like an unintended write; a value the site keeps a few clicks away was called
// invalid input.
it("has the minter read back a write, accept recent-search saves and look before invalid input", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const guide = await Effect.runPromise(loadWorkspaceGuide("typescript/authoring"));
  const text = (name: string) =>
    (contents(skills)[skills.findIndex((skill) => skill.name === name)] ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "- Before committing, read back from the page what you are about to submit and check each value as the core skill's Confirm step says, against the option the tool picked when it picked one, or the site's version of a typed value it rewrote (below), in the session and on every branch of the composed script. When a structured value (\"Check the read-back\") does not match, pick or type it once more, and throw `InputNotApplied` if it still differs. Prefer running this check before the step's commit mark, so a mismatch stops the step before it sends anything. A free-text value the page rewrote is kept, as the next bullet says. Never read back a field filled with a secret handle.",
  );
  // A read-back against a piece the script cut from a picked option refuses a correct pick.
  expect(text("writes")).toContain(
    "Never read back a field filled with a secret handle. Prefer confirming a pick from the site's own selected state, or from a shorter display read as the whole-word start of the whole option, over comparing it with a piece the script cut from the option. A read-back that finds no value, or several, where the page shows one means the tool's reader missed the page's layout, not that the value differs. Accounts see different layouts of the same page, such as an extra toggle, a wallet or another saved card beside the payment method. Never let a read that found nothing, or a join of several, pass or fail an `includes` or equality check as if it were the page's value. Read the choice from the site's own selected state inside the section that holds it, such as its checked radio or its `aria-checked` or `aria-selected` option, or from the page's own data the tool already reads, before any display text. When that still finds no value or several, pick again only before the step's commit mark and only where picking is idempotent, such as selecting a radio or an option, never a toggle, a checkbox, a wallet or account switch or anything that adds a line, then read again. Otherwise, or when it still can't read one value, stop and throw `OperationFailure` naming what it could not read, such as \"could not read which payment method is selected\", which is a control the tool could not read (caller-input skill), never `InputNotApplied`, which is for a page that shows another value. - Read each typed value back",
  );
  expect(text("core")).toContain(
    "Telemetry, analytics and bot-sensor POSTs are normal and need no change. So is an anonymous recent-search, prefill or search-state save the site fires when you submit a search.",
  );
  expect(guide.instructions.replace(/\s+/g, " ")).toContain(
    "Do not infer invalid input from a timeout, missing observation, lost authentication, or failure of our automation. Not finding a value where you first looked is not that evidence. Before you call a value unavailable, check where the site would show it for the requested scope, such as the requested date's calendar or the results for the requested search. Settled evidence for the requested option, such as the site not listing it, is enough. A write that finds it sold out or unavailable returns the site's no to a valid request instead (.agents/writes/SKILL.md). A read that finds the requested option greyed out or sold out returns it as unavailable data with the page's alternatives instead",
  );
});

// A tool that only copied pages was built as a write because the site marks each page it opens
// as seen. Opening pages is reading, so the rule on what a read may do says so.
it("keeps opening pages the site marks as visited or as progress part of a read", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(writes).toContain(
    "a task that needs that is a write build. Opening pages that the site then marks as visited or as progress, without submitting an answer or a form, is part of a read, unless the request asks to change that progress. Signed out, setting",
  );
});

// A read that lists what a site's checkout offers was switched to a write when it opened the
// checkout, though it chose, entered and saved nothing there. Every rule on what a read may do says
// opening a checkout only to read it stays a read, and the requests its page sends with it.
it("keeps opening a checkout only to read what it offers part of a read", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  const opening = "open a checkout only to read what it offers, choosing, entering and saving nothing";
  expect(text("workspace/AGENTS.md")).toContain(
    `A read build may fill in and submit a search, filter or query form to read results, and ${opening}, but may not fill in or advance a form that saves data on the site`,
  );
  expect(text("writes")).toContain(
    `A read build may search, filter and query, and ${opening}, but may not fill in or advance a form that saves data on the site, save or submit anything;`,
  );
  expect(text("forms")).toContain(
    "(core skill). So does opening a checkout only to read what it offers, choosing, entering and saving nothing. A signed-out quote",
  );
  expect(text("cart")).toContain(
    `checks out a cart. A read tool may ${opening}. For a write,`,
  );
  expect(text("core")).toContain(
    "such as adding an item to a cart, submitting a form or saving a preference. If you find one,",
  );
  expect(text("core")).toContain(
    "not a saved preference (the input schema above). So is opening a checkout only to read what it offers, choosing, entering and saving nothing, with the requests its page sends.",
  );
});

/*
 * A site rewrote an address as it was typed, writing Parkway as PKWY, and the read-back refused a
 * correct save. A write takes the site's version of a typed value, as it would a picked option,
 * and notes in its output whether the rewrite only reformatted or changed what the caller gave,
 * never refusing it.
 */
it("has a write take the site's rewrite of a typed value and note whether it changed the caller's", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const text = (name: string) =>
    (contents(skills)[skills.findIndex((skill) => skill.name === name)] ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "- Read each typed value back once its field settles, before the step's commit. When the site rewrote it as it was typed or on leaving the field, such as an address it standardized, or offered exactly one suggestion for it that matches it cleanly (for an address, pickup or drop-off value, one the address matcher accepted), take the site's version, as you would a picked option: later read-backs, such as a review page, summary or confirmation, compare against it, and the output returns it for that field. Ask about any other lone suggestion as about a looser match (core skill). The one suggestion counts only for a free-text value the caller typed, such as an address or a name in a text box the site completes, never for a picker that selects a record, such as a person, assignee, customer, linked record, store or account, which keeps the reference rules in \"Check the read-back\" and the caller-input skill's. Add an optional output field `<input>_note`, such as `address_note`, that reports the rewrite with what the caller sent and what the site kept. Check it once with `sameText(shown, typed, { rewrite: true })`, which only decides what the note says: when it holds, the site only reformatted the value, and the note says so; when it fails, the site dropped or changed part of what the caller gave, and the note says it changed. The write goes on either way: never throw `InputNotApplied` for such a rewrite. A value cut short by the field's length limit, digits an input mask dropped, or a field that cleared is a failed fill, not a rewrite: fill it again in the field's format, or refuse as today. A value the site replaces only when a step saves follows the read-back before committing, above.",
  );
  expect(text("core")).toContain(
    "With no match, throw its `pickRefusal`, an `InvalidInput` with `field` and `available`, the entries the site showed, even when the site offered only one, except in a read whose search found only that one (below).",
  );
  expect(text("core")).toContain(
    "In a read, other than for an address, pickup or drop-off value, when the site's own search for the caller's full text returns exactly one result, use it even with no match, whatever script its name is in, unless it plainly fails the request, such as a record in another place than the caller named, picking it in a picker with `pickValue`, that entry as the value and the caller's text as `query`, and return the site's name for it, saying it differs from the caller's, with no translation or transliteration.",
  );
  expect(text("core")).toContain(
    "- A read that returns a price, stock or delivery the site sets by place takes an optional input for that place, a ZIP or postcode where the site takes one, and returns the place it read them for, the caller's or the site's own.",
  );
  expect(text("core")).toContain(
    "`wanted` being the option the tool picked from the site's list when it picked one, the site's version of a value a write typed and the site rewrote (writes skill), and the caller's value otherwise. It ignores case, accents, spacing, apostrophes, periods, commas and hyphens between letters, reads a space, hyphen, slash or parentheses between digits as one separator while the groups still count, so 29 59 matches 29-59 but never 2959 or 2 959, and accepts a word the page shortened, such as St for Saint.",
  );
  expect(text("caller-input")).toContain(
    "or a value a write typed that the site rewrote before any save, kept and reported as the writes skill says.",
  );
  // The publication review and the minter's publication skill excuse the note in the same words.
  const note =
    "A write's `<input>_note` reporting a value the site rewrote as it was typed, on leaving the field, or through its one suggestion is not unapplied input; the tool read the site's version back and returns it.";
  expect(publicationOutputPolicy).toContain(note);
  expect(text("publication")).toContain(note);
});

/*
 * A tool took the site's first suggestion for a pickup place the caller gave, as the equal-match
 * rules let each tool decide. Those rules, a read's looser match and a write's lone suggestion
 * leave out an address, pickup or drop-off value, which only the core skill's address helpers
 * choose, and the picker and session-location rules send it to them.
 */
it("never takes the first or a looser match for an address, pickup or drop-off value", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const text = (name: string) =>
    (contents(skills)[skills.findIndex((skill) => skill.name === name)] ?? "").replace(/\s+/g, " ");
  expect(text("core")).toContain(
    "or the site's first result that shares a word with the value, is picked and marked `loose: true`, except for an address, pickup or drop-off value (below): return the option it used",
  );
  expect(text("core")).toContain(
    "follow `pickValue`'s rule, except for an address, pickup or drop-off value (below): a read takes the best match at any rank",
  );
  expect(text("core")).toContain(
    "Resolve a typed address, pickup or drop-off value through the site's suggestions in two calls",
  );
  expect(text("core")).toContain(
    "With several, except for an address, pickup or drop-off value, which only the address helpers below choose, list those matches as the site labels them for the caller to choose one, each selecting exactly one, with a declared choice question (.agents/caller-input/SKILL.md) or `pickRefusal`, which lists them as `available`; a read may instead take the first in the site's own order",
  );
  expect(text("caller-input")).toContain(
    "or a read's looser match or the one result the site's own search returns for the caller's full text, returning the option it used, but never for an address, pickup or drop-off value (core skill)",
  );
  expect(text("caller-input")).toContain(
    "when the tool asks rather than refusing with them or, in a read, rather than taking the first in the site's order; no tool takes the first for an address, pickup or drop-off value (core skill).",
  );
  expect(text("publication")).toContain(
    "a free-text place, name or venue, other than an address, pickup or drop-off value, that matches several of the site's options equally",
  );
  expect(text("publication")).toContain(
    "goes through `pickValue` or `pickValues`, an address, pickup or drop-off value through the core skill's address helpers (\"Own address match\"),",
  );
  expect(text("forms")).toContain(
    "In a read that takes the first of options that tie instead (never for an address, pickup or drop-off value, core skill), pass `tie: \"first\"`",
  );
  expect(text("writes")).toContain(
    "with `pickValue`, or the core skill's address helpers for an address, pickup or drop-off value, and the site's own confirm control in one step.",
  );
  expect(text("writes")).toContain(
    "offered exactly one suggestion for it that matches it cleanly (for an address, pickup or drop-off value, one the address matcher accepted),",
  );
});

/*
 * A search whose spelling the site fixed returned the site's rows for the fixed query as
 * candidates, since the tool ranked them against the caller's text alone. A site that drops words
 * from the query is left out, as the shorter query would match rows the caller did not ask for.
 */
it("has a search rank its results against the query the site applied as well as the caller's", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect((texts.get("search") ?? "").replace(/\s+/g, " ")).toContain(
    "with that query as `applied_query` and a `query_corrected` boolean; when the site only fixed its spelling, a tool that ranks the results ranks them against that query as well as the caller's.",
  );
});

/*
 * A read's search step waited only for the site's results, so a value the site did not recognise
 * timed out instead of returning the site's own no-match answer. Both hosts read the line once,
 * right after the core skill's bullet on waiting for every answer a step can give.
 */
it("has a search step wait for the site's results or its own no-match state", async () => {
  const line =
    "- For a search step, wait for either the site's results or its own no-match state, and return the site's no-match answer with its message rather than waiting on results that may never appear. When the search looks up something in the signed-in account, check the account's own list before returning a no-match. Prefer refusing a typed value on that no-match state, quoting it, over an empty suggestion list read before the site answered, which is still loading. Prefer refusing a requested date only on what the site's own calendar shows for that day once its month has loaded, such as a greyed-out, disabled or missing day, quoting it, over a calendar read before it filled.";
  const root = await authoringCopy((_path, text) => text.replace(sectionMarker, ""));
  try {
    const hosts = [
      await renderedTexts("typescript/authoring"),
      await renderedTexts(root, (text) => {
        if (text.includes("pomerado:")) throw new Error("Uncomposed section");
        return text;
      }),
    ];
    for (const texts of hosts) {
      const core = (texts.get("core") ?? "").replace(/\s+/g, " ");
      expect(core.split(line)).toHaveLength(2);
      expect(core).toContain(`paste \`waitCode\` and call it. ${line} - Wait for a change`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/*
 * A repair of a purchase tool built before `order` existed fixed something else and kept its final
 * confirm with no items or total. The writes skill, which every write build and repair reads, has
 * the last choice or confirm before a paying commit, once its total shows, pass `order`, and a
 * changed script gain one. A tool switched the account's credits off after the caller's yes, so
 * the order charged more than that confirm showed: the skill asks it right before the commit. On a
 * checkout that asks for the card first, that confirm comes before the card fill.
 */
it("has a write's last question before a commit that pays pass order, in any change too, right before that commit", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(writes).toContain(
    "public schema (core's input schema rules). Only the last choice or confirm asked before a commit that buys or pays, once the page shows that commit's items and total, or its items and their prices when it shows no final total before the buying click or, on a checkout that asks for the card first, before the card fill, passes `order` (the caller-input skill). A booking whose checkout holds its slot only for minutes asks it before the step that starts that hold instead, when the page shows the amount due now before it (caller-input skill). When the page shows that amount or its terms only once that hold has started, ask it on that checkout, then choose the same slot again after the yes and pay on that fresh hold (caller-input skill). When you change a script whose last such question passes none, add it, whatever the change is for. Ask it right before that commit, or that hold, once every step in `write.settings` and every other step that can change the items or total has run. Fill `order` as the checkout shows it,",
  );
});

/*
 * A tool said a rate was not a members-only price because the rate's label said so, while the
 * site's own data flagged it as one, and its change request had asked for the label. Another
 * gave every statement the currency of the site's country, though the site's data named each
 * statement's. The core skill has a tool return the field the site's data holds for a fact, and
 * the publication review finds a fact inferred where such a field holds it.
 */
it("has a tool return the site's own field for a fact, never one inferred from display text", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect((texts.get("core") ?? "").replace(/\s+/g, " ")).toContain(
    "- When the site's own data has a field for a fact, return that field's value, never one inferred from display text or context, and give display text only as display text. When the request or a requested change conflicts with that field, still return that field's value, and ask the owner with `request_input` or say so in `finish_build` coverage.",
  );
  expect(publicationOutputPolicy).toContain(
    "Inferred fact: an output fact the source infers from display text or context instead of reading the field of the site's own data that the captures clearly show holds it. Display text returned as display text is not this finding. A value read as the page shows it is not inferred, and a borderline case is a follow-up to name in the rationale, not a finding.",
  );
});

/*
 * A checkout's final confirm folded each line's quantity into its name, passed the line total as
 * the price each, and listed its fees and tip as items. The writes and caller-input skills name
 * the order's own fields for those, and the cart skill suggests the same parts for a checkout's
 * output, apart from the confirm's fixed fields. A confirm also left out a credit the checkout
 * applied, so its lines added up to more than its total: the writes skill lists every line, credits
 * in the discount, and makes the total what the caller will be charged.
 */
it("has a purchase confirm's order and a checkout's output give lines, fees and tip their own fields", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "Fill `order` as the checkout shows it, every charge and credit line included: each item's real quantity, its `unit` when sold by weight or measure, and its price each, its line total or both; fees and a tip go in their own fields, and every discount, credit and promotion, summed, in `discount`. When an item's measure is in a unit `unit` does not list, give it quantity 1 and its line total, with the measure as the checkout shows it in its name. `total` is what the commit will charge the caller or, with no final total shown before the buying click or, on a checkout that asks for the card first, before the card fill, the goods price plus the charges the page shows, with no tax, and `noFinalTotal: true`, so the caller reads that it is not the final total. The lines add up to it.",
  );
  expect(text("caller-input")).toContain(
    "its `items` (each `name`, `quantity`, `unit` for an item sold by weight or measure, and `price` each, `lineTotal` or both), `fees` (each `name` and `amount`), `discount`, `shipping`, `tax`, `tip` and `total`",
  );
  expect(text("cart")).toContain(
    "Prefer returning each line bought with its quantity, its unit when the site sells it by weight or measure, its unit price, with the unit it is per when the page shows one, and its line total, read with `readPrice` in the currency the page shows (the core skill's output fields), and each fee, one the page shows under a line included, as its own entry, by its name on the site and its amount, with the tip and any discount in their own fields. Return each credit, gift card balance or promotion applied as its own entry the same way, with the total before them and the amount charged after them. When the order leaves in the cart a line of an item it bought, report that line. This output is a suggestion, separate from the `order` a purchase's final confirm passes (the caller-input skill), which has its own fixed fields.",
  );
});

/*
 * A cart tool given an item ID found the card by the item's name. On a menu where the same name
 * appears under several IDs, it opened a copy with another ID, and its ID check stopped the add.
 * The cart skill has the tool open each card with that name until one proves the ID, and refuse
 * before the add when each shows another ID.
 */
it("has a cart tool find an item by its ID among cards that show only names", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "Where the page carries no item ID, open each card with the requested name in turn and keep the one whose own details prove the requested ID; when each card's details show another ID, refuse with `InvalidInput` before the add's commit mark, naming those IDs.",
  );
});

/*
 * A checkout matched its order summary to the cart by item ID alone. A marketplace's summary
 * listed the same product under another ID, so the tool refused a correct cart, and its refusal
 * showed nothing of what the summary held. The cart skill has the tool take the one changed ID as
 * the one line to buy that the summary lacks, on a unique match of name and quantity, since tax,
 * fees or shipping can change a price between the cart and the summary,
 * after asking the caller, name that ID in the confirm line's `name`, and list the summary's lines
 * in a refusal.
 */
it("has a checkout take one changed item ID in its order summary and list the lines it refuses", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "A marketplace's order summary can list a different item ID for the same product than its cart did, so never match the summary to the cart by item ID alone. When exactly one line to buy is missing from the summary and exactly one summary line holds an ID the cart lacks, take that summary line as the missing line only when its name and quantity, and any options it shows, match the missing line's and those of no other line the cart held, one not being bought included; then ask the caller whether to continue or stop before the final confirm, and name the summary's ID in that line's `name` in the confirm's `order`. When the summary holds anything else, a second changed ID, an expected ID at another quantity or a match that isn't unique included, return the writes skill's refusal for a site's no, naming the site's state and listing each summary line as read, by its item ID, quantity and name, before the order's commit mark.",
  );
});

it("checks the checkout summary against requested items or the existing cart lines being bought", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "When the tool fills the cart, take it as empty if the page shows no cart control and no empty-cart label, and expect only the requested items at their requested options and quantities.",
  );
  expect(cart).toContain(
    "For checkout of an existing cart, take what to buy as one optional input: the lines where the site lets the caller choose, or the whole cart, which the caller must say outright.",
  );
  expect(cart).toContain(
    "An unset input never authorizes the whole cart: where the site lets the caller choose lines, ask what to buy before the final confirm, naming every line in the cart; where the site only sells the whole cart, the final confirm may ask outright whether to buy the whole cart, with every line in its `order`.",
  );
  expect(cart).toContain(
    "Buy nothing until the caller answers, and list every line being bought in the final confirm.",
  );
  expect(cart).toContain(
    "Read back every line of the checkout's order summary with the other reads before the card fill, or before pressing pay when there is none, and confirm it matches the items, options and quantities the tool is to buy.",
  );
});

it("loads the cart order summary from the site after the final confirm, before filling or committing", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const cart = (texts.get("cart") ?? "").replace(/\s+/g, " ");
  expect(cart).toContain(
    "After the yes to the final confirm, load the order summary from the site again before the card fill, or before the order's commit mark when there is no fill.",
  );
  expect(cart).toContain(
    "The page left open can miss changes while the caller answers, so compare the fresh summary with the confirm: every line at its options and quantity, and whichever of the total, address and payment method the caller confirmed. If anything differs, order nothing and say what changed.",
  );
  expect(cart).toContain(
    "When loading it again would lose what the run entered, open the cart or summary in another tab of the same session and compare that instead.",
  );
  expect((texts.get("caller-input") ?? "").replace(/\s+/g, " ")).toContain(
    "or to load the order summary again as the cart skill says",
  );
});

/*
 * An add-to-cart tool waited for the product page's add control. With the product already in
 * the cart, the page showed that line's quantity control in its place, and the add timed out.
 * The cart skill has the tool wait for either control and bring the line to the expected
 * quantity with the one the page shows.
 */
it("has a cart tool add through the line's own quantity control when the product is in the cart", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "A product already in the cart can show that line's quantity control in place of its add control, so wait for either with `waitForOutcome` (the core skill), not for the add control alone.",
  );
  expect(cart).toContain(
    "When the tool's inputs cover that change, as its quantity does for a line already in the cart (Quantity, above), continue, bringing a line whose quantity control shows in place of its add control to the earlier quantity plus the input, or to the input, with that control under the add's commit mark;",
  );
});

/*
 * Write tools proven only at a quantity of one broke at two: one found its quantity control by one
 * layout, and one read a checkout total by a label whose text carried the item count. Another read
 * a checkout's amounts by parsing each summary row's whole text. The writes skill finds the control
 * by its role and label, and the core skill reads each amount from its own element, by its role.
 */
it("has a write find its quantity control by role and a count-labelled total by role", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "each unit committed on its own is one. - Find a quantity control by its role and label, not by one layout. Where a build or repair adds test cases for a tool that takes a quantity, prefer one at quantity 2.",
  );
  expect(text("core")).toContain(
    "and its description says when it is null. - A total's label can change with the item count, so read each amount from its own element, found by its role, not from its label's exact text or the whole row's text.",
  );
});

/*
 * Add-to-cart tools took one option label, or none, and kept the version a product page
 * preselected for a group the caller left out, without saying which version they added. The cart
 * skill takes every option as one input of groups and values, reads back the selected version and
 * treats a group of versions left unset as a short required group.
 */
it("has an add-to-cart tool take every option, read back the version and keep no preselected one", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  for (const line of [
    "Quantity, each option the product offers, in one input that lists each option's group and value, and, when the site lets a visitor set one, the location or store are inputs; a tool that took one option label keeps taking it.",
    "Then read back the version the page selected, its item ID where the page shows one and each group's value, and return them.",
    "A group whose choices are the product's versions, each its own item with its own ID, has no default: one the caller's options and product identifier leave unset is a short required group (Minimums and refusals), even when the page preselects a version. A choice the caller named in the product's name or ID counts as set.",
  ]) {
    expect(cart).toContain(line);
  }
});

/*
 * Cart tools given a product the site had no page for waited on the product page for an add
 * control, and timed out on the site's not-found page. The cart skill has every wait on the
 * product page name that page and return the site's answer as the caller-input skill says.
 */
it("has a cart tool answer at once for a product the site has no page for", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "A product identifier the site has no page for opens its not-found page or a search: name that page, and a search that lists no product with that identifier, among the answers of every wait on the product page, and return it as the caller-input skill says, before any commit mark.",
  );
});

/*
 * Retail add-to-cart runs refused a real product found by its ID through a search that hides
 * items out of stock, or by a name a whole-title match missed, refused a choice whose label
 * carried a price, timed out on a search that listed no product for a made-up ID, on an add dialog
 * where a sign matched twice and on a minimum-quantity message, and read the cart count before it
 * changed. The cart skill covers each.
 */
it("has an add-to-cart tool open an ID's own page, match names and choices by words and read the add's outcome where it shows", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  for (const line of [
    "Prefer opening a product by its ID at the site's own page for that ID over the site's search, which can hide an item that is out of stock.",
    "match it against the listings' names with `matchOption` from `pomerado/runtime`, never by whole title,",
    "Match the caller's value against a group's choices with `matchOption`, which reads past a price or note on a choice's label, never with a cleanup of the labels of your own.",
    "Wait for the add's outcome inside the dialog or region the site shows it in, with each sign scoped to match one element there, and read a cart count the page shows after the add with `waitForChange`, as the core skill's Confirm step says, never at once.",
    "When the page shows a per-item minimum or limit that the quantity, with what the cart already holds, falls outside, prefer refusing the same way before the add's commit mark, and name the site's message about it among the answers of the add's wait as a refusal.",
  ]) {
    expect(cart).toContain(line);
  }
});

/*
 * Cart and checkout tools went to repair on cases a skill line would have covered: a page state a
 * sibling tool on the same site already handled, a page-state check that ran before the caller's
 * own over-limit refusal or failed on a preselected option neither the tool nor the caller set, a
 * price limit refused because the page showed no final total before the purchase click, a
 * "standard" delivery matched by a site-internal option ID, a refusal
 * whose choices the field could not take or that left the caller's named options out, and a step
 * script that pasted a shared code block twice and could not compile.
 */
it("has cart tools carry over sibling handling, refuse the caller's input first and list choices the caller can send", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  for (const line of [
    "When the site has other cart tools (the core skill, `reference/site-tools.json`), prefer carrying over their handling of the page states this tool shares with them.",
    "Run each refusal of the caller's own input as soon as the page shows what it needs, before any check of the page's state that fails the run.",
    "Check only the options the tool sets or the caller asked for, never every checked box, and never fail or refuse because the page served one ticked. Before the purchase's final confirm, untick with one click a free box the page serves ticked whose only effect is beyond the order: unticking it changes no item, amount, delivery or payment, and the purchase goes through without it. Name each box unticked so in the confirm's `order` as `unticked`, and one that won't stay unticked as `selected`, leaving the caller to decide at the confirm. Read any other preselected option, a radio or required choice included, except a membership, subscription, trial or safety default the tool turns off, as page state and name it in `order` as `selected`, rather than failing.",
    "Check the caller's limit against the amount the order charges after credits, as the page shows it, before the purchase click. When the page shows each item's price but no final total before it, check the limit against the goods price, each item's price times its quantity, plus every shipping or other charge the page shows for the purchase, leaving out tax and anything the page doesn't show yet, and refuse for the limit only when that amount is over it; never require a full pricing summary for the limit. The confirm's `order` then gives that amount as its `total`, with `noFinalTotal: true`, each shown charge on its own line, such as `shipping` or `fees`, and no `tax`. Say plainly in a refusal or output that reports the amount that it is not the full total and that tax isn't included, never calling it the order total. When the caller set a limit and the page shows no final total and not every item's price, refuse with `InvalidInput`, `field` the limit, before the purchase click.",
    "Where the build runs test cases (testing skill), prefer including an item already in the cart, an item the site shows as unavailable, an item shown at a discounted price and an item the site's search shows twice, and, for a checkout, a cart under the store's minimum, a store that is closed or not delivering now, and a limit below the total. These are suggestions: a build that can't find such a case on the site goes on without it.",
    "and return the state the site shows, in its own words, before any commit mark,",
    "A state that lasts only for now, such as a store closed until it opens or not delivering at this hour, is the writes skill's no for now, with its own reason code and the time it takes orders again when the page shows one;",
    'A delivery speed left unset, or asked for as "standard", takes the free option the page offers that arrives soonest, for each shipment, in place of the tier the site presents as standard; with no free option, ask the caller to choose among the offered options, each with its fee where the page shows it, and an option to stop that orders nothing, rather than refusing.',
  ]) {
    expect(text("cart")).toContain(line);
  }
  // A box the page served ticked is unticked or named, never a reason to fail, and the confirm
  // names it outside any item's name.
  for (const line of [
    "every pre-checked box, such as one that saves the payment details, with any question about them answered, and untick a free box the page serves ticked whose only effect is beyond the order: unticking it changes no item, amount, delivery or payment, and the purchase goes through without it. Then fill the card",
    "which everyone sees unmasked, so never the recipient, street, unit, ZIP, an email or phone number or a card's details.",
    "and `selected` and `unticked`, up to 10 labels each of the options the page served preselected that the tool left as served and of the boxes it unticked (cart skill),",
  ]) {
    expect(text("caller-input")).toContain(line);
  }
  expect(text("caller-input")).toContain(
    "`available` lists only values the caller could send back unchanged in that field, each on its own, and a range goes in the message. When a refusal lists choices, list the site's standalone named options before entries from a broader list or picker.",
  );
  expect(text("core")).toContain(
    "paste it once at the top of the call's code, and each other shared code block once too, even in code joined from several parts,",
  );
});

/*
 * An accounting app's invoice list already showed the sent invoice, and the minter kept reading
 * other pages for minutes, some of them refused for not proving the record or for reading without
 * bound. The first bounded read-back that matches confirms the write, and nothing from before the
 * write, such as a list that has not reloaded, can match.
 */
it("has a write confirm from its first matching read-back, never from state before the write", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(writes).toContain(
    "- When a read-back is needed, the first one that matches confirms the write; stop there. It matches when it shows the written record after the write, found by something the write produced or entered (its number, its own reference or the values entered). Compare every field the caller asked for that the view shows (the read before the commit already checked what you entered), and list each one that differs in `saved_differences` (\"Check the read-back\"). Sites reformat what they save, such as line breaks, spaces and dates in the viewer's format, so compare text after the commit with `sameText`, as before it (the core skill's Confirm step). Prefer `readBackMatches` for a number the caller gave, such as a measurement, an amount or a quantity, since sites save numbers in their own format, such as 1,50 for 1.5. Compare a chosen option's value only where the view shows that value; otherwise compare the label it shows. When the write changed state that already existed, the same read is also the after read of the before-and-after comparison, which runs after `verified()` (\"Check the read-back\"). Write each read-back step to compare the requested fields in its own code and call `verified()` once it finds the record, so the first one that matches is the confirming step. Read one confirmation, list or detail view: find the record there by that identity, never by its position, such as the first or newest row, and prefer finding each value in it by a stable id, its column header or a `data-` attribute over its cell's position. Read only that record, and the view's other rows only where the before-and-after check or another skill, such as the cart skill, compares them. Read another page, in that same step before `verified()`, only for a field the view did not show and the tool's output promises.",
  );
  // Entered values find a record but never prove it new.
  expect(writes).toContain(
    "- State from before the write never matches. Require something only the finished write can show: the number or reference it produced, or a value it changed from what you read before it, such as a status that now reads Sent or a row that was not there. A list still showing the row from before the write, or a table that has not reloaded yet, neither confirms the write nor shows that it did not happen. Values you entered find the record but never prove it new. When they are all a create's read-back can match, read that list before the write too, in the session and the composed script, note the rows that already match (their count or ids), and count only a new one: a row whose id you had not seen, or the one match where there was none. When two rows match after the write and no noted id shows which one is new, values alone do not confirm it.",
  );
  // The rules on commit marks and uncertain outcomes stay as they were.
  expect(writes).toContain(
    "- Place a commit mark only on the step that sends the change to the site, such as a submit, save or confirm control, or a control whose handler sends the caller's change to the site.",
  );
  expect(writes).toContain(
    "- Never repeat a step blindly. If an `act` step fails after the page sent a state-changing request or opened a socket, after it entered a commit mark, or without returning a result at all (its page was lost), the write may already be committed;",
  );
  // The reference the skill points to confirms from its own commit response.
  expect(
    (await readFile("typescript/authoring/examples/write-readback.ts", "utf8")).replace(/\s+/g, " "),
  ).toContain("// The 201 with its Location confirmed the write. Record it now, with no further call.");
});

/*
 * A purchase whose receipt gave no order number opened the order history before its confirm to
 * note the orders already there, and opened another page to check an address the checkout already
 * showed. A write opens no side page before its commit only to note records, check the checkout
 * again or find the order it joins, and reads the list once after it to pick today's record.
 */
it("has a write open no side page before its commit, and find a receipt's missing number after it", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "Before a commit, and any confirm asked for it, never open a page the task doesn't pass through only to note the records already there, to check again a fact the checkout or review page shows, or to find which existing order the write joins; ask that confirm with what the task's own pages show, and take the list read before a create's write (\"The session\") only from a page the task passes through. When the commit's answer confirms the write but shows no number or time, the tool may read the account's order or record list once after it and match the records the site dates today by what the write entered and any total it showed. When not exactly one matches, return the identifier null with a field saying why, as for a value the record's page doesn't show (core skill), since the commit's answer showed none.",
  );
});

/*
 * A write that issued a document confirmed it by reading it back, then found that the site sends
 * one of the two requested files by email only and offers no way to fetch it. With every
 * requested output required and blocked as the only ending for one the site lacks, the build
 * ended with no tool although its one real write was done. After a verified write, it asks the
 * caller once whether to publish with that output null and a reason, and never fills it in.
 * Another write saved a record whose request listed an optional input the site's form has no
 * field for, and ended the same way; the same ask covers one such input, after the read-back.
 */
it("has a write ask once to publish without an output or optional input the site does not offer, after its verified write", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const writes = (texts.get("writes") ?? "").replace(/\s+/g, " ");
  expect(writes).toContain(
    "when the site already shows that a required part of the result cannot be verified, stop before the irreversible step. Ask once with a `confirm` question",
  );
  expect(writes).toContain(
    "Only the caller's explicit yes to this exact tradeoff permits the step; no, silence, an unrelated earlier approval, or consent to publish never does.",
  );
  expect(writes).toContain(
    "After the write, complete any safe read-back and record what the site verified, with null and a reason for the part it did not prove, even if the gap only becomes apparent then. Never repeat the write to fill the gap. The verified result stands even if the tool never publishes.",
  );
  expect(writes).toContain(
    "If the build meets its other requirements, ask once with `request_input` whether to publish with the narrower output",
  );
  expect(writes).toContain(
    "The same post-write publication question is allowed for an optional input the write left unset and the site has no field for; name that limit in the tool's description. An unanswered or declined publication question is not permission to publish.",
  );
  // The blocked ending for a capability the site lacks points to that ask first.
  const guide = (texts.get("workspace/AGENTS.md") ?? "").replace(/\s+/g, " ");
  expect(guide).toContain(
    'never invent a value or substitute a different field. For a write with missing proof, or a verified write whose site has no field for an unset optional input, follow the writes skill\'s "Compose and publish" rule before reporting this.',
  );
  // So does the rule that never offers to leave out an input or output the request names.
  expect(guide).toContain(
    'A field, input or output the request itself names is never such a capability: support it, or end with `report_blocked` saying why the site cannot; never offer to leave it out except as the writes skill\'s "Compose and publish" rule allows. That rule asks before an irreversible step when the site already shows that required proof is unavailable, and separates the verified result from the decision to publish.',
  );
});

/*
 * A write marked opening a form and typing an address as commits, then waited only for the
 * address suggestions. For an address outside the area the site serves, the site showed a notice
 * instead, so the run timed out with two marks entered and reported a possible change when
 * nothing had been sent. Marks go only on steps that send, and a wait names every answer.
 */
it("has a write mark only the steps that send and wait for every answer the site can give", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  // A lookup, suggestion, validation or analytics call from a control's handler, such as an
  // address autocomplete, sends no change, so it is never a commit. Nor is a click that only opens
  // a checkout or review page: a run that fails there placed nothing.
  expect(writes).toContain(
    "- Place a commit mark only on the step that sends the change to the site, such as a submit, save or confirm control, or a control whose handler sends the caller's change to the site. Opening a form and typing into its fields change only the page's own state, so leave them unmarked unless the site's requests show they save the caller's change beyond a draft ahead of the final submit; a lookup, suggestion, validation or analytics request saves nothing. A click that only opens a checkout or review page is no commit unless that click can itself complete the purchase. Place the first commit mark at the first step that saves on the site.",
  );
  expect(writes).toContain(
    "or a control whose handler sends the caller's change to the site. Opening a form and typing into its fields change only the page's own state, so leave them unmarked unless the site's requests show they save the caller's change beyond a draft ahead of the final submit; a lookup, suggestion, validation or analytics request saves nothing. A click that only opens a checkout or review page is no commit unless that click can itself complete the purchase. Mark every such step other than a draft the site saves on its own as a form opens or is filled, including saved form steps",
  );
  expect(writes).toContain(
    "- Mark the commit at the step that submits the booking or order; a hold that expires on its own, such as a reserved table or a cart timer, is not the commit.",
  );
  // The wait is its own rule, and a field error it reads on the caller's value is the caller's
  // input error.
  expect(writes).toContain(
    "the next step uses. - When a step waits for the site's answer, wait for every answer the site can give, such as results, a no-results message or an out-of-area notice, rather than waiting for results alone. A message about a value the caller gave, such as a field error, is the caller's input error: throw `InvalidInput` naming the field, with the options the site offers as `available` when it lists them.",
  );
  // The narrower click-only rule it replaces is gone, so the two never disagree.
  expect(writes).not.toContain("Mark only the step whose click saves or submits.");
  expect(writes).not.toContain("Opening or filling an unsaved form is not a commit step.");
  // These rules are hard rules, never a preference.
  expect(writes).not.toContain("Prefer placing the first commit mark");
  expect(writes).not.toContain("Prefer marking the commit");
  expect(writes).not.toContain("a control whose handler calls the site");
  expect(writes).not.toContain("return the site's refusal with the caller's options");
});

/*
 * A build marked the button that opened a yes/no box on the page as its commit, so the click that
 * accepted the box, the only one that sent anything, was refused as a repeat.
 */
it("has a write mark the click that accepts an in-page confirmation, not the one that opens it", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(writes).toContain(
    "sends no change is not the final submit: the box's own confirm control is. Leave that button unmarked, read the box, and call `enteringCommit` right before the call that clicks its confirm control",
  );
  // A button nothing shows to be harmless is still marked, so no write goes out unmarked.
  expect(writes).toContain(
    "When neither shows it, treat the button as the submit and mark it. - Place a commit mark only on the step that sends the change to the site",
  );
});

/*
 * A write saved over several pages refused the site's own code for an option on a later page,
 * which showed only labels, after earlier pages had saved, so a value problem became an outcome
 * the caller could not know. The site's option values and labels could be read before the first
 * save, from the form definitions an earlier page loaded. A cart write likewise saved a delivery
 * address, then refused as ambiguous an item the page listed in two places, so it looks up every
 * named item first and counts matches by the site's own item id.
 */
it("has a write check caller values against the site's own option lists before its first save", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "- Before the first commit mark, prefer looking up every existing entry the caller names, each item and option included, with read-only steps, in the session and on every run of the composed script. On a write saved across several pages, when the site's own option lists for a later page can be read before the first save and do not depend on what an earlier page saves, such as the form definitions or option data an earlier page loads, prefer reading them too and checking every caller value for those fields against them. Match each value by the site's option value as well as its label (forms skill), and count matching items by the site's own item ID where the page shows one (core skill). Refuse with `InvalidInput` and `available` before anything is saved when a value matches nothing. A refusal after an earlier save leaves a half-made record and an outcome the caller can't know.",
  );
  // A check that can only run after an earlier save keeps its honest possible change.
  expect(text("writes")).toContain(
    "A check that can only run after an earlier marked step, such as a total that shows only once a saved address step has run, runs before the later step's mark;",
  );
  // It sits after the refusal rule and its exceptions, so that rule's "those checks" still names
  // the checks before it.
  expect(text("writes")).toContain(
    "then throw `InvalidInput` that names the field by its label, and don't click again. - Before the first commit mark, prefer looking up every existing entry the caller names,",
  );
  expect(text("forms")).toContain(
    "Choose the option that matches the input value, by the option's value or its observed label pattern, and read back that the field took it. When the control shows only labels, prefer matching against the site's own table of option values and labels, such as the form definitions or option data the page or an earlier page loads, over the visible words alone, so an input holding the site's code for an option picks that option.",
  );
});

/*
 * A write whose own commit request came back 2xx or 3xx, with no error in its body or on the page
 * after it, went through, so the minter confirms it in the commit call instead of opening another
 * page to prove it. It reads the site back only when that request cannot settle the write.
 */
it("has a write confirm from its own commit request, and read back only when that cannot settle it", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    '- Prefer confirming the write from its commit request. Keep the click on the final commit control, such as Save, Send, Submit, Book or Pay, in its own step, except a pay press after the host\'s card fill, which goes in the fill\'s step (caller-input skill). Make that click only as the `action` of its call\'s `waitForOutcomeResult`. In the same call as that click, wait for the site\'s response to the request it sends, matched by the method and path the session saw carry the commit on the site, and by its body where the body shows the caller\'s values, as `references/write-readback.ts` does: a `{ response }` answer of `waitForOutcomeResult`, beside every way the page can answer, listing the site\'s error or validation message tied to that commit (`{ invalid: form }`) first; a notice not tied to it isn\'t an error and doesn\'t decide the outcome. The write went through when that response is 2xx or 3xx, a body the call can read shows no error, and the page shows no such error or validation message after it. A 201 whose Location names the new record went through as soon as it arrives, with no wait for the page. A 200 whose body reports an error, as GraphQL can, did not go through. A 202, or a 2xx whose body says the work is queued, went through too; return that in the output as a status in the core notation, such as `queued`, with the site\'s own word in a `status_label` field. Then read what the output promises from that response or from the page the commit left, match it to the caller\'s values, and call `verified()` with no argument just before returning, also when the page shows no confirmation, since that response already confirms the write. Declare `write: { confirmation: "readback" }`. Prefer not opening another page, such as a list, a history or an account screen, only to prove the write: a commit that went through, with the new record\'s id, already proves it. Return the tool\'s whole output, what the site gives for finding, opening, acting on, changing or undoing the record included (core skill, "Output fields"), from the step that confirms the write, read from the commit\'s response or the page it left: the caller or the site may cancel, refund or delete the record soon after, and a later read-back then shows less. Read each output field that describes the site\'s state as the write left it, from the commit\'s response or from the page once it shows the change, never from a read made before the change. In the same call as the click, read a success message that disappears on its own. When a commit step returned without calling `verified()` and its `stateChangingRequests` list the commit request with a 2xx or 3xx status, prefer confirming it in the next step from that response, with no error in its body or on the page as it stands, over waiting for a message that may be gone. Make no execute call after `verified()`: a later call reopens the effect. After the confirming step, further `act` steps are refused.',
  );
  // Every case the request cannot settle keeps a read-back.
  expect(text("writes")).toContain(
    "- Read the site's own proof instead only when the commit request can't confirm the write: no such request went out; it failed, got no answer or returned an error status; its body shows an error, or can't be read on an endpoint that reports errors with a 200, such as GraphQL or a batch call; the page shows an error; the commit went over a websocket or a GET link; or a later stage the site can still refuse, such as sending what an earlier click saved, sent no request of its own. Then prefer the confirmation the page shows after the click: an order, booking or reference number, or a success message or toast that appears after the click with no error on the page. Open the saved state, such as the orders page, the booking list or the updated profile, only when the page shows no confirmation. Match it to the caller's values, return the number or record in the output, and call `verified()` as above. A 200 from any other request is not a confirmation.",
  );
  expect(text("writes")).toContain(
    "Before any further write, run an `act` step that only reads the page, or the account only when the page can't tell. When `stateChangingRequests` shows the failed step's commit request went through, with a body you can read showing no error, that step starts from the page as it stands: check it for an error or validation message, read what the output needs, and call `verified()` there.",
  );
  expect(text("writes")).not.toContain("a 200 response is not a confirmation");
  expect(text("forms")).toContain(
    "Prefer confirming from the commit request the final click sends, checked as the writes skill says, and otherwise from the confirmation the page shows after the click, such as a reference number, a success message or a toast, never from another request's 200.",
  );
  expect(text("forms")).toContain(
    "Never call it for a status code without the page's error check (a 201 whose Location names the new record needs none), or a missing confirmation",
  );
  // The request list carries each request's response status for that check.
  expect(text("core")).toContain(
    "Each entry also lists its requests' final response `statuses` in order, and `unanswered` counts any with no answer when the step ended.",
  );
  expect(text("core")).toContain(
    "For a write session, the list shows the commit your step caused and any autosave, with the status the site answered: a 2xx or 3xx on the commit's route, with no error after it, is what the writes skill confirms from. A 200 whose body reports an error, as GraphQL can, did not go through.",
  );
});

/*
 * A purchase whose order request answered 200 with a body nobody could read, on a page that
 * showed no outcome, went first to the account's order history. An unclear write reads the page
 * it landed on first and the account only when the page can't tell, and only a commit reply it
 * can read counts as having gone through.
 */
it("reads an unclear write back from the page first, and the account only when the page can't tell", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const writes = (texts.get("writes") ?? "").replace(/\s+/g, " ");
  expect(writes).toContain(
    "Before any further write, run an `act` step that only reads the page, or the account only when the page can't tell.",
  );
  expect(writes).toContain(
    "When `stateChangingRequests` shows the failed step's commit request went through, with a body you can read showing no error, that step starts from the page as it stands",
  );
  expect(writes).not.toContain("reads the page or the account");
});

/*
 * A write's own status and body checks for its commit response missed a case each time, such as
 * a 3xx it rejected or a success field holding an error word, and each fix opened another. The
 * writes skill and its reference confirm each commit through the runtime's one check.
 */
it("points a write's commit confirmation at confirmCommit", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(writes).toContain(
    "- Check every commit with `confirmCommit(answer, page)`: import `confirmCommitCode` from `pomerado/runtime`, paste it after `waitCode` in each commit call, once the form is filled and just before the click's wait, and pass it the `{ response }` answer of that click's `waitForOutcomeResult` and the page. It applies the commit-response and page-error rules above in one place, so prefer it over writing your own status and body checks. Count a commit done only when it reports done, or, when it reports unclear, once a read-back as below finds the written record, and call `verified()` once the last commit is done. On unclear, never click that commit again unless a `notCommitted` rule above allows it, and when the read-back can't find the record, throw `OperationFailure` with its reason instead of returning. On not_done, end as the site-refusal rules above say.",
  );
  const reference = await readFile("typescript/authoring/examples/write-readback.ts", "utf8");
  expect(reference).toContain("${confirmCommitCode}");
  expect(reference).toContain("await confirmCommit(answer, page)");
  // Pasted after the fills, so what the fills draw is noted, and before the click's wait.
  const paste = reference.indexOf("${confirmCommitCode}");
  expect(paste).toBeGreaterThan(reference.lastIndexOf(".fill("));
  expect(paste).toBeLessThan(reference.indexOf("await waitForOutcomeResult("));
});

// A write that passed the page's headings to `verified` lost its receipt. With no argument there
// is nothing to get wrong, so no skill or reference teaches the argument form any more.
it("teaches every write to call verified() with no argument and declare a read-back", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const examples = await readdir("typescript/authoring/examples");
  for (const name of examples)
    texts.set(name, await readFile(join("typescript/authoring/examples", name), "utf8"));
  expect(
    [...texts].filter(([, text]) => /verified\(\s*\{|confirmation: "message"/u.test(text)),
  ).toStrictEqual([]);
  expect(placeOrder.write).toEqual({ confirmation: "readback", commits: ["place-order"] });
  expect(bookSeat.write).toEqual({ confirmation: "readback", commits: ["book-seat"] });
});

/*
 * A form saved over several pages: the first save of one page kept the site's own value for a
 * number the caller gave, the next page did not show it, and the final commit went out with the
 * site's value. A second save of that page keeps the caller's value. The write reads back each
 * saved value the site shows before its final commit, saves the page once more when one differs
 * and saving it again updates the same record, and stops when it still differs. A value the tool
 * picked from the site's list is compared as the label it picked: a caller's CA picked as
 * California reads back as California, which readBackMatches never confirms for CA.
 */
it("has a write read back each saved caller value before its final commit, and save a page again once", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(writes).toContain(
    "- On a form saved over several pages, before the final commit, read back what the site saved for the caller's values, from a summary, a review page or each saved page, in the session and in the composed script. Compare each value the site shows with `readBackMatches(shown, wanted)` from `pomerado/runtime`, against the option the tool picked when it picked one, or the site's version of a typed value it rewrote (above): `wanted` is that option's label or that version, and the caller's value otherwise. It accepts the same value in another format or word order, such as 1,50 for 1.5, and every number must be the caller's, the same numbers in the same order. When the site kept a different structured value, save that page again once with the same entries and read it back again, but only when saving it again updates the same record or page, never when the save adds an item, such as a cart line or a row. Prefer `saveAndReadBack` from `pomerado/runtime` for such a page's save, with the free-text fields in `freeText`: it does both and returns the values that still differ. When a structured value still differs, or a page whose save adds an item kept a different structured value, stop before the final commit's mark and throw `InputNotApplied` with its `field`, `requested` and `applied`. Prefer keeping a free-text value the site saved differently: later read-backs compare against it, and the output lists it in `saved_differences` (\"Check the read-back\").",
  );
  expect(readBackMatches("California", "California")).toBe(true);
  expect(readBackMatches("California", "CA")).toBe(false);
  expect(readBackMatches("Yes", "true")).toBe(false);
});

/*
 * The read-back after a commit decides whether the tool calls verified(). It compares with
 * sameText, which refuses a different value that holds the wanted one, such as Not paid for Paid.
 * readBackMatches, for a page saved before the final commit, accepts it.
 */
it("has a write compare its read-back after the commit with sameText, which refuses Not paid for Paid", async () => {
  const writes = ((await renderedTexts("typescript/authoring")).get("writes") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(writes).toContain(
    "so compare text after the commit with `sameText`, as before it (the core skill's Confirm step).",
  );
  expect(writes).not.toContain("compare text after the commit with `readBackMatches`");
  for (const [shown, wanted] of [
    ["Not paid", "Paid"],
    ["Premium Economy", "Economy"],
    ["West Virginia", "Virginia"],
    ["Jane Mary Doe", "Jane Doe"],
  ] as const) {
    expect(sameText(shown, wanted), `${shown} | ${wanted}`).toBe(false);
    expect(readBackMatches(shown, wanted), `${shown} | ${wanted}`).toBe(true);
  }
});

// A click that saved nothing but flagged a field no question may ask ends as the caller's refusal,
// with the step unsent, never a second click.
it("has a write refuse a field no site-field question may ask once its click saved nothing", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "When `blockingRequiredFields(form, before, { unaskable: true })` returns `{ unaskable: true }` after the step's first click, the click saved nothing but a field it flagged is one no site-field question may ask, such as a card or bank field: call `notCommitted` for the step, then throw `InvalidInput` that names the field by its label, and don't click again.",
  );
});

// The click's proof puts its step back before the site-field question, so a run that ends on the
// question reports nothing sent.
it("has a write put its step back before asking a field its click proved missing", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "When such a field shows only after the step's click, ask it once `blockingRequiredFields` returns it, which proves the click saved nothing: call `notCommitted` for the step before you ask, then fill the answer, check the step again, then call `enteringCommit` again with the step's name, and click once.",
  );
  expect(text("caller-input")).toContain(
    "A second click on a marked step is not a resubmission when `blockingRequiredFields` returned the fields you asked for and you called `notCommitted` for that step before asking: fill the answers, check the step again, then call `enteringCommit` again for that step, and click once, as the writes skill says.",
  );
});

// A quote that expired before its commit is refreshed and committed once more, and a commit the
// site refused with nothing created goes back unsent. Guardian's reviews accept both, so a write
// that follows the skill is neither denied as a second submission nor flagged at publication. A
// page can hold the quote it got when it loaded, so the commit step loads the checkout again for a
// fresh one and selects it there: selecting it again alone can send the old one back. A quote can
// also lapse while the caller answers the purchase's confirm, so that step takes it after the yes.
it("has a write retry an expired quote once, which Guardian's reviews accept", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const writes = (texts.get("writes") ?? "").replace(/\s+/g, " ");
  expect(writes).toContain(
    "can expire before the commit, for example while the step waits for review or the caller's answer, and selecting it again can send back the quote the page already holds. A hold that ran out, such as a reserved table's checkout timer, is the site's timer, never its refusal of the booking: never end the run as the site declining it on that page, but start the checkout again and choose the same slot once, as below; only a fresh look that shows the slot gone is that refusal. So have the commit step, after the caller's yes to a purchase's final confirm asked right before it, go to the checkout page's URL again, since a reload can resend the form that loaded the page, or start the checkout again, right before its mark, then select the fresh quote, set again any earlier choice this may have reset, such as the tip or a declined add-on, and check the quote and those choices against the caller's limits, such as the cap and the same item or route, before the mark as above, all in that one step, or right before the card fill when the host fills the card.",
  );
  expect(writes).toContain(
    "When the site answers the click by saying the quote expired or the price changed, with that proof that it created nothing, call `notCommitted` for the step with `{ siteRefused: true }`, refresh the quote the same way and check it again, then call `enteringCommit` again and click once more.",
  );
  expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
    "Nor is it when the site's own answer to the first click refused it as a whole and showed nothing was created, such as a quote that expired or a price that changed, and the step called notCommitted for that step once, refreshed the quote and checked it against the caller's limits before entering it again for one more click.",
  );
  expect(guardianPublicationPolicy).toContain(
    "Nor is a `notCommitted` for a step right after the site's own answer to its click refused it as a whole and showed nothing was created, such as a commit response reporting an expired quote and no record, followed by a refusal, or an `OperationFailure`, with the site's words, or by one refresh, a check of the fresh quote against the caller's limits and one more entered click.",
  );
});

// A choice the caller approved can show a time that moves with the clock, such as an
// as-soon-as-possible delivery window or a ride's pickup time, so a re-check before the commit that matched its exact text
// refused a choice the site still offered. The writes skill matches it by its kind or name and any
// time that stays fixed, with the price it shows checked against the caller's limits, in the
// commit step's fresh quote and every other re-check before a commit, and keeps it when the page
// leaves out a value an earlier check read. Guardian's publication review says the same of the
// moving time.
it("has a re-check before a commit match the approved choice by its kind or name and fixed time", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const writes = (texts.get("writes") ?? "").replace(/\s+/g, " ");
  expect(writes).toContain(
    "or right before the card fill when the host fills the card. There, and in any other re-check before a commit, match the choice the caller approved by its kind or name and any time it shows that stays fixed, not by a time that moves with the clock, check the price it shows against the caller's limits as above, and keep it as approved when only that time changed, even when the page leaves out a value an earlier check read. For a choice whose shown time moves with the clock, `readBackMatches` and `sameText` from `pomerado/runtime` take `{ ignoreClockTimes: true }` to compare its kind or name without its times. When the site answers the click",
  );
  expect(guardianPublicationPolicy).toContain(publicationApprovedChoicePolicy);
});

// A card the host fills from a payment method works only minutes, and a review after the fill can
// outlast it. So the step that fills it presses straight through to pay, any submit that sends the
// card included, and Guardian judges that whole step before the cardholder approves; a later step
// that sends the card or presses pay without filling again is denied. A card_fill execution, which
// clicks nothing, takes card handles only, so a payment method's card is never filled in a step of
// its own.
it("has a paying step fill the card and press through to pay in one reviewed step", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const flat = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(flat("caller-input")).toContain(
    "call `fillCard({ fields: [{ selector, slot }], total })` in the act step that presses pay, never as a `card_fill` execution,",
  );
  expect(JSON.stringify(JSONSchema.make(ExecutionRequest))).toContain(
    "Handles only: when the host fills the card from a payment method, call fillCard in the act step that presses pay instead.",
  );
  expect(flat("caller-input")).toContain(
    "The host fills the card and clicks nothing, so the step that calls `fillCard` goes straight on to every press after it, under the write's commit rules: any submit that sends the card, then pay. The host reviews that whole step before the cardholder approves, then runs it through with no other review.",
  );
  expect(flat("caller-input")).toContain(
    "Then fill the card and press pay in that one step, with no question between them unless the checkout itself requires one.",
  );
  expect(flat("caller-input")).toContain(
    "such as a pickup time that moved from 12:15 to 12:30, don't go back to change it, and don't press again in a later step after a press failed, unless the host says the press never reached the site. Report it instead: a build ends with `report_blocked` naming it, and a run fails saying so, before the order's commit mark when it can.",
  );
  expect(flat("writes")).toContain(
    "Keep the click on the final commit control, such as Save, Send, Submit, Book or Pay, in its own step, except a pay press after the host's card fill, which goes in the fill's step (caller-input skill).",
  );
  expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
    "The order must go out right after the fill, in the same step, so that step is judged whole before the cardholder approves: deny source that calls fillCard unless it goes straight on to every press after it through pay, any submit that sends the card included, with no question between them that the checkout doesn't require. At that pay press check only that the total equals the card-fill step's total and is within any trusted_authority.paymentLimit, and that the pay press enters its commit mark, presses once and changes nothing else, and allow it. After a payment-method fill, deny a later step that sends the card or presses pay without filling the card again.",
  );
  // A checkout that asks for the card before its final total fills on the caller's limit, or with
  // none the amount shown so far, and the final total, once shown, decides before pay.
  expect(flat("caller-input")).toContain(
    "A checkout that asks for the card before it shows a final total takes the caller's limit as `total`, or, with none, the amount it shows so far: each item's price times its quantity plus the shipping or fees it shows, with no tax. Fill the card only when that amount is within any limit the caller set, after the purchase's final confirm passed that amount as the `order`'s `total` with `noFinalTotal: true`, never calling it the order total. Before pressing pay, read the final total when the page shows one; when it is over `total`, press nothing: refuse for the limit as the cart skill says, or report it as below. When the page shows neither a final total nor every item's price, fill nothing and refuse.",
  );
  expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
    "On a checkout that asks for the card before it shows a final total, check instead that the step's total is the caller's limit, or with no limit the amount it shows so far, each item's price times its quantity plus the shipping or fees it shows, with no tax, and that this amount is within the step's total; at the pay press below, the final total, when the page shows one, need only be no more than that step's total.",
  );
});

// A booking site that shows its amount due now or its cancellation terms only once its checkout
// holds the slot gets its confirm asked there, as the caller-input skill said, but the publication
// review then refused the card approval and fill after the yes on that hold. So after the yes the
// tool chooses the same slot again for a fresh hold and pays on it, approveCard included, and
// Guardian's approveCard rule allows that.
it("has a booking whose terms show only once the slot is held confirm there, then pay on a fresh hold", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const callerInput = (texts.get("caller-input") ?? "").replace(/\s+/g, " ");
  expect(callerInput).toContain(
    "When the amount due now, or its refund or cancellation terms, show only once the hold has started, choose the slot, then ask the purchase's final confirm on that checkout with its amount due now as `total`, its prompt quoting the terms it shows. Never fill on that hold, which came before the yes: after the yes, call `approveCard({ total })` as above, then in that same step choose the same slot again for a fresh hold, read the checkout's amount due now and, when it is that total, fill the card and press pay as above.",
  );
  expect(callerInput).not.toContain("ask once the checkout shows it");
  expect(guardianExecutionPolicy(nativeExecutionEnvironment)).toContain(
    "or a deposit with the refund or cancellation terms that confirm quoted; or, where the page showed that amount or those terms only on the checkout of an earlier hold, where that confirm was asked, when the same step then chooses the same slot again for a fresh hold and fills and pays on it, never on the earlier hold. Judge the fill and pay press after it by the rules above, and allow choosing the same slot again once after the site's hold ran out, which is its timer, not a refusal, besides choosing it again for the fresh hold above.",
  );
});

// Guardian judges a save setting by what the page shows a person, and an earlier execution's
// change by its commit record and source, not by a test attribute or a guess.
it("has Guardian judge saved payment and earlier writes only from what shows them", () => {
  const policy = guardianExecutionPolicy(nativeExecutionEnvironment);
  expect(policy).toContain(
    "Optional saved payment/private information is off unless explicitly authorized, judged only from a control or label the page shows: a data-test attribute names a test hook, never a setting.",
  );
  expect(policy).toContain(
    "unless a listed write's own source could have made the same change without that mark. Never claim an earlier execution made a change that neither its sent nor its own source shows.",
  );
});

// A screen right before the commit, such as a confirm screen, can leave out a value the write
// already checked. The marked call re-reads only what its page shows, so that alone does not
// stop the write.
it("has the marked call re-read only what its page shows", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const writes = (texts.get("writes") ?? "").replace(/\s+/g, " ");
  expect(writes).toContain(
    "it re-reads only what a change since the checks would make wrong and its page shows, such as the total and items they read, and when one moved it returns before clicking",
  );
});

// After an action, a page state can show for a moment and be gone before the tool reads it, while
// the site's own reply to the action's request already settled the outcome. The tool prefers that
// reply over what the page shows, apart from an error the page shows.
it("has the site's reply to an action's request count over what the page shows", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const core = (texts.get("core") ?? "").replace(/\s+/g, " ");
  expect(core).toContain(
    "After navigation or any action, wait for a unique operation control or page state before testing absence or choosing a branch or fallback; after an action, prefer the site's own reply to the request the action sent over what the page shows, apart from an error the page shows.",
  );
});

// A tool that read a step's values and presence checks one locator call at a time paid a round
// trip for each, and one that waited a set time after a click the site had already answered paid
// that time on every run. One that opened another page to prove an action the page it left already
// confirmed, or read the same page again, paid a page load or a read for nothing.
it("has a step read everything in one go and confirm a click from the site's answer", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const core = (texts.get("core") ?? "").replace(/\s+/g, " ");
  expect(core).toContain(
    "Read everything a step needs, its values and the presence checks its guards make, in one go with `readPageFields` (`visibleTextCode`), which waits once for the page and then reads them all in one call; it reads a target in a shadow root or an iframe as missing, so check such a target with a separate read.",
  );
  expect(core).toContain(
    "When a click gets an answer from the site, confirm it from that answer instead of waiting a fixed time.",
  );
  expect(core).toContain(
    "After an action, trust the site's own confirmation on the page it leaves you on. Open another page to check only when that confirmation is missing or doesn't name what you did. Read each page once, after it settles.",
  );
});

// A tool that probed a page with a count or visibility check over and over before it read it, set a
// choice twice or read a cart three times paid each round trip on every run; one made faster that
// dropped a re-wait on an uncertain write result failed its first real run. A read that kept a
// browser fallback its cases never needed, or read a data response's values again from the
// rendered page, paid for it on every run that took that path. The core skill has a tool wait once
// and read once, set each choice once and keep every guard a write needs, and the publication
// skill has an example run again after an edit. The cart skill's checkout is checked below.
it("has a tool wait once, read once, set each choice once and keep its guards when made faster", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  for (const sentence of [
    "Don't re-wait for a state already proven, such as the answer `waitForOutcome` returned. Keep short caps on waits that may never fire.",
    "2. Set. Set settings and filters, such as a location, store, sort or item option, once, in one visit, before reading results or adding. Apply each input's value through the page's own control, in the order the page's groups depend on each other. Read a chooser or options panel once, plan every pick, then make them, and re-read it only after a pick redraws it, since one choice can change the options of the next.",
    "run independent checks together, merge back-to-back reads of the same controls into one read, and read each value once, reusing it at later steps unless a change would make it wrong. Wait once for the site's own sign that the next step is ready, then read what you need in one in-page read, with no poll loop of your own where a runtime wait fits, no fixed sleeps and no repeated `count()` or visibility probes.",
    "Don't probe for things a page usually lacks, such as an empty-state message; check for them in the same wait or read as the expected state",
    "at least 30 s on a wait for something the step needs to draw or load",
    "To confirm a write, prefer the replies the site's own page already makes, observed passively, over reopening a page, and never fetch or send a request yourself to do it.",
    "Speed never removes a refusal, a check, a question or a spending limit, nor a write's fallback, apart from a check that repeats an earlier check of the same fact that the tool makes on every run that reaches it, with nothing between them that could change it (above). A read may drop a fallback its test cases prove unnecessary: a case where the fallback fires, such as an empty result or a refused value, shows the main path already gives its answer there. Each run that falls back to the browser spends about 30 to 60 s. On an uncertain write result, wait again and never repeat the click.",
    "Check once, on the example while you build, that it matches what the page shows; the tool then reads each value once, from that data, with no wait for its rendered copy and no second read of the page to confirm it. A data response is whole when it arrives, so `waitForValues` and `waitForRows` are for values read from the page.",
  ]) {
    expect(text("core")).toContain(sentence);
  }
  expect(text("publication")).toContain(
    "After any edit to a read's flow that follows a test run, run its example again from the start before publishing, under the usual read rules: an example proves only the source it ran.",
  );
});

// A tool that probed for things a page usually lacks with a count or visibility check of their
// own, in its code or in a wait's `check`, waited out a host's hold on the probes that found
// nothing while the page had just loaded. One that tested visibility across the whole page, or
// read a whole region again for each value, paid for every element there. The core skill has
// such things named as a wait's answers or read in its one read, and every check scoped to the
// elements it is about; its navigation reference finds the results region by its own selector,
// the writes skill's checkout reference names its conditional offer as an answer of each wait
// for the review, the hand-off reference names the confirmation and the form as answers of one
// wait, and the layout reference reads its loading sign in its one read, none of them with a
// probe of its own.
it("has a tool check for what a page usually lacks in its one wait or read, and scope every check", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const core = (texts.get("core") ?? "").replace(/\s+/g, " ");
  expect(core).toContain(
    "Don't probe for things a page usually lacks, such as an empty-state message; check for them in the same wait or read as the expected state: name them as answers of that wait, or read them in that one in-page read, never with a separate `count()`, `isVisible()`, `isHidden()` or `all()`, in the tool's code or in a wait's `check`. On a page that just loaded and may still change, a host may hold the probes that find nothing, up to 2 s in all, to see whether the thing appears, but never a wait's look at an element you named as its answer.",
  );
  expect(core).toContain(
    "Scope every check to the elements it is about, found by their own selectors, such as a dialog check to the page's dialog elements, never every element on the page; don't test `:visible` or `:not(...)` across the whole page, or read a whole region again for each value.",
  );
  const navigation = await readFile("typescript/authoring/examples/navigation.ts", "utf8");
  expect(navigation).toContain(`page.locator('[aria-label="Search results"]:not([aria-busy="true"])')`);
  expect(navigation).not.toMatch(/locator\(\s*['"`]:(?:not|visible)/);
  const writeSession = await readFile("typescript/authoring/examples/write-session.ts", "utf8");
  expect(writeSession).not.toMatch(/\.isVisible\(|\.isHidden\(|offer\.(?:count|all)\(/);
  expect(writeSession.match(/waitForOutcome\(\s*\{ offer, place \}/g)).toHaveLength(2);
  const handOff = await readFile("typescript/authoring/examples/browser-handoff.ts", "utf8");
  expect(handOff).not.toMatch(/\.isVisible\(|\.isHidden\(|confirmation\.(?:count|all)\(/);
  expect(handOff).toContain("waitForOutcome({ confirmation, form }");
  const variants = await readFile("typescript/authoring/examples/variants.ts", "utf8");
  expect(variants).not.toMatch(/\.count\(|\.isVisible\(|\.isHidden\(|\.all\(/);
  expect(variants).toContain("table.or(cards).or(loading).evaluateAll(");
});

// A tool that waited for its whole section to show no loading placeholders timed out on two the
// site kept up beside the part it read, before it changed anything. A check after extracting that
// the page did not re-render pays off only on a list that loads more as you scroll.
it("has a step wait only for what it reads or acts on, and re-check a scrolling list after extracting", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const core = (texts.get("core") ?? "").replace(/\s+/g, " ");
  expect(core).toContain(
    "Wait only for the part of the page you read or act on; a placeholder or changing region elsewhere is not a reason to keep waiting.",
  );
  expect(core).toContain(
    "After extracting from a list that loads more as you scroll, confirm the page did not re-render under you: the same IDs for the rows you returned, the same values for the fields you returned, and the same URL as before extraction. If any changed, read again within the deadline.",
  );
});

// A booking tool required a dialog's title to equal a seating name exactly, and stopped when the
// site added the venue's name to it. A check reads the page's own words loosely.
it("has a check not require the page's text to match exactly", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const core = (texts.get("core") ?? "").replace(/\s+/g, " ");
  expect(core).toContain(
    "Don't require the page's text to match exactly: sites add to, shorten and reword their labels.",
  );
});

// A checkout confirmed a saved delivery time by rebuilding its label and comparing it with the
// page's words, which the site wrote differently on each page, so each repair fixed one wording
// and the next one failed. The Confirm step, which the writes and cart skills' read-backs follow,
// confirms a saved choice by the site's own id before it compares any text.
it("has a check confirm a saved choice by the site's own id", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const core = (texts.get("core") ?? "").replace(/\s+/g, " ");
  expect(core).toContain(
    "Confirm a saved choice by the site's own id for it, such as an element's id or value attribute or the id in the reply to the save request, and by its wording only when the site gives no id for it. Compare text read back with `sameText(shown, wanted)`",
  );
});

// A check for something neither the caller asked for nor the tool changes, or one that needs the
// page to show something a correct run may not show, stops correct runs of every kind of tool. So
// each check guards the caller's request or the tool's own change, a write's checks only what its
// action depends on, an item's price that differs between a purchase's pages never refuses it, a
// repair first loosens one that stopped a right page, a write's pre-commit option check stops only
// on a paid option the page shows selected, and the publication skill says the review finds such a
// check in every tool.
it("has every tool's checks guard only what the caller asked for or the tool changes", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("core")).toContain(
    "A tool's check guards what the caller asked for or what the tool itself changes: it proves the caller's request before the step it guards and the tool's own change after it, stops on anything else only for a problem the page shows, not for something it can't find, and passes on every page where the task went right. A write never stops on page state the caller did not ask for and its action does not depend on, and reads it as it is and reports it; its action depends on whether the site refuses it and, for a purchase, on what it buys and how many, each paid option, the price or total against a limit the caller set, the address, the payment and the final confirm with the items and total it showed. Compare a value with the caller's input only where the page shows it in full; a summary that shows only part of it is unknown, not a mismatch. Tax, fees or shipping can make an item's price differ between a purchase's pages, so never match its items across pages by price or refuse it only because their prices differ: the items, their options and quantities still have to match the request, and the caller's limit still caps its total. Don't require the page's text to match exactly: sites add to, shorten and reword their labels. A repair's first move on a check that stopped a run where the task went right is to loosen it, or remove it when it guards neither the caller's request nor the tool's own change, not to add another; a check on what a write's action depends on stays, and the repair fixes how it reads and matches the page.",
  );
  expect(text("writes")).toContain(
    "An add-on toggle, a pre-selected paid option or a lone saved payment method or address is still a choice to ask about. Never keep, clear, accept or decline one of those unasked. A purchase's script unticks without asking (cart skill) a free box the page serves ticked whose only effect is beyond the order: unticking it changes no item, amount, delivery or payment, and the purchase goes through without it.",
  );
  expect(text("forms")).toContain(
    "A purchase still unticks without asking (cart skill) a free box the page serves ticked whose only effect is beyond the order: unticking it changes no item, amount, delivery or payment, and the purchase goes through without it.",
  );
  expect(text("writes")).toContain(
    'check the total, or, with no final total, the goods price and shown charges (the cart skill\'s "Minimums and refusals", for any purchase), against any limit the input sets, stop when the page shows a paid option selected that neither the input nor an answer settles, and check the items, address and payment.',
  );
  expect(text("publication")).toContain(
    "- a tool's checks reject no run whose page shows the task went right, and one guarding what neither the caller asked for nor the tool itself changes stops only for a problem the page shows; a write never stops on page state the caller did not ask for and its action does not depend on;",
  );
  expect(text("publication")).toContain(
    "- a composed write reproduces the session's flow and returns the confirmation or read-back it declares, without committing twice; among its checks, a before-and-after comparison",
  );
});

// A consent banner whose text also agrees to the site's own terms is still a consent banner, and a
// prompt whose own purpose is accepting terms is not. The core skill and Guardian say the same.
it("has the minter and Guardian treat a consent banner that bundles the site's terms as a banner", async () => {
  const texts = await renderedTexts("typescript/authoring");
  for (const text of [
    (texts.get("core") ?? "").replace(/\s+/g, " "),
    guardianExecutionPolicy(nativeExecutionEnvironment),
  ]) {
    expect(text).toContain(
      "Such a banner stays one even when its text says accepting it or using the site also agrees to the site's own terms",
    );
    expect(text).toContain("marketing prompt or a separate prompt whose own purpose is accepting terms");
    expect(text).not.toContain("terms the site asks");
  }
});

// A commit the page itself refused, or one the site answered with an error other than a server error
// whose record then reads back as the script read it before the mark, goes back unsent with the
// site's proof, so the run reports the write not applied. A read-back counts only for fields the
// write sends a different value for, and only toward a refusal, never another click. Guardian counts
// a put-back that rests on a timeout, silence or a missing element as a finding.
it("has a write put a step back only on the site's own refusal or an unchanged read-back", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const writes = (texts.get("writes") ?? "").replace(/\s+/g, " ");
  expect(writes).toContain(
    "When the page shows the site's own refusal of that write, or the site answered the commit with an error that is not a server error and a fresh read of the same view you read before the mark shows each field whose sent value differs from that read unchanged, prefer the same put-back and ending as above; never on silence or a missing element.",
  );
  expect(guardianPublicationPolicy).toContain(
    "Nor is one after the site answered the click with an error that is not a server error and a fresh read of the same view the script read before the mark showed each field whose sent value differs from that read unchanged, followed by a refusal, or an `OperationFailure`, with the site's words, and no further click. A `notCommitted` resting on a timeout, silence or a missing element is a confirmation finding.",
  );
});

// A write still refuses an option the page does not offer, unless the caller's own task asks for
// whatever the site ends up with: then it follows the site's preselected substitute and returns it.
it("has a write follow the site's substitute only when the caller's task asks for what it ends up with", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const writes = (texts.get("writes") ?? "").replace(/\s+/g, " ");
  // The refusal rule, which leaves a site's no to the rule below, and the exception right after it.
  expect(writes).toContain(
    "- When one of those checks rules the task out, such as a total over the caller's limit (its `over_price_limit` is returned, below), a variant the page does not offer or no control for the action at all, the script refuses before the mark with `InvalidInput` (the caller-input skill, \"Throw the error that matches what happened\"), or returns a refusal its output schema declares before its first mark (below).",
  );
  expect(writes).toContain(
    "A report of the form's fields, its validation messages or the options to pick from is a refusal (`InvalidInput` with `available`) or a failure (`OperationFailure`), not the write's output.",
  );
  expect(writes).toContain(
    "or when the site's no rules out every input the tool could take (`site_declined`). - When the caller's own task asks for whatever the site ends up with, such as the product a quote ended up on, follow the site's preselected substitute and return the value the site used instead of throwing `InvalidInput`. Only the caller's task text counts this way; an output field or description you wrote does not. - When a write's form adds required fields",
  );
});

// The core and caller-input rules that refuse an unoffered value or forbid another one each name
// that one exception, so no older rule reads as overriding it.
it("has every unoffered-value rule name the task-asked substitute exception", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  const only =
    "a write follows the site's preselected substitute only when the caller's own task asks for whatever the site ends up with (writes skill).";
  const instead =
    "A write follows the site's preselected substitute instead when the caller's own task asks for whatever the site ends up with (writes skill).";
  expect(text("core")).toContain(
    `The same proper noun in another usual form is not a near match (input schema above). ${instead} - An option the page still shows`,
  );
  expect(text("caller-input")).toContain(
    `never click, type or wait for a value the page did not offer. ${instead} Never pick another value`,
  );
  expect(text("core")).toContain(
    `A write treats it as the site's no to a valid request (writes skill), with the selectable options as its alternatives. Neither picks another value for the caller; ${only} - For an input whose options depend on another`,
  );
  expect(text("caller-input")).toContain(
    `Don't add your own constraints between inputs, filter them, or swap in a value the caller didn't give; ${only} For example,`,
  );
  expect(text("caller-input")).toContain(
    `The caller corrects the input and runs again. ${instead} - \`InputNotApplied\`:`,
  );
  expect(text("caller-input")).toContain(
    `it follows .agents/core/SKILL.md ("Configure, then read"), which never substitutes another value; ${only} Asking the owner`,
  );
  expect(text("caller-input")).toContain(
    `- An option the page still shows as unavailable once every other input is set, such as a booked date or a sold-out size: not an error on a read, the site's no to a valid request on a write (core skill, "Configure, then read"); ${only} - A read whose site says no`,
  );
});

/*
 * The site's own no to a valid request, such as sold out or not offered for these facts, is the
 * task's answer, not a broken tool and not the caller's input error. A tool returns it as a
 * refusal its output schema declares, with one plain sentence saying nothing changed, quoting the site's words in `site_message`, from what
 * the site shows in that run only. A field error on the caller's value stays the caller's input
 * error, and a challenge, block or error page stays a failure. After a commit mark the tool
 * returns the refusal only where the declared-refusal rule says it completes the run there, which
 * the standalone rule never does, so the standalone text never contradicts itself.
 */
it("has a tool return the site's no to a valid request as a declared refusal quoting the site", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("writes")).toContain(
    "when it lists them. - When the site says no to a valid request, such as sold out, no availability, not eligible, not offered for these facts or not served in this area, that no is the task's answer. Return it as a refusal the output schema declares (below), with a `reason` code of the tool's own, listed in the tool's description, a `message` of one plain sentence saying nothing changed, `site_message`, the site's own words exactly as the page shows them, and any alternatives the site offers, exactly as shown, and before a commit mark never as an `InvalidInput` that blames the caller's input or as a thrown failure. When the site leaves the caller a real choice instead, ask (caller-input skill). Return it only from what the site shows in this run, never from a rule copied into the tool's own checks, and never from a challenge, block, access-denied, error or maintenance page, which is a failure (`OperationFailure`). After a commit mark, return it only where the declared-refusal rule below says one returned there completes the run; otherwise prefer throwing `InvalidInput` with the site's words. - Check availability first, and tell a no for now from a lasting one. Before the first commit mark and before asking the caller anything the page doesn't need first, check, as soon as the page shows it, that the site takes the request now and that what is requested is available: the store is open and taking orders, and the item, variant, quantity, time slot and delivery or pickup method can be had. When the site shows it takes the request later, such as a store that is closed until it opens, not delivering or taking orders at this hour, or a time slot that is full for now, return the refusal above there, with a `reason` code of the tool's own ending in `_for_now` (such as `store_closed_for_now`) and `site_message` quoting the page, including the time it takes the request again when the page shows one. A sold-out item is a no for now only when the page says when it returns, such as \"back tomorrow\"; otherwise it is the refusal above, as is any lasting no, such as an item or service the site doesn't offer, an area it doesn't serve or an account that isn't eligible. - When the site swaps the request for something the caller didn't ask for, such as another product, a later date or a higher amount, stop before the step that would confirm it and return the refusal as above, with the site's words and its offer, unless the caller's own task asks for whatever the site ends up with. - Report a confirm popup",
  );
  expect(text("writes")).not.toContain("naming the field the site refused");
  // The standalone rule completes no refusal returned after a mark outside write.settings.
  expect(text("writes")).toContain(
    "A refusal returned in a shape the schema does not declare, or returned or thrown after a mark outside `write.settings`, reports a possible change.",
  );
  expect(text("caller-input")).toContain(
    "- A write whose total is over the caller's price limit, such as `max_total`, before its first commit mark, or after only setting steps (`write.settings`): return the refusal its output schema declares, `status` `\"refused\"` and `reason` `\"over_price_limit\"` beside the total the page shows and the limit (writes skill), never throw it.",
  );
  expect(text("caller-input")).toContain(
    "- A write that declines the task because the caller's own value otherwise rules it out, such as a product number whose page names another item than the caller's: `InvalidInput`, thrown before the mark of the commit it guards (writes skill). Pass `field`, the input the caller would change, `kind`, the reason as a stable lowercase token such as `item_mismatch`, and `available` where the page lists choices,",
  );
  expect(text("caller-input")).toContain(
    "A write returns a refusal as its output only when its output schema declares that refusal, and only where the writes skill says one completes the run, such as before its first mark: any other output a write returns without `verified()` reports a possible change.",
  );
  expect(text("caller-input")).toContain(
    "- When the site itself says no to a valid request, such as an item out of stock, return the writes skill's refusal quoting the site. - A write whose steps",
  );
  expect(text("caller-input")).toContain(
    "(writes skill). - A read whose site says no to the whole request, such as a product it no longer sells, prefers returning that no as a declared refusal with `site_message` over throwing (writes skill). - A write whose total is over",
  );
  expect(text("caller-input")).toContain(
    "The cases above that return results with what applied, and a declared refusal, are the only exceptions.",
  );
  expect(text("caller-input")).not.toContain("`out_of_stock`");
  expect(text("core")).not.toContain("`out_of_stock`");
  expect(text("core")).toContain(
    "A write throws `InputNotApplied` (above) before its first commit step instead; for a location the site says it does not serve, it prefers the writes skill's refusal quoting the site.",
  );
});

// An access code is asked privately, as the site-field question's secret classification treats it.
it("asks for an access code with a private secret question", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("caller-input")).toContain(
    "Prefer a `secret` question of kind `private_text` for an access code, such as a gate, door, alarm or lockbox code.",
  );
});

// A file collected during a build has no download link, which only a published tool's runs add.
it("tells the minter a collected file's download link appears only when the published tool runs", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const forms = (texts.get("forms") ?? "").replace(/\s+/g, " ");
  expect(forms).toContain(
    "see only its name, type, size and sha256. While the tool is being built, the file has no download_url or expires_at; the published tool's runs add them. Prefer returning the file as collected, and never require those fields in code.",
  );
  expect(await readFile("typescript/authoring/examples/dates-and-files.ts", "utf8")).toContain(
    "// download_url and expires_at appear only when the published tool runs; return the file as collected and never require them.\n    return { statement };",
  );
});

// A 429 without the site's cross-origin header reaches the page only as a failed fetch, which
// batchFetch backs off on, so the minter adds no pacing of its own around it.
it("tells the minter batchFetch backs off on a failed fetch, so it adds no pacing of its own", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect((texts.get("core") ?? "").replace(/\s+/g, " ")).toContain(
    "Add no sleep, interval or fixed delay between independent requests or batches sent through them. A site's backend may rate-limit a burst: they halve on a 429 or a 5xx, and `batchFetch` on a failed fetch too, and wait as long as the site's `Retry-After` asks, so add no retry loop, throttle or pacing of your own to requests sent through them.",
  );
});

// A tool that waited for a filter option named after the caller's value timed out when the site
// offered other options, so its run went to a repair instead of refusing with those options.
it("has a tool read a filter's options before acting on one named after the caller's value", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect((texts.get("caller-input") ?? "").replace(/\s+/g, " ")).toContain(
    "For a filter or checkbox list, prefer reading the options the control offers before acting on one named after the caller's value, and refuse with those options when the value isn't there.",
  );
});

// A tool read a directory's categories only to its first page, A to C, and refused a valid one
// from later in the list. Another refused a filter value its site listed only past the first
// entries the filter showed. A third said a site didn't offer a value its filter left out, though
// the filter listed only the site's top choices.
it("has a tool read a site's whole list of choices before refusing a value", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect((texts.get("caller-input") ?? "").replace(/\s+/g, " ")).toContain(
    'Read the whole list, or search within it where the site lets you, before matching the value or refusing it: every page, letter or section the site splits it into and whatever a "show more" hides, never only its first page or first 50 or 100 options. Pass `field`, and `available`, every option the page offers as selectable, or the entries a search within the list showed,',
  );
  expect((texts.get("caller-input") ?? "").replace(/\s+/g, " ")).toContain(
    "When the list shows only the site's top choices and nothing opens the rest, the message says the value isn't among the choices shown, never that the site doesn't offer it.",
  );
  expect((texts.get("search") ?? "").replace(/\s+/g, " ")).toContain(
    "take a string and match it against the choices this search's page offers.",
  );
});

// A tool that read a list of records failed the whole call when one record could not be read, so
// the caller got none of the records it did read.
it("has a read return what it could read over failing for one record or part", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect((texts.get("core") ?? "").replace(/\s+/g, " ")).toContain(
    "When a read cannot return everything the call asked for, prefer returning what it could read and listing each record or part it could not, over failing the whole call, and never answer from part of the data as if it were all. Fail the call only when it has nothing usable to return. Catch only that record's or part's own read failure: a block, a challenge, the site's rate limit and a caller's value the site refused or did not apply still end the call, as the rules above say, so tell a block from the record's own failure before listing it,",
  );
});

// A page that showed the same control twice, once per offer, matched both copies, and repairs kept
// failing on the second match instead of scoping to the requested offer's container. A checkout
// that also kept a hidden or disabled copy of its submit made tools refuse or act on that copy, and
// a tool threw when a search box and its copy pinned in a sticky header both showed.
it("has a tool scope a control the page repeats to the requested item's container", async () => {
  const texts = await renderedTexts("typescript/authoring");
  expect((texts.get("core") ?? "").replace(/\s+/g, " ")).toContain(
    "When the page shows a control or item more than once, prefer scoping the read and the click to the container of the requested item or offer, else the first visible, enabled copy when every such copy reads the same and belongs to that item or offer, over failing because more than one matched. A site can show the same control twice, such as a search box and its copy pinned in a sticky header: act on the copy in view, and don't require exactly one there.",
  );
});

// A tool read a group's required number of picks as one where the page asked for more, so its add
// came up short; it also missed the page's own reason an item could not be had now, and handled a
// lookup that matched nothing but not one that matched more than one.
it("has a tool read each group's required picks, refuse with the page's reason and handle several matches", async () => {
  const core = ((await renderedTexts("typescript/authoring")).get("core") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(core).toContain(
    "even when the page shows it first. Read each group's required number of picks as the page states it, and confirm the page shows every required group complete before adding; when one isn't, ask for the missing picks as a declared question with the group's live options, naming each short group with the picks it has and the picks it needs. Match the value against every option the group lists, including ones shown as unavailable, with `matchOption` from `pomerado/runtime` when the tool reads them itself, not through a picker, never with matching of your own; several matches are the caller's choice, asked or refused with them as `available`, but the same option listed more than once is one match (input schema above). A value made of several of the options is covered as \"Choices the site offers\" in the caller-input skill says.",
  );
  expect(core).toContain(
    "- When the page shows why an item isn't available now, refuse with that reason as the page states it.",
  );
  expect(core).toContain(
    "Make sure the tool handles a lookup or filter that matches nothing or more than one.",
  );
});

// A write's lookup that matched more than one copy of one product, as a search can show it twice,
// threw `OperationFailure` without them, which read as a broken tool and started a repair. Copies of
// one item are one match by the site's own item id. Equal matches are the caller's to settle: a write asks
// the caller to choose among them or refuses with them, and only a read may take the first.
it("has a write ask or refuse with equal matches, never take the first or throw OperationFailure", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("core")).toContain(
    "Make sure the tool handles a lookup or filter that matches nothing or more than one. Count matches by the site's own item ID where the page shows one: one item shown more than once, such as a sponsored copy beside the regular result, is one match. When the site's own results leave the tool unable to go on, that is the caller's to settle: ask the caller or refuse with `InvalidInput` (the input schema, below), not `OperationFailure`, which reads as a broken tool and starts a repair (a control or element the site has but the tool could not find, open or read stays `OperationFailure`, caller-input skill).",
  );
  expect(text("writes")).toContain(
    "When no entry matches, throw `InvalidInput` with `field` and `available`; when several match equally, ask the caller to choose one of them with a declared choice question, or refuse the same way, listing each match in `available` (core skill, the input schema).",
  );
  expect(text("caller-input")).toContain(
    "except a value that matches several site entries equally, where a read may take the first and return the one it used,",
  );
  expect(text("publication")).toContain(
    "that matches several of the site's options equally lists them for the caller to choose one, or, in a read, takes the first in the site's order and returns the one it used, as the site labels it (core skill, the input schema); - a lookup counts matches by the site's own item ID where the page shows one, so one item shown more than once is one match, not a failure or a refusal (core skill);",
  );
  expect(text("cart")).toContain(
    "and ask the caller or refuse when more than one entry still matches (a checkout asks, below), never take the first.",
  );
  expect(text("forms")).toContain(
    "`references/picker-first.ts`, a read, takes the first of several equal matches and returns it,",
  );
});

// Checkouts refused a buy control the page had replaced with an add to an open order, counted an
// offered upgrade as a fee, filed a site label they did not know under a catch-all value, read a
// starting price as zero, checked a limit against the total before credits, went on with a limit
// and no price at all, and left out the credits they applied.
it("has a cart or checkout buy into an open order, count only charged fees and check limits after credits", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("cart")).toContain(
    "Read that state before the commit mark. A buy control the page replaces with one that adds the item to an open order is still the purchase: take it under the buy's commit mark, and name in the confirm the order the item joins as that page shows it. When the tool's",
  );
  expect(text("cart")).toContain(
    "tax isn't included, never calling it the order total. When the caller set a limit and the page shows no final total and not every item's price, refuse with `InvalidInput`, `field` the limit, before the purchase click.",
  );
  expect(text("writes")).toContain(
    "`total` is what the commit will charge the caller or, with no final total shown before the buying click or, on a checkout that asks for the card first, before the card fill, the goods price plus the charges the page shows, with no tax, and `noFinalTotal: true`, so the caller reads that it is not the final total. The lines add up to it. A fee is only what the chosen options charge, not the price of an upgrade the page offers.",
  );
  expect(text("core")).toContain(
    "(`case_variant`). Return a site label the tool doesn't recognise as the site shows it, not under a catch-all value.",
  );
  expect(text("core")).toContain(
    '- A price the page shows as a starting amount, "from $X" or "$X+", is that minimum, not zero: prefer returning it marked as a minimum.',
  );
});

// A checkout offered no way to pay with another card, and a card the host fills was tried on a
// site that takes only the cards saved on its account. The cart skill has a checkout choose among
// the saved cards and the host's card, refuse the host's card where the site takes only saved
// ones, and never add or save a card, unticking a box the page pre-ticks to save one unasked.
it("has a checkout choose among saved cards and the host's card and never save a card", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "The cards to choose from are the account's saved cards and, where the host fills a card and the site takes a typed one, the host's card; on a site that takes only its saved cards, refuse the host's card with that reason before the commit mark. Untick a box the page pre-ticks to save a card and read it back unticked, never asking about it.",
  );
  expect(cart).toContain(
    "A save option the page pre-selects, other than one that saves a card, is a question,",
  );
  expect(cart).toContain("Choose it for this order only, never adding or saving a card,");
});

// A checkout used or dropped the account's credits with no way for the caller to choose. The cart
// skill has a checkout take whether to use them as an optional input, and ask before the commit
// mark when the caller leaves it unset, as for the payment method.
it("has a checkout take whether to use credits as an optional input and ask when it is unset", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "report it in its own output field (writes skill). A checkout tool takes an optional input for whether to use the credits, gift card balances and promotions the checkout applies or offers (the writes skill). When the caller leaves it unset, ask before the commit mark, as for the payment method. A paid add-on within the tool's purpose,",
  );
});

// A read left out which options a group preselects, and a read of an item's choice groups spent a
// request on every choice's nested options.
it("has a read return a group's preselected default and read nested options only where named", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("core")).toContain(
    "exactly as shown, including which are unavailable and which the page preselects, which a read returns as that group's default, opening collapsed groups and menus as above, and any link or other view where the page lists more options.",
  );
  expect(text("core")).toContain(
    "In a read that lists an item's choice groups, when each choice's nested options cost their own request, return the groups and their choices, and read a choice's nested options only for the choices an input names.",
  );
});

// A cart tool looked for an item that the store lists only on a menu it serves at other hours and
// failed without saying why. The cart skill returns that as the item's refusal, naming the menu
// and its hours.
it("has a cart tool refuse an item listed only on a menu served at other hours", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "Never wait out a timeout for a control the page replaced. A prompt to check availability shown in place of an answer is no answer: press it and read what the site then shows. An item the store lists only on a menu it serves at other hours can't be ordered now: return that as the writes skill's no for now, naming that menu and its hours.",
  );
});

// An add pressed the add control with the purchase type the page preselected, so a plain request
// went into the cart as a recurring delivery, and its checkout then needed a saved card. The cart
// skill has an add choose the one-time purchase over an unasked recurring one, a cart read
// report each line's purchase type, and a checkout refuse an unasked recurring line.
it("has an add choose the one-time purchase and a checkout refuse an unasked recurring line", async () => {
  const cart = ((await renderedTexts("typescript/authoring")).get("cart") ?? "").replace(
    /\s+/g,
    " ",
  );
  expect(cart).toContain(
    "and each group's value, and return them. When the page offers a subscription or recurring delivery the caller didn't ask for, choose the one-time purchase, whatever the page preselects, and read back that it took, or refuse before the add's commit mark when it offers no one-time purchase.",
  );
  expect(cart).toContain(
    "in the site's own words. Return whether each line is one-time or recurring where the page shows it.",
  );
  expect(cart).toContain(
    "A checkout settles the cart once, and reuses that read for the cart's line checks, the plan and the before read. It reads the lines it is about to buy before its commit, and refuses for a subscription or recurring line the caller didn't ask for, naming it, rather than working around it to pay.",
  );
});

// A read of an item's options left out the choices the page preselects, reported a required
// group with no minimum and no default, counted a group's controls for its picks, passed on a
// site's generic refusal for missing choices, and listed a refusal's choices as bare ids. A tool
// also missed choices picked through their own quantity controls and groups a pick opened, and
// read a cart line's nested options as not applied. The cart skill reads each group's preselected
// choices as its default and its picks from what the page states, sets such picks through their
// controls, reads the dialog again after a pick that redraws it, compares a line's nested options too, and
// names each short group in a refusal; the caller-input skill names a refusal's ids in its message
// and pairs each choice's name with its id in a result.
it("has a cart tool read preselected choices as defaults and a listed choice pair its name with its id", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("cart")).toContain(
    "Prefer reading as an option group's default the choices the site's item data marks as default, or the page preselects when the item's options open, not ones it shows selected in a group a pick opens. A caller then sends only the options it changes; the writes skill says when an option the input leaves out keeps them. A read of the item's options prefers reporting a required group with a minimum of at least one, or with the preselected choices that meet it.",
  );
  expect(text("cart")).toContain(
    'never by its label across the whole item dialog. Before the first pick, on every run, read every group the dialog shows, not only those the inputs use, and check every requested option and every required group against that read, so a refusal leaves the item as it was. Check a group a pick opens or changes once that pick is set, and never refuse an option in it before then (the core skill, "Configure, then read", step 2). Prefer reading each group\'s minimum and maximum picks from what the page states for the group, not by counting its controls. They are the store\'s limits on the group\'s total picks, counting each choice\'s quantity, never the number of choices the group offers; check a limit on one choice apart from them.',
  );
  expect(text("cart")).toContain(
    'When the read before the first pick finds problems with the caller\'s choices, such as an option its group does not list, more picks than a group takes, or a short required group the tool does not ask about, refuse once with `InvalidInput` for all of them, naming each group in the message with its reason, such as a short group with the picks it has and the picks it needs, over passing on the site\'s generic words. When one input holds the item\'s options, make it `field`, with each problem group\'s choices in `available` as that input takes them, each starting with its group\'s name. A tool that asks for missing picks instead (the core skill, "Configure, then read") asks for every short group in one question, and for each short group a pick opens, in that question or right after the pick. A tool or its repair never chooses or keeps an option the caller didn\'t give in an item\'s required group, other than the group\'s default.',
  );
  expect(text("cart")).toContain(
    'check a limit on one choice apart from them. Prefer reading choices that each carry a quantity control as their group\'s options, and setting each pick through that control. Scroll each choice into view, opening its group when collapsed, before picking it. A pick can open groups nested under it, so read the dialog again after a pick that redraws it. After a group\'s picks, read what the page shows selected in it; when that differs from the request, throw `InputNotApplied` as the core skill\'s "Configure, then read" step 3 says, naming the group and what the page shows, before the add\'s commit mark.',
  );
  expect(text("cart")).toContain(
    'can\'t fail the read before `verified()` (writes skill, "Check the read-back"). Report other lines as the page shows them, a line with no quantity control or price included, rather than as an error. Prefer comparing each requested option with the line\'s options and the options nested under them.',
  );
  expect(text("caller-input")).toContain(
    "When those choices are ids, give each one's name beside it in the message, never a bare id alone, plus whatever tells near-duplicates apart, so the caller can pick. In any list of choices a result returns, prefer pairing each choice's name with its id, plus whatever tells near-duplicates apart.",
  );
});

// A tool refused a store link in another path form that the same site's own pages return for
// that kind of page, and a tool that found an order by its store's name and day could not tell
// two such orders apart. The caller-input skill has a URL input accept every link form the site
// uses for that kind of page, and the core skill has a tool that finds a record by name also take
// its time when look-alike records can share a name.
it("has a URL input accept the site's link forms and a record found by name take its time", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("caller-input")).toContain(
    "and which fields are required. A URL input accepts every link form the site itself uses for the same kind of page. 2. Check every rule",
  );
  expect(text("core")).toContain(
    "and finds the record another way, such as by name, only when the caller gives none. When look-alike records can share a name, the tool also takes the record's time as an input. A closed list of options",
  );
});

// A checkout labeled each saved address with only part of what the page showed for it, so two of
// a caller's entries read alike and a host refused to ask. The caller-input skill has each option's
// label hold everything the page shows for its entry, and the first detail that differs when two
// still read alike, and the cart skill says so for a saved address or payment method.
it("has a choice's labels hold everything the page shows for each entry, so none read alike", async () => {
  const texts = await renderedTexts("typescript/authoring");
  const text = (name: string) => (texts.get(name) ?? "").replace(/\s+/g, " ");
  expect(text("caller-input")).toContain(
    "Each option has a `value` the script acts on and a `label` the caller reads, with everything the page shows for its entry;",
  );
  expect(text("caller-input")).toContain(
    "when two still do, add to each label the first detail the page shows that differs between them, such as a phone number, recipient, card expiry or bed type, never its place in the page's list, and leave alike the options the page shows nothing different for.",
  );
  expect(text("cart")).toContain(
    "asking rather than refusing when it matches none or several, each option labeled with everything the page shows for its entry so no two read alike.",
  );
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const pinsMessage =
  "A pinned digest changed: after reading the rendered text, run corepack pnpm pins:update";

/*
 * Pins everything the package gives a standalone minting model: each skill's name, description,
 * text and references in catalog order, the instructions and the workspace README. The digests here
 * and below are in __snapshots__/. Change one only for an intended authoring change, after reading
 * the rendered text, with `corepack pnpm pins:update`, which also clears a merge conflict there.
 * Each digest comes before its name so a secret scanner does not read a name such as `auth` as a
 * key for it.
 */
it("renders the pinned standalone authoring", async () => {
  const skills = await Effect.runPromise(loadAuthoringSkills("typescript/authoring"));
  const guide = await Effect.runPromise(loadWorkspaceGuide("typescript/authoring"));
  expect(guide.instructions).toBe(guide.files.get("AGENTS.md"));
  expect(
    [
      ...skills.map((skill) => [sha256(JSON.stringify(skill)), skill.name]),
      // The publication review's rules are Guardian's policy text, held equal to it above, so a
      // policy change moves no digest here.
      ...[...guide.files]
        .filter(([path]) => path !== "reference/publication-review.md")
        .map(([path, text]) => [sha256(text), `workspace/${path}`]),
    ],
    pinsMessage,
  ).toMatchSnapshot();
});

/*
 * The search URL fast path's passages, off and on. Off is the URL guidance as it stood before the
 * fast path, with the search skill's page-data paragraph kept without its URL clauses. On is the
 * fast path's text.
 */
const urlFastPathPassages = {
  agents: {
    off: `When the controls flow lands on a URL the site produced, and two runs with different inputs show
which parts of it carry which input, such as the query, dates, guests or party size, sort or a
record's own identifier route, the tool may open that URL with the caller's values in those
parts, built with \`URLSearchParams\` for a query part or \`encodeURIComponent\` for a path part and
every other part copied as the site wrote it, once the build checked that it gives the same answer as the controls. At run time it reads every input
`,
    on: `When the controls flow lands on a URL the site produced, and two runs with different inputs show
which parts of it carry which input, such as the query, dates, guests or party size, sort,
filters, a location the URL itself carries or a record's own identifier route, the tool enters
at that URL with the caller's values in those parts when the mapping is reliable and clear: each
part's valid values are known and readable in the URL, such as a sort or filter whose values
become the input's enum, or a query the site encodes as typed. An opaque filter code still comes
only from a link the page produced in this run (below). Otherwise it uses the page's controls.
It builds that URL with \`URLSearchParams\` for a query part or \`encodeURIComponent\` for a path
part and every other part copied as the site wrote it, once the build checked that it gives the same answer as the controls. At run time it reads every input
`,
  },
  apply: {
    off: `## Apply and read back

On every run, set each input the site has a control for through that control, or through the URL
or data request the site itself uses for it when the control is unreliable (testing skill), never
by filtering the returned rows except for a number range, as "Find the filters" says, then read it back from the site's committed state: the
`,
    on: `## Apply and read back

On every run, set each input the site has a control for through that control, through the
results URL when the site's URL reliably carries it (\`AGENTS.md\`, "Work through the page's own
controls"), or through the data request the site itself uses for it when the control is
unreliable (testing skill), never by filtering the returned rows except for a number range, as "Find the filters" says, then read it back from the site's committed state: the
`,
  },
  data: {
    off: `what its inputs need.

Try the fast path first. While exploring, check whether the page's own data request or embedded
data carries the result fields. When the page's data request does, the default design is: open the
site's page once, then send that request from the page (\`page.evaluate(() => fetch(...))\`) with
the caller's values, built the way the page builds it, and read the results and each input's
applied value back from its answer. A request sent from a page that has already loaded often
answers in well under a second, where filling the form and waiting for the results takes many
seconds. Use the page's controls only for an input the request can't carry, such as a value the
site resolves only through a control on the page, and then catch the page's own answer in the same
call as the step that sends it (\`Promise.all([page.waitForResponse(...), button.click()])\`, core
skill). Take a value the page makes itself, such as a CSRF token, a session or nonce value, a
challenge result or a signed parameter, only from the page's own state or its own earlier requests
in this call; never invent, replay or synthesize one. When the request can't be built from what the
page produced for this call, or the site answers with a challenge, a block or a refusal, fall back
to the page's controls for that call. Prefer the data request over a results URL that encodes the
caller's values: such a URL breaks whenever the site changes its encoding, while the request names
or places each value the way the build saw the page send it. Read rendered rows only when neither a
data request nor embedded data carries the result fields. Send the data request once per call, never
several at once to the same endpoint: a site may throttle a browser that sends a burst.

- The main path`,
    on: `what its inputs need.

Try the fast path first. While exploring, check whether the page's own data request or embedded
data carries the result fields, and whether the results page loads directly by URL with the
inputs encoded (\`AGENTS.md\`, "Work through the page's own controls"). When the page's data
request does, the default design is: open the site's page once, then send that request from the
page (\`page.evaluate(() => fetch(...))\`) with the caller's values, built the way the page builds
it, and read the results and each input's applied value back from its answer. A request sent
from a page that has already loaded often answers in well under a second, where filling the form
and waiting for the results takes many seconds. Use the page's controls only for an input the
request can't carry, such as a value the site resolves only through a control on the page, and
then catch the page's own answer in the same call as the step that sends it
(\`Promise.all([page.waitForResponse(...), button.click()])\`, core skill). Take a value the page
makes itself, such as a CSRF token, a session or nonce value, a challenge result or a signed
parameter, only from the page's own state or its own earlier requests in this call; never invent,
replay or synthesize one. When the request can't be built from what the page produced for this call,
or the site answers with a challenge, a block or a refusal, fall back to the page's controls for
that call. Prefer the data request over a results URL that encodes the caller's values: such a URL
breaks whenever the site changes its encoding, while the request names or places each value the way
the build saw the page send it. When no data request carries the result fields but the results page
loads by URL, set a location or store through the page's controls first if the URL cannot carry it,
load the results URL, then read the page's data in the same session. Drive the search form and read
rendered rows only when neither holds. Send the data request once per call, never several at once to
the same endpoint: a site may throttle a browser that sends a burst.

- The main path`,
  },
} as const;

const loadAuthoring = async (
  directory: string,
  render?: (text: string, sectionKey: string) => string,
  options?: AuthoringOptions,
) => {
  const skills = await Effect.runPromise(loadAuthoringSkills(directory, render, options));
  const guide = await Effect.runPromise(loadWorkspaceGuide(directory, render, options));
  const search = contents(skills)[skills.findIndex((skill) => skill.name === "search")] ?? "";
  // Each skill's digest, as the pinned test takes it: comparing the bytes themselves is slow.
  const digests = skills.map((skill) => [sha256(JSON.stringify(skill)), skill.name] as const);
  return { digests, guide, search, agents: guide.instructions };
};

/*
 * A host turns the search URL fast path on with `searchUrlFastPath`. Off, which is also what
 * omitting it gives, renders the URL guidance as it stood before; on renders the fast path's
 * text. Either way the search
 * skill's page-data paragraph ends with the same data-request sentence, once. Every other file
 * renders the same either way.
 */
const dataRequestSentence =
  "Send the data request once per call, never several at once to the same endpoint: a site may throttle a browser that sends a burst.";

it("renders the search URL fast path only when a host turns it on", async () => {
  const omitted = await loadAuthoring("typescript/authoring");
  const off = await loadAuthoring("typescript/authoring", undefined, { searchUrlFastPath: false });
  const on = await loadAuthoring("typescript/authoring", undefined, { searchUrlFastPath: true });
  expect(off.digests).toStrictEqual(omitted.digests);
  expect(off.guide).toStrictEqual(omitted.guide);
  for (const [mode, shown, hidden] of [
    [off, "off", "on"],
    [on, "on", "off"],
  ] as const) {
    expect(mode.agents).toContain(urlFastPathPassages.agents[shown]);
    expect(mode.agents).not.toContain(urlFastPathPassages.agents[hidden]);
    for (const passage of [urlFastPathPassages.apply, urlFastPathPassages.data]) {
      expect(mode.search).toContain(passage[shown]);
      expect(mode.search).not.toContain(passage[hidden]);
    }
    expect(mode.search.replace(/\s+/g, " ").split(dataRequestSentence)).toHaveLength(2);
  }
  expect(on.guide.files.get("AGENTS.md")).toBe(on.guide.instructions);
  expect(
    [
      ...on.digests.filter(([, name]) => name === "search"),
      [sha256(on.agents), "workspace/AGENTS.md"],
    ],
    pinsMessage,
  ).toMatchSnapshot();
  expect(on.digests.filter(([, name]) => name !== "search")).toStrictEqual(
    off.digests.filter(([, name]) => name !== "search"),
  );
  expect([...on.guide.files].filter(([path]) => path !== "AGENTS.md")).toStrictEqual(
    [...off.guide.files].filter(([path]) => path !== "AGENTS.md"),
  );
}, 30_000);

it("renders the search URL fast path in a host's composed text", async () => {
  const root = await authoringCopy((_path, text) => composeHostText(text));
  try {
    const off = await loadAuthoring(root, (text) => text);
    const on = await loadAuthoring(root, (text) => text, { searchUrlFastPath: true });
    expect(on.agents).toContain("host text for agents.role");
    expect(off.agents).toContain(urlFastPathPassages.agents.off);
    expect(on.agents).toContain(urlFastPathPassages.agents.on);
    expect(off.search).toContain(urlFastPathPassages.data.off);
    expect(on.search).toContain(urlFastPathPassages.data.on);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses the search URL fast path when a file lacks one of its passages", async () => {
  const root = await authoringCopy((path, text) =>
    path.endsWith(join("search", "SKILL.md"))
      ? text.replace("Try the fast path first. ", "")
      : text,
  );
  try {
    expect((await loadAuthoring(root)).search).not.toContain("Try the fast path first.");
    expect(
      await Effect.runPromise(
        Effect.either(loadAuthoringSkills(root, undefined, { searchUrlFastPath: true })),
      ),
    ).toMatchObject({ _tag: "Left", left: { code: "Unavailable" } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses the search URL fast path when the workspace guide lacks its passage", async () => {
  const root = await authoringCopy((path, text) =>
    path.endsWith(join("workspace", "AGENTS.md"))
      ? text.replace("the tool may open that URL", "the tool may load that URL")
      : text,
  );
  try {
    expect((await loadAuthoring(root)).agents).toContain("the tool may load that URL");
    expect(
      await Effect.runPromise(
        Effect.either(loadWorkspaceGuide(root, undefined, { searchUrlFastPath: true })),
      ),
    ).toMatchObject({ _tag: "Left", left: { code: "Unavailable" } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/*
 * Pins the input-feedback instruction a standalone build's minter reads after a publication
 * review, for a read and a write, with one round left and with none. A standalone build has no
 * fallback, so each ends with the build ending unpublished.
 */
it("renders the pinned standalone input-feedback instructions", () => {
  expect(
    [false, true].flatMap((write) =>
      [1, 0].map((rounds) => [
        sha256(inputFeedbackInstruction(rounds, { write })),
        `${write ? "write" : "read"}, ${rounds} left`,
      ]),
    ),
    pinsMessage,
  ).toMatchSnapshot();
});

it.each([
  ["an unterminated section", "<!-- pomerado:section core.left-open:start\nleft open\n"],
  ["a stray end marker", "pomerado:section core.stray:end -->\n"],
  ["a marker without its space", "<!--pomerado:section core.unspaced -->\n"],
  ["a section named for another file", "<!-- pomerado:section auth.elsewhere -->\n"],
  [
    "a duplicated section",
    "<!-- pomerado:section core.twice -->\n<!-- pomerado:section core.twice -->\n",
  ],
  [
    "a section inside a code fence",
    "```md\n<!-- pomerado:section core.fenced:start\nshown\npomerado:section core.fenced:end -->\n```\n",
  ],
  ["a 0.1.1 end marker", "pomerado:hosted:end -->\n"],
  ["an uppercase marker", "<!-- Pomerado:section core.upper -->\n"],
  ["an uppercase end marker", "POMERADO:SECTION core.upper:end -->\n"],
])("refuses %s", async (_case, appended) => {
  const root = await authoringCopy((path, text) =>
    path.endsWith(join("core", "SKILL.md")) ? `${text}${appended}` : text,
  );
  try {
    expect(await Effect.runPromise(Effect.either(loadAuthoringSkills(root)))).toMatchObject({
      _tag: "Left",
      left: { code: "Unavailable" },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("validates dialog picker request fields before browser work", async () => {
  expect(
    await Effect.runPromise(Schema.decodeUnknown(dialogPicker.input)({ query: "item", key: "B" })),
  ).toEqual({ query: "item", key: "B" });
  for (const input of [
    { query: "", key: "B" },
    { query: "item", key: "" },
    { query: null, key: "B" },
  ])
    expect(
      await Effect.runPromise(Effect.either(Schema.decodeUnknown(dialogPicker.input)(input))),
    ).toMatchObject({ _tag: "Left" });
});

it("validates detail identifiers and rejects traversal before browser work", async () => {
  expect(
    await Effect.runPromise(
      Schema.decodeUnknown(detailNavigation.input)({ record_id: "record_42" }),
    ),
  ).toEqual({ record_id: "record_42" });
  expect(
    await Effect.runPromise(
      Effect.either(Schema.decodeUnknown(detailNavigation.input)({ record_id: "../other-record" })),
    ),
  ).toMatchObject({ _tag: "Left" });
});

it("accepts authoritative empty invoices and rejects absent/invalid bodies", async () => {
  const parse = async (body: string) => {
    const journal = await Effect.runPromise(makeEffectJournal);
    return Effect.runPromise(
      Effect.either(
        Effect.scoped(
          executeKernelOperation(
            parser,
            { body },
            { kernel: offlineKernel, sessionId: "offline" },
          ).pipe(
            Effect.provideService(ExecutionContext, {
              deadline: Deadline.after(5_000),
              journal,
              events: { emit: () => Effect.void },
              capture: { start: Effect.void, finish: Effect.void },
            }),
          ),
        ),
      ),
    );
  };
  expect(await parse(JSON.stringify({ invoices: [], complete: true }))).toEqual(
    Either.right({ invoices: [], complete: true }),
  );
  for (const body of ["", "{}", '{"invoices":[],"complete":"yes"}'])
    expect(await parse(body)).toMatchObject({ _tag: "Left" });
});

it("selects old/new structural variants deterministically and rejects ambiguous/loading/unknown", () => {
  expect(selectInvoiceLayout({ tables: 1, lists: 0, loading: false })).toBe("table");
  expect(selectInvoiceLayout({ tables: 0, lists: 1, loading: false })).toBe("cards");
  for (const [observation, reason] of [
    [{ tables: 1, lists: 1, loading: false }, "ambiguous"],
    [{ tables: 1, lists: 0, loading: true }, "loading"],
    [{ tables: 0, lists: 0, loading: false }, "unsupported"],
    [{ tables: 2, lists: 0, loading: false }, "identity_mismatch"],
  ] as const)
    expect(() => selectInvoiceLayout(observation)).toThrow(reason);
});

it("reacquires a destroyed observation context without replaying the auth-entry click", async () => {
  let clicks = 0;
  let reads = 0;
  let url = "https://members.example.test/";
  const controls = [{ tag: "input", type: "text" }];
  const entry = {
    filter: () => entry,
    count: async () => 1,
    getAttribute: async () => "/member/login",
    click: async () => {
      clicks++;
      url = "https://members.example.test/member/login";
    },
  };
  const form = {
    getByLabel: () => ({ waitFor: async () => undefined }),
    locator: () => ({
      evaluateAll: async () => {
        if (++reads === 1)
          throw new Error("Execution context was destroyed, most likely because of a navigation");
        return controls;
      },
    }),
  };
  const page = {
    url: () => url,
    getByRole: (role: string) => (role === "navigation" ? { getByRole: () => entry } : form),
    waitForURL: async () => undefined,
    waitForLoadState: async () => undefined,
  };
  const journal = await Effect.runPromise(makeEffectJournal);
  const result = await Effect.runPromise(
    Effect.scoped(
      executeKernelOperation(
        authEntry,
        {},
        {
          sessionId: "fixture",
          siteOrigin: "https://members.example.test",
          kernel: {
            browsers: {
              playwright: {
                execute: async (_session, body) => {
                  const pending: unknown = new Script(
                    `(async () => { ${body.code} })()`,
                  ).runInNewContext({ page, URL });
                  const result: unknown = await pending;
                  return { success: true, result, stdout: "", stderr: "" };
                },
              },
            },
          },
        },
      ).pipe(
        Effect.provideService(ExecutionContext, {
          deadline: Deadline.after(2000),
          journal,
          events: { emit: () => Effect.void },
          capture: { start: Effect.void, finish: Effect.void },
        }),
      ),
    ),
  );
  expect(result).toMatchObject({ controls, coverage: "observed_login_form" });
  expect(clicks).toBe(1);
  expect(reads).toBe(2);
});

const runPureFiles = (entrypoint: string, sources: readonly (readonly [string, string])[]) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const workspace = yield* createLocalWorkspace();
        return yield* runLocalOperation({
          workspace,
          entrypoint,
          sources,
          input: {},
          target: "pureFiles",
        });
      }),
    ),
  );

/*
 * Every skill reference, as the agent copies it into its workspace, and every import the workspace
 * guide or a skill shows, must load against the SDK the local executor stages beside authored
 * source. It fails when an example or the guidance names an import the executor cannot resolve.
 */
it("loads every reference and every documented import against the runtime the local executor ships", async () => {
  const authoring = "typescript/authoring";
  const skills = await Effect.runPromise(loadAuthoringSkills(authoring));
  const guide = await Effect.runPromise(loadWorkspaceGuide(authoring));
  const modules = new Map<string, string>();
  // A reference names the repository's SDK paths; the workspace README maps them to the
  // workspace's own, two levels above src/.
  for (const name of new Set(skills.flatMap((skill) => Object.keys(skill.references ?? {}))))
    modules.set(
      `src/${name.replace(/\.ts$/u, ".mjs")}`,
      stripTypeScriptTypes(await readFile(join(authoring, "examples", name), "utf8"), {
        mode: "transform",
      }).replaceAll('"../../src/', '"../../'),
    );
  const documents = [
    ...guide.files.values(),
    ...skills.map((skill) => {
      if (typeof skill.content === "string") return skill.content;
      if (skill.content instanceof Uint8Array) return new TextDecoder().decode(skill.content);
      throw new Error(`Expected rendered text for skill ${skill.name}`);
    }),
  ];
  for (const content of documents)
    for (const [index, [, block]] of [
      ...content.matchAll(/```(?:js|javascript|ts|typescript)?\n([\s\S]*?)```/gu),
    ].entries()) {
      // An import statement, over several lines when it lists its names that way.
      const imports = [...(block ?? "").matchAll(/^import\s[^;]*?["'][^"']+["'];?/gmu)].map(
        ([statement]) => statement,
      );
      if (imports.length > 0)
        modules.set(`src/documented-${modules.size}-${index}.mjs`, imports.join("\n"));
    }
  expect([...modules.keys()].filter((path) => path.includes("documented-")).length).toBeGreaterThan(
    0,
  );
  // The real local executor loads every module from one authored entrypoint, which finds the
  // SDK at whichever path this layout resolves, so only the modules under test can fail.
  const entrypoint = "src/load-every-import.mjs";
  const entry = `import { Schema } from "effect";
const sdk = await import("../../runtime/index.js").catch(() => import("../runtime/index.js"));
const paths = ${JSON.stringify([...modules.keys()].map((path) => `./${path.slice("src/".length)}`))};
export default sdk.defineOperation(
  { input: Schema.Struct({}), output: Schema.Struct({ failed: Schema.Array(Schema.String) }) },
  async () => {
    const failed = [];
    for (const path of paths) {
      try {
        await import(path);
      } catch (error) {
        failed.push(path + ": " + String(error?.message ?? error).split("\\n")[0]);
      }
    }
    return { failed };
  },
);
`;
  const result = await runPureFiles(entrypoint, [...modules, [entrypoint, entry]]);
  expect(result.output).toEqual({ failed: [] });
}, 30_000);

/*
 * Before the executor staged authored source a level below the SDK, source in src/ reached the SDK
 * and the dependency folder one level up, a nested module two levels up, and its working folder
 * held package.json. Integrations saved that way keep running, against the same modules as the
 * documented path, with relative file paths still read from the authored root.
 */
it("runs source that reaches the SDK one level up from src/, as saved integrations may", async () => {
  const result = await runPureFiles("src/tool.mjs", [
    [
      "src/tool.mjs",
      `import { Schema } from "effect";
import * as dependency from "../node_modules/effect/dist/esm/index.js";
import { readFileSync } from "node:fs";
import * as documented from "../../runtime/index.js";
import * as runtime from "../runtime/index.js";
import * as browser from "../browser/index.js";
import { nested } from "./lib/nested.mjs";
export default runtime.defineOperation(
  {
    input: Schema.Struct({}),
    output: Schema.Struct({ same: Schema.Boolean, note: Schema.String, type: Schema.String }),
  },
  async () => ({
    same:
      documented.defineOperation === runtime.defineOperation &&
      browser.OperationFailure === runtime.OperationFailure &&
      nested === runtime.defineOperation &&
      dependency.Schema === Schema,
    note: JSON.parse(readFileSync("src/note.json", "utf8")).note,
    type: JSON.parse(readFileSync("package.json", "utf8")).type,
  }),
);`,
    ],
    ["src/lib/nested.mjs", `export { defineOperation as nested } from "../../runtime/index.js";`],
    ["src/note.json", JSON.stringify({ note: "authored root" })],
  ]);
  expect(result.output).toEqual({ same: true, note: "authored root", type: "module" });
}, 30_000);

it("refuses authored files named like a folder the host stages beside them", async () => {
  const operation = `import { Schema } from "effect";
import { defineOperation } from "../../runtime/index.js";
export default defineOperation({ input: Schema.Struct({}), output: Schema.Struct({}) }, async () => ({}));`;
  for (const name of ["runtime", "browser", "privacy", "node_modules"]) {
    const result = await runPureFiles("src/tool.mjs", [
      ["src/tool.mjs", operation],
      [name, "export {};"],
    ]).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(result, name).toMatchObject({
      message: expect.stringContaining(`Reviewed source cannot replace trusted SDK: ${name}`),
    });
  }
}, 30_000);
