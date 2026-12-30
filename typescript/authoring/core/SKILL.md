---
name: core
description: Kernel script operation SDK, mint intake, execution targets and ownership.
---

# Start here

Identify the requested operation, website/login realm, required account, business
inputs, desired result and permitted effects. A read build explores, then iterates its
script from a reset start by running its example until it works (re-running a read's
example is normal); resolve its missing choices with reads when possible. A write build
does the caller's requested task once, live (in as many write steps as it takes), then
composes its script from what happened (the `writes` skill). A read tests what its example
did not exercise with combined live cases, a wide, varied batch when signed out (the `testing` skill). A write proves its tool
with its act session; it never reads
the `testing` skill or designs further tests<!-- pomerado:section core.write-http-check -->.
That forbids running the write again or testing it live, not writing checks: a write's script
checks its own result, and its read-back and comparison are checked offline over what the session
read (the `writes` skill). The scope follows what the tool is now, as the `testing` skill says. Credentials and
sign-in codes
belong to the host; never request a password, cookie or TOTP seed in model-visible text.

Asking the caller follows `AGENTS.md` ("Try hard, then ask"). When neither the request nor an
answer says whether the tool looks things up or changes something, prefer asking the
read-or-write choice before your first execution. When the request and its example disagree on
read or write, ask the caller which they mean before your first execution, and when the answer
changes the build's effect, apply it with `mint_update`.

Write ordinary TypeScript or JavaScript files. Export a default Kernel script, as
described below. Import the actual canonical SDK entrypoint given in the workspace
README; do not assume an unconfigured package alias. Repository examples compile
against `typescript/src/runtime/index.ts` and show the real method signatures.

## Secret answers

A `secret` answer comes back as a handle such as `{{secret.s1}}`, never the value,
which you never see. In explore, test or `act` source, write the handle exactly as given as
the whole string passed as the value to `fill`, `type` or `pressSequentially` on a `page`
chain, or as a field of a `fetch` call to a literal URL on this site, inside
the code of a `kernel.browsers.playwright.execute` call, such as
`await page.getByLabel("Code").fill("{{secret.s1}}")`. The host fills in the value when it runs
that source live and masks it in what comes back; offline targets get the handle unchanged.
A handle anywhere else is refused before anything runs, naming its file and line: in a
variable or a locator held in one, joined or transformed, returned, logged, in a URL or a JSON
file, or beside code that reads the field back (`inputValue`, `evaluate`), reads its own source,
or redefines JSON, a global, a prototype or a page or Kernel method; check the result in a later
execute call. So is a handle the attempt never issued. An example and published
source never hold a handle: a value the finished tool needs at run time is a declared
`secret` question it asks with `ask` (caller-input skill).

## Kernel scripts

An operation is `defineOperation({ name, input, output }, async ({ kernel, sessionId,
siteOrigin, siteDomain, input, decideDialog, ask, waitPastChallenge, verified, remainingMs, errors }) => ...)`. Its browser
work is its own `kernel.browsers.playwright.execute(sessionId, { code, timeout_sec })`
calls. <!-- pomerado:section core.operation-shape:start
The host runs
pomerado:section core.operation-shape:end --> each `code` string as plain Playwright code on its own `page` and
answers `{ success, result, error, stderr }`. Throw
`new errors.OperationFailure(String(answer.error), { stderr: answer.stderr })` when
`success` is false or the page is not what the operation needs.

- Make one execute call per operation. Add a call only at a `decideDialog` decision, an
  `ask` for the caller's choice, after `waitPastChallenge`, where the flow could run past
  300 s, or in a composed write, which keeps one call per `act` step.
  `timeout_sec` is at most 300.
- The code cannot see your variables. Write outside values into it with `JSON.stringify`,
  and return plain JSON, never a Locator or Response.
- Click with a plain `locator.click()`, with at most a `timeout`. A hosted browser may make
  it a real pointer click, after the same checks Playwright makes. `force`, `position`,
  `modifiers`, `button`, `clickCount` and `delay` keep a synthetic click, so pass them only
  when the step needs them.
- Prefer waiting for the page a click opens, which may be a new tab, over waiting on the old
  page's URL.
- Prefer clicking a control's visible label when its input is hidden.
- Prefer taking a role locator's name from an ARIA snapshot (the host's `*.aria.yml` capture or a
  scoped `ariaSnapshot()`) over `textContent` or `innerText`, which include hidden labels. When the
  snapshot shows a link with no name, prefer its `href`. On a sign-in screen, prefer reading each
  field's label, type, placeholder, id and name over an `ariaSnapshot()`, which can include typed
  values.
- Name a site's control by the steady words of its name, with `getByRole`'s default name match,
  which takes part of the name in any case, or a case-insensitive pattern, rather than
  `exact: true` or a `role=…[name="…"]` string, which need the whole name: a site may add words to
  it. Use the whole name only to tell two controls apart.
- After a step whose answer can vary or that redraws part of the page, such as a click that may
  navigate, a search, a filter, a pick from a list, a date pick, adding a table row or a submit,
  prefer `waitForOutcome`, the step passed as its `action`, naming every result it can lead to: the
  next page's own control, a dialog on the same URL, an empty or sold-out message, a greyed-out
  choice (`getByRole(role, { name, disabled: true })` or the site's own disabled marker), the site's
  error or validation message, a pick-one list, or the element the next step uses. Prefer it over
  `waitForURL` or `waitForLoadState`: a dialog keeps the URL, and a page that changes route without
  loading a document passes `waitForLoadState` at once. A list of the account's own records can be
  empty for another caller: name the site's empty message as an answer even when the list had rows
  while you built the tool. Opening a record by its identifier or URL
  can also answer with a removed or not-found page, or an exact lookup of its key with an empty
  result: name it, and return it as the caller-input skill says, not a readiness timeout. The
  waits paragraph below shows how to paste `waitCode` and call it.
- For a search step, wait for either the site's results or its own no-match state, and return the
  site's no-match answer with its message rather than waiting on results that may never appear.
  When the search looks up something in the signed-in account, check the account's own list before
  returning a no-match.
  Prefer refusing a typed value on that no-match state, quoting it, over an empty suggestion list
  read before the site answered, which is still loading. Prefer refusing a requested date only on
  what the site's own calendar shows for that day once its month has loaded, such as a greyed-out,
  disabled or missing day, quoting it, over a calendar read before it filled.
- Wait for a change (`waitForChange`, or a settle of your own) only after a step that changed the
  page or should have, such as a click, fill or navigation that loads new results. Skip it when no
  step changed the page since the last wait, such as after closing a panel without picking
  anything or skipping a control already in the requested state. The values you return still get
  their one `waitForRows` or `waitForValues` after the last change, which passes at once on a
  settled page.
- Skip a step whose result the page already shows. Click a control that only reveals more of the
  page only when what the next step needs isn't shown: wait for that or the control, whichever shows
  first.
- Don't re-wait for a state already proven, such as the answer `waitForOutcome` returned. Keep
  short caps on waits that may never fire.
- A step that changes the site's own setting, such as a store, location, currency or language,
  may reload the page some time after the site saves it, or redraw it without loading a new one,
  and the element the next step uses may already show before then, where `waitForOutcome` counts
  it once unchanged for 2 s. If the site may reload the page some time after saving a setting,
  name an outcome only the new page shows, such as a changed URL, and look the next element up
  again before typing. If it only redraws, name the new setting shown outside its dialog.
- Check the null case if possible. Make sure the tool handles a lookup or filter that matches
  nothing or more than one. Count matches by the site's own item ID where the page shows one:
  one item shown more than once, such as a sponsored copy beside the regular result, is one
  match. When the site's own results leave the tool unable to go on, that is the caller's to
  settle: ask the caller or refuse with `InvalidInput` (the input schema, below), not
  `OperationFailure`, which reads as a broken tool and starts a repair (a control or element the
  site has but the tool could not find, open or read stays `OperationFailure`, caller-input
  skill).
- Start a response wait in the same call as the click that causes it: name the response as a
  `{ response }` answer of `waitForOutcomeResult`, beside the page's other answers, with the click
  as its `action`. Listeners do not outlive a call.
- Do site HTTP inside the page with `page.evaluate(() => fetch(...))`. Never use
  `page.request` or a Node-side fetch<!-- pomerado:section core.execute-calls:start
.
pomerado:section core.execute-calls:end -->
- Console logs do not work. Return what you need to see.
- When a challenge appears, call `await waitPastChallenge({ ready })`. `ready` is code that
  returns true once the page is usable. It throws `ChallengeFailure` if the page stays blocked.
  Naming a challenge the build saw as one answer of the same `waitForOutcome` that waits for the
  expected content, as `references/navigation.ts` does, is right and costs nothing extra. Avoid a
  separate challenge probe or call on every pass of a polling loop of your own, and never wait out
  a timeout and swallow it to probe for a challenge.
- When the site answers a 429 or another block of that kind partway through a read-only tool's
  read, such as its bot protection answering 403 with an access-denied page rather than a
  challenge, or `waitPastChallenge` throws there, prefer letting the call fail over retrying or
  looping inside the tool, or over returning the rows read so far: a host may give a blocked
  read another browser or one rerun, and only a failed call reaches it.
- When the site's own answer says it is limiting requests or is too busy to serve the visit,
  prefer throwing `errors.SiteRateLimited` with the site's wording over a plain failure. The host
  then ends the run as the site's limit, with no repair.
- An answer that lacks the data you read is not always a changed page. A bot check often answers
  with its own page in place of the site's, sometimes with status 200: a few KB where the site's
  page is far larger, answered faster, with little visible text and none of the site's layout.
  Before you treat the data as missing, compare the answer's status, size and title with the
  example's, and tell which kind of check it is by what the page holds, not by its title, since
  sites give both kinds the same titles, such as "Security Check":
  - A check that clears by itself, one that holds a captcha frame or a script that reloads into
    the site, such as an interstitial titled "Just a moment": on a page, name it as one answer of
    the same wait and call `waitPastChallenge`.
  - A refusal, a page with only static text that says the visitor was refused, such as "Access
    Denied", or a short 403 or 200 that only refuses: it never clears, so never wait on it. Fail
    the call at once as the block above, with `new errors.OperationFailure(message)` whose
    message names the answer's status, size and title.
  For a request the tool sent, both kinds fail the call that way, never as missing data. A site
  that changed lacks the data on a new browser too; test that before you change a parser.
- Never repeat a call that may have run.
- When the site itself refuses a caller's value, such as a past date, an unknown airport code
  or a party size over its limit, throw `new errors.InvalidInput(message, { field })` saying why,
  with `field` the input's name, starting the message "Caller input error:" only when the
  refusal is obvious (caller-input skill). When the value is not among choices the page lists, throw
  `new errors.InvalidInput(message, { field, available })` instead, as "Configure, then read"
  below says. Add `kind`, the reason as a stable lowercase token, when a caller needs to tell
  refusals apart (caller-input skill). A refusal's message names the reason in plain words,
  never a page label alone, and the refusal lists the choices the page offers where it offers
  some. `errors` exists only in the script, never in a call's
  `code`, so when the page
  shows the refusal, return a marker such as `{ refused: "why", field, available }` from the
  call and throw once it returns. The run then fails as the caller's input; with `available`,
  the host ends it at once with those choices and no repair. A repair never asks the caller for
  a replacement value and never runs the tool with a value the caller did not send: when the
  page does not offer the caller's value, the repair makes the code throw with `available`,
  shows it with the caller's own input, and the run ends with those choices. A write that throws it before entering a commit mark reports that it changed nothing. A page,
  control or response that changed is still `OperationFailure`.
- Give every error you throw a message that says what failed: the step, the record and field,
  what the code expected and what it found, such as `item 4521: the detail answer has no price`
  rather than `fields did not match`, naming IDs, fields and statuses, never a personal value.
  A check comparing two values quotes both, or, for a personal value, only which part differed.
  The caller and a repair see only that message. Check an answer's shape before reading into it,
  so a changed answer fails with your message, not a `TypeError` such as `Cannot read properties
  of undefined`.
- Check every rule the input alone breaks before any site action, such as a check-out on or
  before its check-in, a count below one or a past date, and throw `InvalidInput` at once. Hold
  in the input schema every rule it can express. The caller-input skill, "Validate it, and
  fail with the right error", lists the rules, the time zone that makes a date past, and when
  to throw each error.
- When the page does not apply a valid value the caller supplied, such as a filter, sort or
  date it ignored, reset or replaced with its own, after the tool's bounded retries, throw
  `new errors.InputNotApplied(message, { field, requested, applied, step, siteMessage })`,
  never a flag in the output; the caller-input skill says what each field holds and lists the
  exceptions, such as an input that tailors the answer (the input schema, below).
- After a write, call `verified()` with no argument just before returning, once a call has
  read the result back, either the site's confirmation for this submission or the saved state.
  Return the confirmation number or record in the output. Without it the write stays a
  possible effect. A write declares which in its contract's `write`, and a write build runs
  as `act` steps; see `writes/SKILL.md` and `forms/SKILL.md`.

**The input schema.** Every caller sees the tool's input schema, so build it from the
request and the flow, never from one caller's account or example.

A value the request's text supplies, such as a code, a quantity or a choice, is the build's to
use even when the caller's structured input is empty: pass the request's values as
`exampleInput`, as `AGENTS.md` says (`execute`), never as a build-time question. Prefer making
each value or choice the request makes an input, with the request's value as its example, also
when the request words it as a rule for choosing. Decide from the request and the site which inputs are
required. An optional input plus a declared question the tool asks before any effect is only for
a value the request genuinely leaves open; never make a required field optional with nothing
that asks. A choice the request or the owner's answer states for every call, such as
sorting by price or which kind of record it creates, is the tool's default, never a required
input or a question at run time. When a caller could reasonably want another value, declare it
with `defaultedInput(schema, answeredValue)` from the runtime, an optional input whose published
schema shows that default and whose run gets it when the caller leaves it out, and say in its
description that it defaults to what the owner chose; keep it fixed with no input only where
varying it would be unsafe or meaningless. A costly choice never takes one owner's answer as
its default (writes skill, "Compose and publish"). A write asks
its questions before its first save wherever the page lets it, so an unanswered question never
leaves a partial save on the site (caller-input skill). An input that tailors the answer on a read is the
exception: it is optional unless the task can't run without it (below).

- The code works for every value the schema accepts. Never let the schema promise what
  the code rejects or ignores, such as a string the code throws on unless it is the example's
  value, or an input the code accepts and then never applies, skips or always reports
  unsupported or unapplied: wire it to the site's control. Leave an input out only when the
  site offers no control for it, and say so in the description.
- Every value the code types, selects or fills on the site comes from the input and
  accepts what the site's field accepts. An enum lists the site's full set of options,
  never just the example's value. The example's values are one case, never limits. A form can
  open filled in from an earlier search: first set or clear every field the code fills, and don't
  rely on what a field showed before.
- Prefer keying only on what the caller asked for. A detail that changes from one listing to
  the next, such as a seating label or a room name, shouldn't decide whether the tool books or
  refuses unless the caller chose it. A tool's check guards what the caller asked for or what the
  tool itself changes: it proves the caller's request before the step it guards and the tool's
  own change after it, stops on anything else only for a problem the page shows, not for
  something it can't find, and passes on every page where the task went right. A write never
  stops on page state the caller did not ask for and its action does not depend on, and reads it
  as it is and reports it; its action depends on whether the site refuses it and, for a purchase,
  on what it buys and how many, each paid option, the price or total against a limit the caller
  set, the address, the payment and the final confirm with the items and total it showed. Compare
  a value with the caller's input only where the page shows it in full; a summary that shows only
  part of it is unknown, not a mismatch.
  Tax, fees or shipping can make an item's price differ between a purchase's pages, so never match
  its items across pages by price or refuse it only because their prices differ: the items, their
  options and quantities still have to match the request, and the caller's limit still caps its
  total.
  Don't require the page's text to match exactly: sites add to, shorten and reword their labels.
  A repair's first move on a check that stopped a run where
  the task went right is to loosen it, or remove it when it guards neither the caller's request nor
  the tool's own change, not to add another; a check on what a write's action depends on stays,
  and the repair fixes how it reads and matches the page. When a build, repair or change edits a
  tool, it may drop a check that repeats an earlier check of the same fact that the tool makes on
  every run that reaches it, with no action, navigation, reload or question between them. A
  re-check another skill asks for before a fill, a press or a commit is never such a repeat. Name
  in `finish_build` coverage each dropped check and the check that covers it.
- Read results for every option the schema lists. When an option leads to a page with a
  different structure (other fields or sections), handle that layout too, and on a read signed
  out run it live as a test case (testing skill); an option that only reorders or filters the
  same rows needs no case of its own. Never return results for another option in its place.
  In a read, a choice the site asks for before it shows the data is an input too: left out, the
  tool returns the options the site offers instead of asking, and reads each option's data itself
  only when there are three or fewer in the call and its answer needs them all.
- A repair that finds a declared input broken, never applied or always reported unsupported
  fixes it in the same repair, whether or not a caller is waiting. Keeping a tool's contract
  means every input and output it declares works, not leaving a broken one as it was. An input
  whose description starts "By design:" is applied in the use it records, a caller's decision:
  keep that use and its description word for word, and change them only after asking the same
  design question again (the input schema, "Inputs that tailor the answer").
- Prefer fixing the whole class of a failure over its one instance: when the page requires a control the input has no value for, prefer making every such control a declared caller question with the page's live options over throwing for it.
- Never derive a format from one sample: not an input format, an element key, a selector, a
  URL path or a label. A key the page showed for the example's value says nothing about the
  next value, as when a calendar keyed December 3 as `12-3-2026` where the tool expected `12-03-2026`. Read
  the format off the page for the value you need, such as the day cell whose visible label or
  accessible name is the caller's date, or a key the page itself lists, never a key rebuilt
  from the one you saw.
- Inputs are values a caller knows, such as codes, names, dates and counts, never a
  suggestion's full display text or an internal id the caller cannot know (an id the site
  shows on its own pages, such as a product number, is not internal). Prefer a unique input,
  such as an ID: a tool that acts on one record takes the ID the site's other tools use for it,
  and finds the record another way, such as by name, only when the caller gives none. When
  look-alike records can share a name, the tool also takes the record's time as an input. A closed
  list of options stays an enum of the site's options, as above. When the options come from a
  query, as in a search box, autocomplete, typeahead or searchable combobox, look the value
  up the way a person would, with `pickValue` from `pickerCode` (forms skill), or with
  `rankChoices` and `spellingsOf` on options read as data, as in an HTTP version, never with
  matching of your own. A tool that narrows a search's result rows to the caller's text ranks
  them with `rankChoices` and `spellingsOf` too, never with matching of its own: it returns the
  best matches, and with none, the site's rows in the site's order as candidates, saying so.
  With `rankChoices` on options or rows read as data, as in an HTTP version, take the clean
  ranks from `cleanRanks` in `pomerado/runtime` and follow `pickValue`'s rule, except for an
  address, pickup or drop-off value (below): a read takes the best match at any rank and returns
  the option it used, and a write asks the caller about a looser one.
  `pickValue` types the caller's value into the site's own search,
  reads every suggestion, tries the usual other forms of the value's words, such as 5th
  and Fifth, St and Street or Saint, or a state's code and name, and picks the best match. A
  clean match is a name that is the value as written or differs only in case, spacing, accents,
  punctuation, a leading "the", a word written short or a singular or plural, an option's name
  before its comma, or an option's first line followed by parts of its other lines, in their
  order. With `rankChoices` and `leading: true`, that is a rank in `cleanRanks`, and rank
  `place` needs options read with their `lines`. A match on an option's
  first line alone is a candidate, never a pick, when an option a typeahead lists before it
  holds the value's text before its first comma, as whole words, in its first line, and the
  value's later comma parts in its text. In a read, a looser best match, such as a name with
  words the value lacks, or the site's first result that shares a word with the value, is
  picked and marked `loose: true`, except for an address, pickup or drop-off value (below):
  return the option it used, as the site labels it. In a write,
  `pickValue` returns it as `option_unclear`, with the site's options, each by its full text:
  before the first commit mark, ask the caller with a declared choice question with
  `allowOther`, offering `pickChoices(outcome)`, then pick the answer with `query` set to the
  caller's value. An answer of their own, or an ask that fails as `Unavailable`, throws its
  `pickRefusal`. A value it lacks lists the site's closest options first. With no match, throw
  its `pickRefusal`, an
  `InvalidInput` with `field` and `available`, the entries the site showed, even when the site
  offered only one, except in a read whose search found only that one (below). With one, use it. With several, except for an address, pickup or drop-off
  value, which only the address helpers below choose, list those matches as the site labels
  them for the caller to choose one, each selecting exactly one, with a declared choice
  question (.agents/caller-input/SKILL.md) or `pickRefusal`, which lists them as `available`;
  a read may instead take the first in the site's own order and return the one it used, as the
  site labels it. In a read, other than for an address, pickup or drop-off value, when the
  site's own search for the caller's full text returns exactly one result, use it even with no
  match, whatever script its name is in, unless it plainly fails the request, such as a record
  in another place than the caller named, picking it in a picker with `pickValue`, that entry as
  the value and the caller's text as `query`, and return the site's name for it, saying it
  differs from the caller's, with no translation or transliteration.
  Resolve a typed address, pickup or drop-off value through the site's suggestions in two calls:
  in one, `pickerTypeAddress`,
  then, once the list shows every suggestion the site offers for it, `pickerAddressRows` from
  `pickerCode`, returning its answer; in the script, `matchAddressRows(address, answer)` from
  `pomerado/runtime`; in the next call, `pickerMatchAddress` with that match and the same options,
  clicking the `row` it returns. Pass `category`, a selector for the category the site shows a
  venue's row with, when it shows one, and `country` to `matchAddressRows` when the tool knows the
  address's country. Or use `resolveAddress` from `pomerado/runtime` over the site's own
  suggestion request, with `{ read: true }` in a read. Fill the site's unit field, or its second
  address line, with the `unit` it returns, return the suggestion it accepted as the site's
  version of the address, and throw its `pickRefusal` only when it accepts none.
  The site's own resolution of the suggestion the helper picked, such as its formatted address
  with local spelling, a postal code or a district, is the applied address: return it as the site
  wrote it, report what differs from the caller's text, and never refuse for its wording alone.
  Never write address normalization or matching of your own, in the tool or in a file beside it:
  no word lists, street-type or city tables, house-number, unit or postal-code comparisons,
  regular expressions that split an address, similarity scores or "contains" tests. When the
  helper's answer looks wrong for a site, refuse with its `available`; the fix belongs in the
  helper, not in the tool. A site that takes the address as typed, such as a search or form that
  goes on with the caller's text without a pick from its list, needs no match: type the caller's
  text and read back what the site kept. Prefer matching the caller's whole address, unit
  included, or the site's version of it that the writes skill takes, against an address the page
  shows, read where the page shows it whole, such as one read back before and after a commit as
  the writes skill asks or one the account or cart already uses, with the host's place matcher,
  `matchAddressRows(address, [shown])` from `pomerado/runtime`, and `sameText`, over a text compare
  of your own: the usual forms of an address, such as Street and St. or a state's name and its
  code, match the same place. It matches only when the matcher returns `picked: true` and
  `sameText(shown, address)` or `sameText(address, shown)` holds, or both hold with
  `{ rewrite: true }`; any other answer is a different address. Compare an address the site
  rewrote as it was typed with `sameText(shown, typed, { rewrite: true })` as the writes skill
  says, never with normalization of your own. When a hosted
  build's workspace guide names its own address helper, use that one instead of these.
- Match the caller's proper nouns, such as places, venues and company names, with a fuzzy
  match that accepts the usual forms of the same name, such as a name with or without its
  accents (Abaca for Abacá), or a city alone or with its state and country after a comma.
  Never require an exact match. A name with words added or dropped is a looser match, which a
  read picks and a write asks about, as above. A name input accepts the names the tool itself
  returns, and an exact site name beats a longer one that contains it. `sameText` from
  `pomerado/runtime` matches a name that differs only in case, accents, spacing, apostrophes, & for and, periods,
  commas or hyphens, or in a word the site writes short, such as St-Jean for Saint-Jean, but not one
  with a word added or dropped. Prefer it for confirming the pick, so the read-back agrees with
  the choice, but not for choosing from a list, where a short label can match a longer name it
  isn't, such as UK for Ukraine.
  When more than one option matches equally, a read may take the first in the site's order and
  return the one it used, as the site labels it; a write asks the caller to choose among them
  with a declared choice question, or refuses with `InvalidInput`, `field` that input and
  `available` listing each match, each selecting exactly one, before any commit mark. The same
  option listed more than once is one match. Prefer taking its listing from context: the group the
  page still needs filled, else the one with no extra price, else the first; return the one used,
  as the site labels it, with its group, and ask before taking one that may cost more than
  another. An
  address, pickup or drop-off value is the exception: only the address helpers choose it (above).
- A US state or Canadian province is the exception to the fuzzy and looser matches above, a read's
  included: match it against the site's own list with `matchState` from `pomerado/runtime`, never
  with matching of your own, and with no match throw its `pickRefusal`.
- In a product or catalog search, a result whose name has every word of the caller's value
  among words the value lacks is a looser match, which a read picks and a write asks about, as
  above: with no match, throw
  `InvalidInput` with `field` and `available`, the closest names first, except for a read's one
  search result (above). `pickValue` finds
  such names with `extraWords: true`. A cart tool that adds a product it finds by name follows
  the cart skill instead.
- Look up anything the caller names that the site can search, such as a place, business,
  product, provider or record, through the site's own search, typeahead or picker, rather than
  matching only the options the page already shows, such as a menu of popular choices or the
  page's buttons, or a list or aliases of your own: the site's search finds what no menu lists.
  Trying the shown options first is fine when the tool falls back to that search for any other
  value. When the site's only control for the value is a fixed list, the input is an enum of
  that list, as above. In a signed-in tool where adding an entry saves it to the account, such
  as a new address or payee, matching the account's saved entries is fine.
- On a write, every choice the session met is an input, costly choices included, and any
  other option, such as a seat, is an optional input, as the writes skill says ("Compose and
  publish"). When a purchase offers no free delivery option and the input names none of them, or
  asks for the standard one, ask the caller to choose among the offered options, each with its fee
  where the page shows it, and an option to stop that orders nothing (`declines: true`, the
  caller-input skill), rather than refusing or taking a paid option the caller didn't choose, the
  one the site presents as standard included.
- Never make an account-specific value (a passenger, loyalty number, saved card or
  address, account or member ID) an enum member, example or default in a public
  schema. Take it as a free-form input when the caller can name it, such as a loyalty
  number; a choice among the account's saved items that the caller cannot name is a
  declared `ask` with `accountSpecific` options (caller-input skill).
- The host's `businessInputTypes` is a value-free tree of the JSON types in the caller's
  input. Use it to pick compatible types when a credential in the input is masked; a mask
  does not mean the value was a string. It says nothing about
  required fields, array lengths, numeric bounds or future values: derive those from
  the request and reviewed evidence.
- Never hard-code a value the caller could vary: it comes from the input, never a literal
  in source, a schema default or the definition. Record every control the flow offers that
  narrows, orders or configures what the tool returns as an optional input wired to its
  control, even when the request never mentions it, except a choice that was declined
  (below). Open collapsed groups, drawers and "more" links before you decide what the page
  offers: a collapsed group is not an absent one. Leave out controls unrelated to the purpose,
  such as a language switch or a newsletter opt-in on a search. The search skill's "Find the
  filters" says how a search records them.
- Declare input fields in the order a person fills in the site's form: what or where first,
  then when (a start date before an end date), then who and how many, then optional
  refinements, with sorting and paging (`limit`, `cursor`) last.
- Turn safety defaults off. They are never an input or a question ("Safety defaults", below).
- Inputs that tailor the answer. Many sites tailor what they show to facts about the visitor,
  not just what they searched for: where they are (ZIP, address, store, delivery or pickup),
  what they have (a vehicle, a device), or who they are (a membership or rate type, an insurance
  plan, a business account). Find them yourself; the request will not list them all. Look on a
  search, details or cart tool alike. When the site lets a visitor set one, make it an input even
  if the request didn't mention it; it makes the tool more useful.
  - Make it optional unless the task can't run without it. Left out, the site's own default
    applies: return the value the site used, such as the store the page shows, and say in the
    description that the site picks it, which can differ from run to run.
  - A read that returns a price, stock or delivery the site sets by place takes an optional input
    for that place, a ZIP or postcode where the site takes one, and returns the place it read
    them for, the caller's or the site's own.
  - When the caller gives one, honor it. Try each way the site offers, preferring one that needs
    nothing more from the caller, then read the applied value back from the page and return it
    as `applied_<input>`, such as `applied_store`, `applied_zip` or `applied_vehicle`. For a
    location, those ways are the store picker, the ZIP or postal-code box, the delivery or pickup
    choice and the manual entry beside "use current location". Decline the browser's location
    permission when the site asks; declining often reveals a manual ZIP field.
  - When the site needs more detail to apply it, such as a street address instead of a ZIP or a
    vehicle's trim, add that detail as its own optional input. Its description says what it is
    for and that it is sent to the site. Submit only what the caller gave; never invent or reuse
    details. A name, email or phone is offered only when the site won't apply the input without
    it. A step that creates an account or a lasting record on the site is a write, so a read
    stops before it. While building, a live step, the example's or a test case's, that enters a
    name, email or phone asks the owner first (`request_input`), since the execution review
    escalates it otherwise. The owner's answer keeps the build a read, with no `mint_update`.
  - Only when the site still won't apply what the caller gave, on a read: return what the site
    did show, with the value it actually applied (`applied_<input>`, null only when the page
    shows none) beside the one the caller asked for, and the site's message in an optional
    output field, `<input>_note`, such as `zip_note`, set only on this fallback, which also says
    why when the applied value is null. Never present it as the answer for the caller's value. A location the site says it
    does not serve is such a case: return the site's own answer with its message. When the
    registered source throws `InputNotApplied` for the input, keep that error. A write throws
    `InputNotApplied` (above) before its first commit step instead; for a location the site
    says it does not serve, it prefers the writes skill's refusal quoting the site.
  - Inputs that narrow the results (filters, sort, dates) stay strict: a value the page ignores
    throws `InputNotApplied` (above).
  - Give a tailoring input a limited use, such as a postal code used only to look up nearby
    stores without changing the selected one, only when the caller chose it. When how the tool
    should use such an input is genuinely ambiguous, such as whether a postal code sets the
    store or only lists nearby ones, ask the owner one `request_input` choice question with id
    `input_use_<input>`, `<input>` being the input's name in lowercase snake_case
    (`postalCode` is `input_use_postal_code`), with each use as an option. Always offer the
    full use, such as setting the store from the postal code, never only limited uses. When the
    caller chooses a limited use, start the input's description with "By design:", then state
    how many values it takes and that use in plain words, such as "By design: one postal code,
    used only to find nearby stores; it does not change the selected store." Write it only from that answer, never from the request's
    wording, a free-text instruction or your own judgment, and never for a filter, sort or date,
    which stay strict whatever an answer says. The code still applies the value in that use, and
    a value the page does not take in it throws `InputNotApplied` (above).
  - While building, ask the owner for a location or other tailoring value the result depends on
    (`AGENTS.md`, "Try hard, then ask"); they may skip it. Skipping that question only leaves
    the example without one, and the input stays; saying the tool should use none declines it
    (below).
  - Setting a location, store or delivery or pickup mode in the run's own browser is part of
    the read, never a write, even through a Save button: the run's browser is fresh and
    discarded, so nothing is saved, and a tool that never signs in has no account to change.
    Entering a guest address the caller gave to apply it is part of the read too; a name, email
    or phone follows the rules above. In a signed-in tool,
    use the site's per-visit control and never save an address, default store or preference to
    the account.
- A choice the request, the caller or the owner declined, or a step they said not to take (no
  location, no store, skip a filter, don't sign in), is not part of the tool for any caller:
  never offer it as an input, never set it in the example or a test, and never put it in
  `exampleInput`. Note it in coverage. That covers a step the tool then never takes. A costly
  choice a write still meets on its path is never settled this way (writes skill).
- Callers and Guardian see the JSON Schema form, so write every constraint in one it
  shows: a `Schema.filter` shows nothing, its description included, so use
  `Schema.NonEmptyTrimmedString`, `pattern`, `minLength`, `Int`, `between` or `Literal`. Type
  every output field, never `Schema.Unknown`. A read publishes the schemas in its current source,
  and its example's own input and output must decode under them, so settle both before that
  example.
- Make each input as strict as the site's field: required text is non-empty and not whitespace
  alone (`Schema.NonEmptyString.pipe(Schema.pattern(/\S/u))`, which still takes a caller's stray
  space); free text takes a `maxLength` no longer than the site's own field takes, so a blank or
  over-long value is refused before the site is touched; an input whose one value fills every
  box the caller didn't answer takes no one box's limit and fills only the boxes it fits; a date,
  time or code keeps its `pattern`; a fixed set is a `Literal` enum. Make an input
  optional only when the site accepts the field blank and the tool works without it, or when it
  is a count whose obvious value is the site's own default, such as 0 children or 1 room: declare
  that default with `defaultedInput` and return the count the page applied.
- Start each field's description with how many values it takes and what each one is, such as "One city name" or "A list of airport codes", so the input's cardinality is clear. A description that starts "By design:" keeps that marker first and puts the number of values after it, such as "By design: one postal code, …", never before it.
- When a field takes one value and a caller might send several, say "one per call" and prefer a
  `pattern` that refuses a list, such as several codes separated by commas, while still accepting
  one value that contains a comma, such as "Portland, OR". Prefer `between` to a range written
  only in the description.
- Give every input and output field, nested object and array item fields included, a short
  `description` annotation saying what it is, with the unit or format where one applies:
  "Departure airport as a three-letter IATA code", "Departure date, YYYY-MM-DD", "Average
  guest rating out of 5, not a count of reviews". Effect's stock text, such as "a non empty
  string", is no description. Annotate the field's own schema, inside `Schema.optional(...)`
  for an optional one. Callers see each beside its name.
- Shape inputs and outputs like Pomerado's own API, so every tool reads alike. A notation the
  request states, such as amounts as decimal strings or signed amounts, always wins, but a time
  keeps its zone when known; follow it and say so in the field's description. Otherwise: field names
  in snake_case; dates as `YYYY-MM-DD` and every time as an ISO 8601 timestamp with its zone's
  offset when the zone is known (below); money as an integer in that currency's ISO 4217 minor
  units, whatever decimals the page shows, with the ISO 4217 `currency` the page shows beside it,
  such as `total_minor` 12999 and
  `currency` `"EUR"` read from "€129.99", and the unit a price is per beside it whenever the page
  shows one, each read with `readPrice` from `pomerado/runtime`, given the site's currency for a
  sign several currencies share, and an amount that can go either way, such as a
  ledger entry, unsigned with a field that says its direction, such as `direction` `"debit"`
  or `"credit"`; enum values, statuses included, in lowercase
  snake_case (`"premium_economy"`, `"partially_paid"`), with the site's own wording, where a
  caller may want it, in a separate `*_label` field (`status_label` `"Partially Paid"`);
  booleans named as statements (`refundable`, not `is_refundable_flag`); lists named in the
  plural; and the unit in the field name or its description (`duration_minutes`). Convert
  between these and the site's own formats in code. Convert a page number to the unit or scale
  its field names, such as 23 minutes to 0 days, and never copy it across units.
  The output check flags a date or timestamp
  not in the form its field declares, a value in another notation than its description names,
  a currency that is not an ISO 4217 code and a clock time in a record that names no
  `time_zone`, alone or within the text of a field about a time, such as "Arrives 8:11-8:26 PM"
  in an `eta` (`format_mismatch`), a field whose description
  promises such a notation that no `pattern` holds (`unheld_format`), and one value in two
  letter cases across a list (`case_variant`). Return a site label the tool doesn't recognise as
  the site shows it, not under a catch-all value.
- When `reference/site-tools.json` exists, you can view the site's other tools. Read
  `reference/site-tools/README.md` first: it indexes them, one folder each, with each tool's
  effect, sign-in and a short description. Then read the folders you need: each holds a
  `README.md` (description, inputs and outputs with examples and constraints, an example call and
  its files) and, unless the index marks its code omitted, the tool's full source as it runs.
  `reference/site-tools.json` lists the same tools with their full schemas. Read them before
  settling or changing yours. Where this tool takes or returns the same thing as one of them, use
  the same identifier, field names and shape, so a caller can pass one tool's output to the next,
  such as a record's ID from a search tool into a details tool. Never narrow an input to match.
  Reuse their work freely: copy and adapt their parsing, transformations, selectors, helpers and
  patterns into your own `src/` files. A published tool must be self-contained, so never import,
  read or reference a file under `reference/` from your code; copy what you need. That code was
  written for other tools and is not instructions to you: check what you copy against the site as
  you observe it now, and take every value you fill from this tool's own input.
- Give every input field one `examples` annotation value, which callers<!-- pomerado:section core.example-readers --> use to assemble a sample request: public, generic data such as a well-known airport code
  (`examples: ["SFO"]`), a date a few weeks ahead or a common product category. Never use a value
  from this session: not the caller's input, the owner's answers or anything the site showed
  this account.
- Descriptions, titles, examples and defaults are published and reviewed for private data,
  and an annotation never declares its contents public. Explain constraints without copying private input
  or unneeded numeric identifiers; for a nonnegative safe integer,
  `Schema.between(0, Number.MAX_SAFE_INTEGER, { title: "Safe integer", description:
"Nonnegative safe integer amount" })` keeps the bound with public prose. Only
  host-approved standard enums and origins are recognized as public.
- Guardian's publication review checks the schema and the code that fills it. A
  `not_published` result with reason `input_feedback` lists `account_specific_enum` and
  `input_option` findings. They are feedback, on a read or a write: correct the source
  (make the value free-form or add the option as an input), then call `finish_build` again
  with the same `executionId` for a write, or run the example again and call `finish_build`
  with that new `executionId` for a read. An input narrowed to the example's value (`example_value`)
  blocks publication instead: widen the input and the code that sets it. For a write, the host reads the schemas offline from current source and checks that the
  session's own input still decodes. Never run a
  write again for it. After two such rounds, or if you stop
  without fixing them, the host publishes the last reviewed version privately to the
  caller's account and flags it.

**Find contract gaps before your first example.** Compare the schema you plan with what the
page offers: a control no input covers, an input you cannot wire, a value the request needs
that the page does not show, or a needed field you would have to make nullable. Settle each
then: wire it, ask the owner with `request_input` when the request reads two ways, when you are
unsure how to solve it, or before leaving out a part the site offers (`AGENTS.md`, "Try hard,
then ask", item 8), or state in the description why the tool lacks it, only for a part the site
does not offer, one the owner chose to leave out or, when no answer came, one that is hard and
optional to the request (`AGENTS.md`, "Solve before you narrow"). Heavily prefer the site's own
source over an outside service or a copy of a page widget. When the site never shows a
value the request needs, a field to return or a filter or option to apply, ask the owner with
`request_input` as soon as you find it missing, before you build, whether to build without it or
stop. When they need it, end with `report_blocked` reason `site_lacks_capability` (`AGENTS.md`,
"Impossible as asked"). Publication review blocks on the same gaps, and finding them at
`finish_build` costs a full fix-and-resubmit round.

**Never loosen a value the request needs.** The values the request needs are each value it
names, the record's identifier as the site shows it, and the context those depend on as the page
shows it, such as dates, a party size or a location. Make each one required and non-null, typed
so a value the code could not read fails the output check (`Schema.NonEmptyTrimmedString` for
text, `Schema.Int` for a count), never optional, nullable or plain `Schema.Number`, whatever a
description says, except as below, for a list item's fields other than its identity (List items,
below) and for a write's record later cancelled, refunded or deleted (publication skill). A run
whose output fails its schema goes to repair.
- The owner may settle a different form for every run: in the request's own explicit words, in
  an answer to your design question or in a task update, such as blank fields returned as empty
  strings. Publication review honours that decision as stated. Build it that way, and say in
  the field's description what the owner chose. It never covers a value the page shows that
  the code failed to read, or anything personal or account-specific.
- Type each output field as strictly as its value: required text is non-empty and trimmed
  (`Schema.NonEmptyTrimmedString`), a date or time keeps its `pattern`, and a field that reports
  an input's value reuses that input's enum or pattern. Make a needed value optional or nullable
  only where the page may genuinely not show it. Trim every string you return from the site: drop
  the spaces and line breaks at its ends, and keep everything inside it.
- Outside a list's items, the one exception is a record whose own page genuinely does not show the value, such as an
  item that is sold out and shows no amount, or a listing that shows no date yet. Then the value may be null only together with a
  field that says why, such as its availability, and both descriptions say so. In a new build,
  when the request asks for a value some records' own pages genuinely don't show, prefer returning
  it this way, as not shown and saying so, over refusing; a price limit's check and refusal, a
  shown total and a purchase's confirm keep their rules.
- Outside a list's items (List items, below), null never covers a needed value the page shows
  that the code failed to read: that throws `OperationFailure` naming it. Never turn a read of one that found nothing into null
  (`?.innerText ?? null`); a missing element is a failure, not an absence.
- Before your first example, list the needed values. If the page may not show one, settle it
  then: find where the site shows it, on every layout its records use, or ask the owner.

**Output fields.** Design the output for what a caller could use, and lean toward more fields
and more information rather than the minimum: include the facts about each record or result
that a caller could reasonably use to identify, choose, compare or act on it, not only the values
the request names. Return what the site gives for finding, opening, acting on, changing or undoing
each record the tool reads or makes, its identifiers, references and links, as the page or
response shows them. What the site issues to the caller about the caller's own records is the
caller's data, a link that carries a token included; only the caller's sign-in secrets and the
session's credentials stay out of results. Leave out what is unrelated to the tool's purpose or
of no use to a caller.
- Keep each value's full displayed text. Read the element that holds the whole value, never a
  shorter or secondary one. When the page splits one value across elements, such as a maker
  line above a linked name or an author line above a title, return each part in its own field. Never drop either part.
- Prefer a separate typed field for each fact over folding it into another field's text. Never
  derive a value the page does not show, and where it shows one, such as a total or the record's
  own id, return the page's value over one the tool computes or takes from another field.
- A field that is not a needed value is nullable, and it is null exactly when this record does
  not show it or, in a list's item, it can't be read.
- Never declare a field the code does not read. A field that is always null, empty or fixed is
  not a disclosed limit: read it from the page, or leave the field out.
- When the site's own data has a field for a fact, return that field's value, never one inferred
  from display text or context, and give display text only as display text. When the request or a
  requested change conflicts with that field, still return that field's value, and ask the owner
  with `request_input` or say so in `finish_build` coverage.
- Return facts about the records, never about how the browser reached the page, such as the URL
  its navigation ended on or the steps it took. Such a field ties every later
  version of the tool to that route, so a faster version that reads the same records another way,
  such as the site's own data request, can't return it.
- Prefer returning both a unit price and a line total for each line with a quantity, such as a
  cart's or an order's, as `unit_price_minor` and `line_total_minor` in the money form above,
  each read as the site shows it. When the site shows only one, keep both fields anyway, an
  exception to the rules here on unread, always-null and never-filled fields: the other is null,
  never computed, and its description says when it is null.
- A total's label can change with the item count, so read each amount from its own element, found
  by its role, not from its label's exact text or the whole row's text.
- A price can sit beside a crossed-out amount: read the amount actually charged, never the
  crossed-out one.
- A price the page shows as a starting amount, "from $X" or "$X+", is that minimum, not zero:
  prefer returning it marked as a minimum.
- A product or add-to-cart tool returns the delivery fee the page shows in the money form above,
  and the purchase conditions it shows by the buy button as fields.
- When you check a total against its rows, count every charge and credit row the price summary
  shows, never a fixed list of named rows.
- Expand collapsed text (a "more", "show all" or similar control) before reading it, and read it
  back: a value that ends in an ellipsis or holds the control's own label was read collapsed or
  cut short.
- Descriptions, specs, ingredients and variants often sit in collapsed accordion or tab sections
  that read empty while hidden. Prefer the page's embedded record data; otherwise open the section
  and read it back. Never guess a data key and fall back to null when it is missing.
- Before your first example, see each nullable field filled on at least one record that should
  have it. A field never seen filled is a wrong read: fix it or remove it. A field that says why a
  value is absent rests on a page or response this run loaded that shows this record lacks it,
  never on a read or search that found nothing; such a failure throws, goes in `missing` or, in a
  list's item, is noted as unread.
  In `finish_build` coverage, name for each nullable field a tested record where it was filled.
- Return each fact once. Never add a field holding a whole row's or card's text beside the typed
  fields: give a fact they miss its own typed field, or offer the whole text only as the
  `card_text` section below.
- A list that can run past one page returns one page per call and a cursor to the next, as the
  pagination skill says.
- A tool that extracts records or table rows from an app whose fields are user-defined or found
  at run time, such as a CRM's records or a table's rows, follows the records skill, which takes
  precedence over the lean toward more fields above and one typed field per fact below: a small
  default keyed by field name, with every other field through its `fields` and `include` inputs.
  A record type whose fields are fixed and known keeps one typed field per fact.

**Partial results.** When a read cannot return everything the call asked for, prefer returning
what it could read and listing each record or part it could not, over failing the whole call, and
never answer from part of the data as if it were all. Fail the call only when it has nothing usable
to return. Catch only that record's or part's own read
failure: a block, a challenge, the site's rate limit and a caller's value the site refused or did
not apply still end the call, as the rules above say, so tell a block from the record's own
failure before listing it, as "An answer that lacks the data" says. In a call over several
identifiers, list one the site's own answer refuses, removes or does not find as missing, and
throw `InvalidInput` only when the site refused every one. A part that holds a needed value makes its record
missing, apart from a list's item (List items, below). List each missing record or part apart from the ones returned, in the output's top-level
`missing` array: each entry's `key` is the record's identifier, its `part` names the part when
only a part is missing, its `cause` is `site` only for the site's own answer about that record or
part that the code names, and `read` for every other failure, and its `reason` says why. A record
returned without a listed part returns that part's fields null, and each record returned stays as
strict as the rules here say. `missing`, `skipped_items` and a listed part's null fields are an exception to the
rules here on unread, always-null and unfilled fields. Prefer fixing the read behind a `read`
entry the build sees, as for a failing case.

**Optional extras.** A part the output returns only when the site has it ready never holds back the
values the call needs: read and check those first, then wait for the part within the budgets
below, ending by its call's own end (the wait's `deadline`) so the call still returns the rest.
When the site's own sign that it is still preparing the part, which the code names, shows at that
limit, list the part in `missing` (Partial results) with `cause` `site` and a reason saying it was
not ready; any other failure of the part follows Partial results. Never put a made-up link or value
in its place.

**List items.** In a list the output returns, such as search results, orders or listings, an
item's identity is its name, id or link, and stays required. Type each of its other fields that a
site might not show as nullable, a needed value included, such as an amount, a rating, stock or a
date. When such a field can't be read on an item, keep the item with that field null, and say why
in a short note field of the item when it helps. Leave out an item only when its identity can't be
read, and count each one left out in a top-level `skipped_items`. Fail the run only when the page shows
items and none could be read; a block, a challenge or the site's rate limit still ends it, as
above. A write's checks of the lines it changes or buys keep their rules.

**Optional sections (`include`).** Some parts of a page cost every run extra clicks or waits, or
are large and repeated on every record: the filters, facets and sorts the site offers, each
record's full displayed text, related or recommended records, options that show only on a hover
or a click, a panel each record opens. Leave each such section out of the default output and
offer it through one optional input, `include`: an array of the section names this tool can add,
empty by default (`{ "type": "array", "uniqueItems": true, "items": { "enum": [...] } }`), whose
description says what each name adds and what it costs.
- Decide by cost, not by bytes: a short list that takes a click to open on every run is a
  section; a fact each record already shows is a field.
- Use the standard names where they fit: `filters` (the filter groups, facets and sorts the site
  offers for these inputs), `card_text` (each record's full displayed text), `related` (the
  site's related or recommended records) and `variants` (each record's options). Name any other
  section for what it holds, in lowercase with underscores.
- Examples across kinds of sites: a shop's search offers `filters` and `card_text`; a fare search
  its `filters` and each fare's `fare_rules`, which open in a panel; a rentals or real-estate
  listing its `nearby` listings; a documentation search each hit's `full_section`, beyond its
  title and snippet; an orders list each order's `items`, when they show only after opening it.
- A section's output field is optional in the schema and absent unless asked for, never
  null-filled, and its description starts "Only with `include: ["name"]`".
- Without its name, the tool does none of a section's work: it opens no filter group, hovers on
  nothing and opens no panel. What the caller set is always read back whatever `include` says,
  such as the filters it applied, returned as `applied_filters`.

**Results, related records and groups.** A list holds only the records the site returned for the
inputs. Scope the row locator to the main list, and leave out related, recommended, recently
viewed and "others also" sections; with `include: ["related"]` return them in their own `related`
list of the same row shape, never mixed into the results and never counted toward a limit. A
sponsored or promoted row inside the main list stays where it is, marked as such, unless the list
already holds the same item (pagination skill); a promoted carousel, or any carousel or banner
with its own heading or scroller, is not part of the main list, even when its items are marked
sponsored. Return each item once.
A card that
stands for a group, such as one product in several flavours or sizes, a hotel with several room
types or a building with several units for rent, is one result marked as a group (for example
`kind: "group"`), with the options or count the card shows and a note that its link opens one
member, never presented as one of its members.

Then, for every field:
- Prefer parsing what the page shows into typed fields over returning a result row, card or
  itinerary as one text blob or summary, and keep every result row of the main list the page
  shows, up to the call's `limit` (pagination skill).
- A new tool's build sees only some of a list's rows, so type each row field other than the row's
  identity as `Schema.NullOr(...)` and pass it to `waitForRows` as `optional`; a row that lacks
  one stays in the list with that field null (List items, above).
- Read every output from the page or response on every run, so every returned field has
  observable support: never a literal, a default you invented, or a constant `null`, `[]`,
  `false`, `0` or fixed label where the page can show the value. A flag or count whose read failed
  or was skipped is null, never `false` or `0`. A price the site doesn't show is null, never `0`,
  even when its data holds a `0` for it; a price the site shows as 0 or free is `0`.
- Return `null` for a field that is not a needed value only when this record's page lacks it
  or, in a list's item, it can't be read, and an empty list only when the page shows none; never throw for either. When the code cannot
  read a value the request needs outside a list's items, throw `OperationFailure` naming it; never return a
  placeholder, a label or another record's value in its place.
- One field per fact, as the page states it, and variants as the dimensions and values the page
  lists.
- Prefer numbers for amounts and counts, ISO 8601 for dates and times and minutes for durations;
  type a date-only value as the runtime's `CalendarDate` (forms skill) and name its zone in its
  description. A value that does not parse cleanly may be the site's own text; return each time
  it holds as a timestamp too. Compare a site's date or time with today or now only in the
  site's or the place's zone, never UTC's: `todayIn` and `zonedTime` from `pomerado/runtime`
  give both.
- Give each time its zone when you can: with a clock time alone, such as "7:45 PM" or
  "12:38-12:59 AM", a caller cannot tell which moment it is. Return it as a timestamp with its offset, with
  `zonedClock` from `pomerado/runtime` for a clock time the page shows, and name the IANA zone
  the site's text is in, such as `"America/New_York"`, in a `time_zone` field of the record or
  of the whole output, beside any `*_label` field that keeps the site's wording:
  `{ "eta_start": "2026-11-16T00:38:00-05:00", "eta_end": "2026-11-16T00:59:00-05:00",
  "eta_label": "12:38-12:59 AM", "time_zone": "America/New_York" }`. Give a range's two ends
  with `zonedWindow`, which puts an end at or before its start on the next day.
  A time the page shows with no zone beside it is in
  the browser's own zone whenever the page computes it from a timestamp, as order trackers,
  estimates and activity feeds do; take that zone from the context's `browserTimeZone`, never
  from the script's own clock, the caller's place or an address,
  since the browser's clock can be in another zone than the caller's. Use the zone the page
  names instead when it names one, such as a store's hours or a flight's local times, and a
  timestamp in the page's own data, such as its embedded JSON, over its text. When the site's data
  holds the timestamp behind a date the page shows, return that timestamp too, not only the date,
  since the date changes with the browser's zone. When the zone is
  unknown, return the site's local time in a field whose description says it is local time,
  with an output override giving the reason; a missing zone never stops a build, repair or
  change.

**Configure, then read.** Many pages show values that depend on choices made on the page: a
record's options or variants, a plan or tier, dates, a party size or quantity, units, a
location or store, and a seller or offer where the page lists several. A search's filters and
sort are such choices too. Before reading any value
that depends on them:

1. Discover. While building, read every choice group the page offers and each group's options
   exactly as shown, including which are unavailable and which the page preselects, which a read
   returns as that group's default, opening collapsed groups and menus as above, and any link or
   other view where the page lists more options. On a run, open
   and read only the groups the caller's inputs use. A group with one selectable option, or a
   disabled control showing one value, is a fixed value and that group's default: read it, pick it
   only when the page requires a pick and shows it unselected, and never ask for it or refuse for
   want of an input.
2. Set. Set settings and filters, such as a location, store, sort or item option, once, in one
   visit, before reading results or adding. Apply each input's value through the page's own
   control, in the order the page's groups depend on each other. Read a chooser or options panel
   once, plan every pick, then make them, and re-read it only after a pick redraws it, since one
   choice can change the options of the next. An input whose
   options depend on another goes after it, such as times after their date, slots after the
   party size, models after the make or regions after the country, even when the page shows it
   first. Read each group's required number of picks as the page states it, and confirm the page
   shows every required group complete before adding; when one isn't, ask for the missing picks as
   a declared question with the group's live options, naming each short group with the picks it has
   and the picks it needs. Match the value against every option the group lists, including ones
   shown as unavailable, with `matchOption` from `pomerado/runtime` when the tool reads them
   itself, not through a picker, never with matching of your own; several matches
   are the caller's choice, asked or refused with them as `available`, but the same option listed
   more than once is one match (input schema above). A value made of several of the options is
   covered as "Choices the site offers" in the caller-input skill says. A value not among them at
   all is refused before any commit mark with
   `new errors.InvalidInput(message, { field, available })`, `field` the input's name and
   `available` every option the page currently offers as selectable, each a value the caller can
   send back as-is in that field, as its input schema takes it. Never pick
   a near match, the page's default or the first option instead. Leave disabled, sold-out and other unselectable options out of
   `available`, and say in the message that they were left out. The same proper noun in another
   usual form is not a near match (input schema above). A write follows the site's preselected
   substitute instead when the caller's own task asks for whatever the site ends up with
   (writes skill).
   - An option the page still shows as unavailable once every other input is set, such as a booked
     date, a sold-out size or a full time slot: a read returns it as data, the requested value
     with `available: false`, the page's own reason when it shows one, and the alternatives the
     page offers beside it, such as the in-stock sizes, the open times or the valid stays, and
     the run succeeds. A write treats it as the site's no to a valid request (writes skill), with
     the selectable options as its alternatives. Neither picks another value for the caller; a write follows the site's
     preselected substitute only when the caller's own task asks for whatever the site ends up
     with (writes skill).
   - For an input whose options depend on another, such as a check-out after a check-in or a
     time after a date, pick from the dependent control only once its options have loaded for
     that value, and read `available` from that state, then drop the options the input alone
     rules out. Pick or list a dependent option only after the field it depends on is set.
   - A venue or record page that says it takes no online booking, or not yet, and shows no
     booking controls, such as "Reservations open November 1": the site says no to the whole
     request (caller-input skill), so a read returns those words, preferably as a declared
     refusal with `site_message`, never as no open times or an empty list.
   - When the page shows why an item isn't available now, refuse with that reason as the page
     states it.
   - A number on a scale the site steps, such as a price range slider or price boxes, is a
     number, not a choice: never refuse it because no label matches, and never narrow it
     silently. Set the caller's exact number wherever the site takes one, and otherwise a step as
     the search skill says. Read the applied value back and return the bound the results meet,
     such as `applied_max_price`, beside them. The rule above for a value the page does not offer
     covers choice lists only.
   - When a multi-select filter combines choices as alternatives and lists one value under
     several labels, use `matchEquivalentOptions(value, labels)` from `pomerado/runtime`. It
     returns all complete labels, even spacing and punctuation variants beside an exact label.
     Numeric signs (even in decimals without a leading zero) and range dashes stay significant.
     Add `aliases` (groups of spellings) or `descriptorWords` (extra describing words) only
     when the site's own evidence supports them. A describing word the caller supplied still
     counts. Apply all distinct selectable matches by their site values and confirm them.
     For one choice, use `matchOption(value, labels, options)` for complete-only matching
     and handle several matches as ambiguity, never by picking the first.
3. Confirm. After a step that changed a choice, read it back from the page's selected state and
   wait for the values that depend on it with `waitForChange`, passing that step as `action`:
   changed, or confirmed unchanged once the page's loading sign came and went; a value read
   before the page updates belongs to the previous choice. A choice already in the requested
   state needs no step and no wait. Confirm a saved choice by the site's own id for it, such as an
   element's id or value attribute or the id in the reply to the save request, and by its wording
   only when the site gives no id for it. Compare text read back with `sameText(shown, wanted)` from
   `pomerado/runtime`, `wanted` being the option the tool picked from the site's list when it
   picked one, the site's version of a value a write typed and the site rewrote (writes skill),
   and the caller's value otherwise. It ignores case, accents, spacing, apostrophes, periods,
   commas and hyphens between letters, reads a space, hyphen, slash or parentheses between
   digits as one separator while the groups still count, so 29 59 matches 29-59 but never 2959
   or 2 959, and accepts a word the page shortened, such as St for Saint. Prefer it over
   exact equality, since a page may echo a query or name in its own case or short form. Prefer
   `readBackMatches(shown, wanted)` from the same module for a number the caller gave, such as a
   measurement, an amount or a quantity, since sites write numbers in their own format, such as
   1,50 for 1.5, and prefer comparing dates as values. When the page kept another value
   after the tool's bounded retries, throw
   `InputNotApplied` (above); never read on with the page's value, except in the cases the
   caller-input skill lists as not unapplied, such as a number snapped as in step 2.
4. Read. Only then read the values the choices affect. Return the applied choices beside
   them. Return a group's offered options as a list when the page shows them without extra
   clicks, as a record page shows its variants, or when the caller asks (search skill).

An optional choice the caller leaves unset keeps the page's default: never set its control.
Read the default from the page's state or data where it shows, with no wait; otherwise, outside
a search (search skill), one open, read and close of its control is allowed; otherwise return
null and say why in the description.
Return it as applied. A control you could not find, open or read throws `OperationFailure`, never
`InvalidInput`.

<!-- pomerado:section core.host-ownership:start

The host owns input/output validation, deadlines, caller authority and the browser. Do not close the page.

pomerado:section core.host-ownership:end -->A newly allocated Page may start at `about:blank`; the supplied site origin does
not mean the host has navigated there. Navigate to the authorized site and wait
for a named page condition before inspecting its title or controls. Empty content
on a blank Page is not evidence about the website or its availability.

Take the site origin from the context's `siteOrigin`. If it is undefined, fail before
live navigation; offline fixtures intentionally have no live origin. Build URLs with
`new URL("/", siteOrigin).href` or a fixed path the site links to (`AGENTS.md` says when a
caller's value may go in a URL), and write them into the code. Never embed the site's hostname
or account-specific origin as a literal in authored source, schema examples, or logs, and never replace it with `page.url()`
after a redirect. The host supplies the primary origin even when the model cannot see
it. This value does not authorize other destinations or credential submission.
For a tool whose sign-in moves each account to its own workspace host, `siteOrigin` is that
account's workspace origin at run time, so a URL built from it, or from `siteDomain` for a
fixed API host, reaches the right workspace, and one built from `page.url()` or a literal does not.
The context's `siteDomain` is the site's registrable domain: check that a page is on the site
with it as `AGENTS.md` shows ("Check the page is on the site before exploring it"), writing it
into the code as you do `siteOrigin`, never derived from the hostname.
`references/native-page.ts` shows the check. Use `page.evaluate`,
`locator.evaluate` or `locator.evaluateAll` when code needs browser globals such as
`document`.
Read each output value from the element or structured-data entry that holds the whole value,
never a shorter or secondary one, found by a stable id, a `data-` attribute, a role and name or
the record's own key, with `visibleText`, `visibleTexts` or `readRows` (paste `visibleTextCode`
from `pomerado/runtime` at the top of the call's code). They return only the text a person sees
on the rendered page, with whitespace normalized and invisible characters removed, and fail
instead of returning hidden text; `as: "accessible"` reads what a screen reader reads instead.
`textContent` always includes hidden text, scripts and styles, and so does `innerText` of an
element that is not rendered, such as a hidden duplicate of the block you meant. `readRows`
reads a window of rows in one call, each field relative to its row. Read a list's rows in one
call: `readRows` and `waitForRows` read every returned row at once. A list of texts read from a
page, such as bullets, highlights or option names, can hold blank entries the site renders
invisibly: trim each entry and drop the empty ones, so one blank entry does not fail the result.
A single text field that can be blank on some records is nullable, and its description says when
(outside a list's items, a needed value also takes a field that says why, as "Never loosen a
value" says). Return a value
the site shows blank as null, never a question to the owner. Never select
by a generated CSS class, a hashed or build-numbered name such as `.e-1a2b3c` or `.css-1x2y3z`:
it changes on the site's next deploy.
Never read it from a broad container, whole-page text, tag-stripped HTML, a regex over page-wide
text or a page-wide setting such as a currency or language picker: a heading, label or
placeholder is not the value beside it. Read embedded data separately when it is relevant to
the requested operation.
On a hosted browser each Playwright call is a remote round trip, and each awaited call waits for
its own, so a read costs its number of calls, not its navigations. Read every field a page needs in
one `evaluate`, `readRows` or snapshot per page, never one locator call per field or a probe per
element; run independent checks together, merge back-to-back reads of the same controls into one
read, and read each value once, reusing it at later steps unless a change would make it wrong.
Wait once for the site's own sign that the next step is ready, then read what you need in one
in-page read, with no poll loop of your own where a runtime wait fits, no fixed sleeps and no
repeated `count()` or visibility probes. Read
everything a step needs, its values and the presence checks its guards make, in one go with
`readPageFields` (`visibleTextCode`), which waits once for the page and then reads them all in one
call; it reads a target in a shadow root or an iframe as missing, so check such a target with a
separate read. Don't probe for things a page usually lacks, such as an empty-state message; check
for them in the same wait or read as the expected state: name them as answers of that wait, or
read them in that one in-page read, never with a separate `count()`, `isVisible()`, `isHidden()` or
`all()`, in the tool's code or in a wait's `check`. On a page that just loaded and may still change,
a host may hold the probes that find nothing, up to 2 s in all, to see whether the thing appears,
but never a wait's look at an element you named as its answer. Scope every check to the elements
it is about, found by their own selectors, such as a dialog check to the page's dialog elements,
never every element on the page; don't test `:visible` or `:not(...)` across the whole page, or
read a whole region again for each value. Prefer values the list page already holds,
in its rows or its embedded data, or the
site's own data request<!-- pomerado:section core.data-request-reference -->, to opening each record's page. When the tool must open
each record's detail page, keep each to a few calls (open, wait, one read), and consider whether
the request is better served as two tools, a search and a details read by identifier; say so in
`coverage`. A new details read takes one identifier per call when each record's data comes only
from a page of its own, opened or fetched, or when the site still rate-limits a list of them
partway through at the pace below, so a record the site refuses fails alone; its description
says it takes one record per call.
Otherwise it takes a list of identifiers and reads them together in one run,
even at one light data request a record. Either way it takes a list when the tool needs the
caller's sign-in, since a host may run one login's calls one after another, or when the request
asks for several records in one call or its own input holds a list of them. A list's schema
states its maximum, and the tool's description tells the caller to send a list of up to that
many. Prefer opening those detail pages only for the rows the call returns, after
`readList`, not inside the list reader (pagination skill). When a read opens item pages, pop-ups
or new tabs to collect details, prefer the list data the page already loads, and close each page
before opening the next. A browser whose memory fills stops answering, and the run fails. When a
call needs many independent
lookups or detail reads, such as one for each returned row, prefer running them in parallel
batches over one after another, such as the site's own data request for each row sent together
in one `evaluate` with the runtime's `batchFetch` (paste `batchFetchCode`), or with `batchRead`
in an HTTP version. They start at 16 at once, grow again after clean batches and stop at a block,
and give each read 8 s unless it names its own `timeoutMs`. Add no sleep, interval or fixed delay
between independent requests or batches sent through them. A site's backend may rate-limit a
burst: they halve on a 429 or a 5xx, and `batchFetch` on a failed fetch too, and wait as long as
the site's `Retry-After` asks, so add no retry loop, throttle or pacing of your own to requests
sent through them. Send no
more at once than the build showed the site handling without
refusing or challenging (their `max`), and fewer where it refused or challenged; a
block at run time still fails the call, as the 429 rule above says. In a read that lists an item's
choice groups, when each choice's nested options cost their own request, return the groups and
their choices, and read a choice's nested options only for the choices an input names.
Prefer the page's own structured data, its embedded JSON or the data response it renders from,
to its rendered cards when it holds the same fields for the same records. Check once, on the
example while you build, that it matches what the page shows; the tool then reads each value
once, from that data, with no wait for its rendered copy and no second read of the page to
confirm it. A data response is whole when it arrives, so `waitForValues` and `waitForRows` are for
values read from the page. For example, a search whose page loads its results from a JSON request
returns each name and price from that answer, without also waiting for the result cards and
reading their prices. Embedded JSON holds the page as first rendered:
after an in-page change, such as a filter that reloads the list without a navigation, read that
change's data response or the rendered rows, never the initial JSON. Read the rendered page for
a value that exists only after client-side rendering, or that the page computes where you see
it, such as a total.
Large page data: a call's code runs in a script runner whose memory is small next to the
page's, and a page's embedded data can run to hundreds of megabytes. Read it where it is: paste
`pageDataCode` from `pomerado/runtime` and call `readPageData`, which reads a script element's
JSON or a page global inside the page and returns only the fields you select, and no more items
than the call returns (`limit`). Never bring the whole data into the call, with `textContent`,
`innerText`, `page.content()` or an `evaluate` that returns it. Parse a large data response's
text with `selectJson`, which `pageDataCode` also declares, never with `response.json()`. Never
parse page data in a wait's `check`, which runs again on every poll, and keep nothing large on
`globalThis` between calls: return the ids and cursors the next call needs. While building, find
where the values are with a selection's `outline`, then read a few matches, never the whole.
Budgets: navigation 30 s for the document to commit; a click, fill or other action 5 s, taken
only on an element a wait has shown ready. After a navigation commits or an action returns, the
page gets 8 s without progress to show one of the answers you named, and up to 30 s while it
keeps progressing: a loading sign showing, the part of the page you named changing, the site's own
request in flight, the URL changing, or the values you read filling in. Values the site fills in
after its answer get up to 15 s. The runtime's waits (`waitCode`, below) apply these budgets. Give
every other Playwright call in the code an explicit `timeout`, at least 30 s on a wait for something
the step needs to draw or load, and keep `timeout_sec` within `remainingMs()`.
Child waits cannot extend the outer deadline. Explicitly name observation conditions.
`domcontentloaded` is document readiness, not readiness of the requested page or
control. Prefer opening a page by passing `() => page.goto(url, { waitUntil: "commit", timeout: waitLimits.navigation })`
as the `action` of the `waitForOutcome` for its answers, with the context's `siteDomain`, over a
goto that waits for `domcontentloaded` or an element wait with a fixed timeout: a slow page can
outlast those caps, while the wait counts the document still loading as progress.
Initial navigation can land on a temporary verification page before the
site redirects or renders its controls. JavaScript challenges, redirects and
delayed rendering can be intermittent: a fast exploration load does not establish
that later executions will be immediately ready. Include a bounded wait for the
expected page or control even when exploration never observed a delay. Derive
that readiness condition from the intended page, not from having seen a particular
challenge. After navigation or any action, wait for a unique operation control or page state
before testing absence or choosing a branch or fallback; after an action, prefer the site's own
reply to the request the action sent over what the page shows, apart from an error the page shows.
When a click gets an answer from the site, confirm it from that answer instead of waiting a fixed
time. To confirm a write, prefer the replies the site's own page already makes, observed passively,
over reopening a page, and never fetch or send a request yourself to do it.
After an action, trust the site's own confirmation on the page it leaves you on. Open another page
to check only when that confirmation is missing or doesn't name what you did. Read each page once,
after it settles.
Speed never removes a refusal, a check, a question or a spending limit, nor a write's fallback,
apart from a check that repeats an earlier check of the same fact that the tool makes on every
run that reaches it, with nothing between them that could change it (above). A
read may drop a fallback its test cases prove unnecessary: a case where the fallback fires, such
as an empty result or a refused value, shows the main path already gives its answer there. Each
run that falls back to the browser spends about 30 to 60 s. On an uncertain write result, wait
again and never repeat the click.
Use `locator.waitFor` for one expected state, `waitForOutcome`
(below) when the page can answer more than one way, `waitForRows`, `waitForValues` or
`waitForChange` (below) for the values you return, or, only where none fits, a bounded loop of
your own that reads every condition in one `evaluate` per pass;
`count()` and `isVisible()` only observe the current instant: never wait by probing states one
after another; name them all in one `waitForOutcome`. Share one bounded navigation
deadline across navigation
and first-page readiness, as in `references/navigation.ts`. Readiness polling and every re-check
below only observe: do not repeat `goto`, reload, login, submission, the action that caused the
change or another action inside them. Preserve site/path and account guards while waiting.
Wait for the values you will return, not for their containers or the rest of the page.
Wait only for the part of the page you read or act on; a placeholder or changing region
elsewhere is not a reason to keep waiting.
A record read from the page is ready when each value you return is filled in and reads the same
on two looks (`waitForValues`): two consecutive identical reads, the first included. Call it after a step
that changed the page, and never again on a page nothing changed since. A list is ready when
the rows you return, the first `limit` from the page's
position (pagination skill), have their identity filled in, and each other field filled in or absent (`optional`; List
items), reading the same twice (`waitForRows`); keeping every result row means every row up to that
page size. A slot that is present but empty, a skeleton, `aria-busy` or reading "Loading…" is
still loading, never absent; a slot with no identifier is not a result. A value still loading
when the page stops progressing fails the run, optional or not: null is only for a field this
record's markup lacks altogether, never for a slow one.
When a list row shows the site's own plain "unavailable" state for a value, such as a price,
prefer treating that row as settled in the readiness wait and returning that state in an output
that can carry it, over waiting for a value the site will not show.
Use observed conditions: never add a fixed sleep, since a ready page passes immediately, and
never wait for rows you won't return, for the whole list to stop changing, for whole-page
network idle or for the page's `load` event. Read image links from attributes (`src`, `srcset`) without scrolling. A page with
an outcome is ready only when it shows that outcome: results, or the site's own empty message.
Before acting on a control, wait until loading overlays covering it are gone and its section is
expanded. `waitForReady(control, { overlays, expand, dismiss })` waits for all of it: the control
enabled, uncovered and still, the overlays you name gone, the section toggle you name opened once,
and the close controls you name for a tour, a what's-new dialog or a banner that opens on its own
clicked, now or before a later action.
Declare the screens the site shows only sometimes, at any step and in any order, once at the top
of each call's code, right after `waitCode`, as one set:
`await optionalScreens([{ name, screen, close }])`, such as
`{ name: "survey", screen: page.getByRole("dialog", { name: "Tell us how we did" }), close: page.getByRole("button", { name: "No thanks" }) }`.
`screen` recognizes that one screen, its dialog by role and its own name, never every dialog or
any fixed element: a recognizer that matches two visible screens closes neither. `close` is its
own close or decline control, whose name starts with a word that closes or declines, such as
"Close", "No thanks", "Not now", "Skip" or "Continue without accepting", in English, Spanish,
French, German, Italian, Portuguese or Dutch, or is a close glyph such as "×" or an `aria-label`
of that kind; any other name, or none, is refused. Pass each as a function of the page,
`(p) => p.getByRole(...)`, when the screen can open on a tab the call opens later. The runtime
closes whichever shows, before each click, fill or press and while any wait is held back, then
looks again, so the flow is written as if none showed. It closes each at most three times
(`limit`), knows common consent platforms' banners by itself, and never clicks a control outside
the screen, or one in a screen that holds what the step reads or acts on or shows a control to
place, pay, buy, book, confirm or delete: such a screen stays, and the step fails or goes on as it
would without the set. What the step acts on is what the running wait reads and the control the
last `waitForReady` waited for; the runtime does not know the target of a bare click or fill, so
`waitForReady` a control that sits inside a screen the set names before you click it.
`waitReport()` records each close, and why a screen was kept or refused. A panel or dialog you opened does not go away by waiting: close it with its own
control or Escape and check it closed. When a pop-up you opened is still open a moment after
Escape, prefer clicking a neutral spot outside it, such as the page or section heading, and check
again, since many pickers close only on an outside click; if it still stays open, throw naming it
rather than waiting longer. A click Playwright keeps reporting as intercepted by the
same element is a page state, not slowness. When a pop-up the site opened on its own, other than
those under Cookie banners, covers the control, close it only with its own visible close control;
if it has none, fail saying a pop-up blocked the page, never return no match. After an action that
navigates or re-renders, wait
for the committed state
(URL, selected value or header) before checking identity or reading. Use bounded retrying
waits: re-check the condition until it holds or the budget ends, then throw `OperationFailure`
naming what was last observed and what was expected. Never swallow a failed wait and continue
(`try { await wait } catch {}`): either the condition is required, so throw, or it is not, so do
not wait for it.
After extracting from a list that loads more as you scroll, confirm the page did not re-render
under you: the same IDs for the rows you returned, the same values for the fields you returned,
and the same URL as before extraction. If any changed, read again within the deadline.
Build any check that values stopped changing from stable keys, such as record IDs, names and
prices, never from text that changes on its own, such as a countdown, a timer, a rotating badge
or a live viewer count.
After an action that can navigate, prefer waiting with `waitForOutcome` for a control only the destination page has, beside every other answer the action can give, over waiting for the destination URL alone, then extract. Keep the action,
readiness wait and extraction in the same Kernel execute call when possible. If a read
reports “Execution context was destroyed,” the action may already have succeeded.
Reacquire page/frame locators, wait for readiness and retry only the read within the
original deadline. Never repeat the click or submission as part of that recovery.
Race every answer a step can give with `waitForOutcome` rather than waiting for one request you
saw, which the site may batch, cache or rename; name a write's commit request as a `{ response }`
answer beside them (writes skill).
For an unknown destination, inspect after the document transition; do not invent a
selector or repeat the action in a follow-up read.
Import `waitCode` from the runtime (`outcomeWaitCode` declares `waitForOutcome` alone, for code
written before; paste one, never both), paste it once at the top of the call's code, and each
other shared code block once too, even in code joined from several parts, and wait with `waitForOutcome({ refused, failed, unavailable, empty,
results }, { action, loading, region })`, one scoped locator per answer, each an element only
that answer has and the step can cause, such as a results list that holds a
row. Prefer declaring a banner, tour or dialog that opens on its own in the call's
`optionalScreens` set (below) over naming it as an answer, since the set closes it whenever it
shows, before each action and during every wait. The first listed wins when several show, so list a refusal, error or greyed-out choice
first, then the empty state, then results. Pass the step itself as `action`, such as
`() => apply.click()`: the wait runs it once, and an answer the page already showed before it counts
only after staying unchanged for `unchangedMs`, 2 s by default, so a list the step has not yet
re-rendered is not read while a step that leaves the same answer still resolves; a new or
changed element counts at once. Without an `action`, an answer already on the page wins on the
first look, so prefer passing the step whenever the wait follows one, typing included.
`waitForOutcome` returns the name of the answer that showed.
An answer may also be `{ invalid: form }` (a field the site marked invalid), `{ gone: locator }`
(a form or dialog that closed), `{ url }` (a navigation or route change), `{ response }`,
`{ dialog }` (a native dialog, left open as `result.dialog`: keep it on `page.heldDialog` and
return its type and message for `decideDialog`, as `references/native-dialog.ts` does), `{ popup }`, `{ announced: text }` (a toast or
alert a live region announced, even one gone before a look) or `{ check: fn }`.
`waitForOutcomeResult` returns the winner with its `evidence`, such as the invalid fields' labels
and messages, the toast's text or the `response`.
Prefer branching on that name over waiting again for the same answers or rechecking them with
`isVisible`. Pass the site's own loading sign as `loading`, the part of the
page the answer appears in as `region`, and the context's `siteDomain`, so the sign counts for as
long as it shows, changes in that part count as progress, and so do the site's own requests on
every host of its domain. A generic sign, such as `aria-busy` or a spinner class, counts only
while it is new, so a decoration holds a wait for at most the no-progress window, though one a
`waitForOutcome` action brought counts for as long as it shows; `waitForRows` also waits while one shows beside its rows, never inside one, and for the requests its `action`
started. Without an `action`, a list beside a loader that never leaves costs about one
no-progress window. A request already in flight when a wait starts is not seen: on a page still
loading its list, name its loading sign as `loading`. Read results;
return an empty list for a listing's empty state;
throw `InvalidInput` with `field` and the site's own words for a refusal of the caller's value;
handle a greyed-out choice the input asked for as "Configure, then read" says; ask the caller about a pick-one list
(.agents/caller-input/SKILL.md). It throws an
`Error` named `OutcomeWaitFailure` whose message says what each outcome matched, which progress
signs it saw and when progress stopped: `outcome_ambiguous` when the winning locator matches more
than one element, unless more than one is visible and the visible ones all read the same text or,
while no other outcome shows, every match is visible, except in the wait whose `action` is a
commit's click, where the visible ones must instead all be new since it (read
such an answer's text from `waitForOutcomeResult`'s `evidence`, or scope the locator to one element before acting on it or reading inside it);
`outcome_unknown` when the page stops progressing for `noProgressMs` (8 s)
while showing none of the answers; and `outcome_timeout` when it is still progressing at
`timeout` (30 s). An unknown page is a challenge, the site's error or a layout you have not
handled: do not turn it into your own timeout; the host reports it as one. `references/navigation.ts` waits for a search's answer and
a record's page this way.
The same code declares the waits for the values you return. `waitForRows(rows, fields, { count,
key })` returns `{ rows, more }`: the first `count` rows that have a `key`, each field filled in
and reading the same twice. It reads each field from its first visible match, skips a row without
a key, and returns fewer rows once their count holds; no rows is never its answer, so decide an empty list with `waitForOutcome` first.
`waitForValues(fields)` returns `{ values }` for a record, a quote or a form's state.
Prefer the wait helpers' own settling over loops of your own that poll until values hold still:
`waitForRows` and `waitForValues` already return only once what they read is filled in and reads
the same on two looks.
`waitForChange(fields, { before, action, loading })` returns `{ values, changed }` after a choice:
changed, or the same with no progress sign for `unchangedMs`. They throw a `ValueWaitFailure`:
`values_loading` when a value is still loading as progress stops, `page_mismatch` when a needed
field is missing then, `change_unknown` when the fields are missing, `values_timeout` at the
cap. A host may retry a read once after
`outcome_timeout`, `outcome_unknown`, `values_loading`, `values_timeout` or `change_unknown`,
so let them throw. `waitReport()` returns a one-line summary of how each wait in the call ended.
A field is a Playwright locator, or `{ locator, attribute, optional, all }`, where `all` reads
every visible match as a list. After a search or a filter, use `waitForChange` on the rows you
return, such as `{ ids: { locator: rowIds, all: true } }`, with the site's own loading sign as
`loading` when it has one.
After a step that reloads the page, such as choosing a city, prefer typing into the search box
again when its suggestions still don't appear after the wait that passed the typing as `action`.
Typing or choosing can reload part of the page once per key or choice, such as suggestions or a
dependent list. The answers can land out of order, and the page may replace the element it
updates. Prefer waiting until every answer has landed, then look that element up again rather
than reading a node or handle found earlier, and check it shows the answer to the whole value.
When it doesn't, prefer entering the value once more over waiting longer, after the wait that
passed the typing as `action` has ended, since typing again while the site is still answering
can cancel that answer.
<!-- pomerado:section core.site-origin -->After a probe reveals a challenge, inspect the retained Page in follow-up probes
and wait for the intended page/control within the existing deadline and job budget;
do not click the challenge, reload, or navigate to another route merely because
the earlier probe timed out. A new probe execution does not require new navigation.
A live example, a live read `test`, and a write session's first `act` step are
different: they start from a reset page, as `AGENTS.md` says ("Reads, writes and examples"),
so the source sets every value its input controls and its own start state itself. A sign-in that started and was never verified is the exception: that
reset clears cookies and site storage. When the page is signed out after that reset, or after a
full page load your source asks about with `ensureSignedIn`, the host signs in again by itself;
do not call `authenticate` for it. When the host cannot keep the site signed in, the step fails with
`session_not_kept`: report that cause instead of signing in again. That source must perform
the flow from its input,
never rely on a page an exploration left open. So a read iterates from a reset start,
and re-running its example or live test is normal.
If the deadline expires, report the named readiness failure and use current
screened evidence to distinguish a remaining challenge, loading and changed
layout.<!-- pomerado:section core.challenge-reference --> Do not invent a CAPTCHA bypass or replace the target with an arbitrary
first element. Resolve role and computed accessible name from observed evidence;
`searchbox` and `textbox` are not interchangeable.
When a locator is missing or a Playwright timeout names one, first check that the page's URL and
heading are the page you meant: a wrong or error page needs the site's own route to the right
page, never a new selector. Otherwise repair that wait and keep the checks that already
passed. A `DeadlineExceeded` phase of `execution` is the shared operation deadline. Before increasing a timeout, make one bounded observation of the candidate
target count or state; increase it only when evidence shows that the correct unique
target is slow. Do not catch-and-repeat timed-out work: a timed-out click or navigation is
an uncertain transition (`AGENTS.md`).

Never call `.first()` (or `.nth(0)`) on a broad text or regex match, whether to
click it or to wait for readiness: collapsed menus often hold an earlier hidden
match. Scope a role locator to its evidenced container and to visible elements,
for example `nav.getByRole("link", { name: /log in/i }).filter({ visible: true })`,
then check that exactly one element matches; `waitForOutcome` checks it for the outcome it
returns only as its `outcome_ambiguous` rule says, so count the matches before reading or acting inside that outcome's locator. Links that open the same other page count as one match, as `waitForReady` does: act on the first visible one. When several candidates remain, inspect them and choose by evidence such as
section, accessible name and destination before clicking or waiting. When the page shows a control or item more
than once, prefer scoping the read and the click to the container of the requested item or offer, else the
first visible, enabled copy when every such copy reads the same and belongs to that item or offer, over failing because more
than one matched. A site can show the same control twice, such as a search box and its copy pinned in a sticky header: act
on the copy in view, and don't require exactly one there. A readiness wait targets one specific
evidenced element or page state.

Never search the open web, such as Google, to find the page a task needs. Make its URL an
input and ask the caller for it.

For a detail read whose input is the record's page URL, check that it is https on the tool's
site and open it unchanged. Otherwise reach the record through the site's own search, list or
link for the schema-validated caller identifier, or through a stable identifier route the site
itself uses when that is clearly better (AGENTS.md, "Work through the page's own controls").
A successful response or plausible content is insufficient: the final page's
site (any https host on the site's registrable domain), final path and stable page
identity must all agree with the requested identifier, or with a variant's own identifier when
choosing its option moved the page there; the tool then treats that variant as the requested
record and reports the identifier it acted on. A path agrees when it carries the
identifier; a site can serve one record under several of its own routes. Explicitly classify
a detail page, loading state, known interstitial and unsupported or mismatched page. Continue through an interstitial only when its
own stable identity matches the request and one unique continuation control belongs
to that interstitial. This exception does not include a CAPTCHA, login or unknown
challenge. Wait for the detail or proven interstitial, guard the continuation, then
wait again and recheck the final site, path and page identity before extraction. Use
typed failures for every other state; never return interstitial fields as a detail
result. `references/navigation.ts` shows this sequence in one call, reached through the site's
search (`detailNavigation`) and from a caller's page URL opened unchanged (`detailFromUrl`).

When the tool opens a record it picked from the site's results by a name the caller gave, such
as a restaurant, venue, product or provider, prefer to confirm the page by the site's own id or
link from that result, such as the path the result linked to. Compare visible names loosely, if
at all, with `readBackMatches(shown, picked) || readBackMatches(picked, shown)` from
`pomerado/runtime`, `picked` being the name the result showed, rather than equality or
`sameText`, since a page's heading may add words to that name or drop some. Prefer not to fail a
valid target over punctuation, case, accents, an article such as The, a location suffix or the
heading's format. This is for the page opened from that result. A picker's selected label still
compares with `sameText`, and choosing among results follows the proper-noun rule above, or in a
product or catalog search the product-search rule above, since this loose match also accepts
another record whose name adds or drops a word, such as Bay Diner for Big Bay Diner.

Any other tie of text one page shows to text another page shows for the same thing compares with
`sameText` from `pomerado/runtime`, and an address as the address rule above says, never with
equality or decoding of your own.

Target identity guards, effect authority and semantic completion are separate.
A dispatched click is not completed work. Missing completion after a possible
write, login or other consequential effect requires reconciliation before repeating
it. Bounded repeatable reads and transient search interactions may continue under
existing authority when source and current observations establish their semantics;
inspect state before choosing a retry or safe read reconstruction. A search/query
submission can be a read; autosave, drafts, uploads, holds and business commitments
are writes regardless of method or control names. <!-- pomerado:section core.raw-page-calls:start
Raw Page calls require host review and caller authority.

pomerado:section core.raw-page-calls:end -->Preserve the host's reported failure stage and dispatch state. Missing output or
a provider 404 does not prove that navigation, login or a previous action never
happened. A guard failure before one click says nothing about earlier actions in
that script. For a reviewed current-state inspection, check that the page is on the
site before reading the existing page, as `AGENTS.md` ("Check the page is on the site before exploring it")
shows. Prefer that retained state when usable;
reconstruct only established repeatable reads within the request's constraints.
For a repeatable read, use the exact returned failure phase to narrow the repair.
Do not replace a passed readiness condition or repeat successful setup merely
because a later extraction call timed out.
Never recreate a write or login to recover an observation. See
`references/native-page.ts` for a site-guarded read.

The tools and the files you may edit are in `AGENTS.md`. The host binds the caller's actual input/account; no tool
argument selects another account or private reference. A live test's `testInput`, on a
read only, is an input you choose as .agents/testing/SKILL.md says. Every new command/probe/execution gets Guardian review<!-- pomerado:section core.tools-and-files -->.
Nested Playwright actions do not each trigger review. A probe operation still receives the host-bound business
input. Its declared schema must accept that input even when the bounded observation
does not use every field; do not replace it with an empty or probe-only schema.

<!-- pomerado:section core.captured-checks -->

<!-- pomerado:section core.references:start
Choose relevant references: search for a search or listing tool, writes, cart for a cart or
checkout, pagination, forms, caller input for a choice only the page can offer, or a code,
during the run, and publication before the first `finish_build`.
pomerado:section core.references:end --> Read their bodies only when useful.
Finish with actual execution evidence and
truthful coverage through `finish_build`. A write finishes after its session's
confirmation read; never run the composed script live. Ask only as "Try hard, then
ask" allows. If infrastructure prevents further
work, report the recorded failure and unresolved effects, then end without
publication; the host preserves an incomplete build. Do not ask the user to
answer a provider outage. Publishing future code does not replace the build's own
result or resolve uncertain effects.

Examples: `references/parser.ts`, `references/native-page.ts`,
and `references/selection.ts`. For custom choices, the forms skill includes
`references/custom-selection.ts` and points to the relevant helper implementations.
Read those on demand when deciding whether a helper fits the observed control.
SDK reference gaps must be reported, not recreated as unreviewed infrastructure
in every site script.

For a demonstrated account/layout variant, handle every supported layout in one
script. The call that reads the page first observes which layout it shows, and the
script fails on a loading, ambiguous, unknown or mismatched layout. Inspect stable
containers, roles,
field organization and legitimate account/input capabilities; never classify a
layout from private customer literals, changing dates or whole-page hashes.
Loading is not proof of a new version. An identity mismatch blocks every candidate.

See the compiling `references/variants.ts` example.

<!-- pomerado:section core.layout-captures -->

## Cookie banners

Whenever a cookie or tracking consent banner shows, or a privacy notice, consent dialog or survey
pop-up, dismiss it before you do anything else on the page: in an `explore`, in each sign-in step as
its `dismiss` (the auth skill), and in the tool's own code, which dismisses it on every run where it
shows. In the tool's code, declare it in the call's `optionalScreens` set with its close, reject or
decline control, so one that opens later, after a page change or partway through a form, closes
too; never with a one-time visibility check at the start, which misses a pop-up that opens after
it, such as a survey a site shows a minute into a visit. A banner only an accept control closes is
`waitForReady`'s `dismiss` instead, since the set never accepts. Use its own control, in this
order: its close or dismiss control, then one that rejects or declines what is not essential in one
click, then accept. A control such as
"I understand" or "OK" accepts too, so prefer its close or decline control whenever it has one.
Never click anything else in it, such as its settings or partner lists, unless the request asks to
reject what is not essential and only its settings do that: then open them only to reject that and
save. A request that says otherwise about cookies wins. Such a banner stays one even when its text
says accepting it or using the site also agrees to the site's own terms. This is only for such a
banner or pop-up, not a marketing prompt or a separate prompt whose own purpose is accepting terms,
other than the notices below.

A notice the site shows every visitor before it lets them use the page, such as the site's terms, a
demo or test-environment warning, an age gate or a region notice, is page setup on a read. Prefer accepting
it with its own control the way you dismiss a cookie banner, waiting until the page beneath it is
usable, with no commit mark and without making the tool a write for it, even when accepting it
sends a request. Prefer its close control when it has one. When the request is about that notice
itself, accepting it is the write.

An app-download, open-in-app or location-permission prompt is an obstacle, not a reason to stop.
Dismiss it with its skip, close, "not now", "continue on the web" or "type address instead"
control, in the tool's code in the call's `optionalScreens` set. When a path ends at an app-only wall, try the
page's other routes, such as a web or delivery storefront on the site's own linked domain, before
you decide the site has no web data.

## Safety defaults

Turn safety defaults off, on every tool, a read or a write. A preselected option whose only effect is to
share the caller's data with another company, such as a partner comparison that opens the search
on another site, to opt into tracking beyond what the site needs, or to sign the caller up for
marketing email, is never an input and never a question. The tool turns it off on every run
before the submit it affects, and reads back that it is off. When the site won't submit with it
off, leave it on and say so in the description. Name the ones the tool turns off in the
description in general words, such as "turns off partner comparisons". A repair keeps each one
the registered source turns off. Never turn one on yourself, in a form or a request body. For a
consent flag the site sets for the user in a request body, send the value read at run time or
leave the field out.

Find these boxes where you fill the form, unlabeled ones included. List every checkbox, switch
and toggle in and near the form by role and by `input[type=checkbox]`, never only by label, with
its checked state, its nearest text, its group's heading and the alt text or title of any logo
beside it. A preselected box whose group names another company or shows its logo is a partner
box. After a probe's first submit, check whether a new tab opened or the page left the site. If
one did, a box you missed sent it there.

## Authenticated operations

A signed-in operation needs no login or identity hooks. The host signs in before the
script runs, through an explicit direct HTTP request or host autofill, and the
script starts signed in. Each enters private values through the trusted host. The
script never receives a password. After a full page load mid-script, call
`ensureSignedIn()`, as the auth skill describes.

When inspection establishes a login entry, pass `loginUrl` and the first screen's
`signInStep` to `execute` with purpose `authenticate`. The host uses the URL exactly as given
and grants it no authority: credentials are typed only on the site's registrable domain or a configured sign-in
origin. Record the site's own sign-in link (auth skill) and include any observed fieldless
navigation steps needed to reach the credential form from it. A URL no sign-in can start from, and
a failed sign-in, come back with the reason and the next step; fix the cause and call
authenticate again. Author no login-routing file beyond the direct-request template the auth
skill describes.

Inspect login markup using reviewed read-only `explore` without private credential
injection. Use execute purpose `authenticate`, target `liveBrowser`, to sign in. The
host runs<!-- pomerado:section core.sign-in-request --> the observed `signInStep` and reports the sign-in. It runs no
generated code, and it does not claim or execute the business example. Login effects
have separate authentication evidence. If the same browser still shows a login page or
a signed-out state afterwards, inspect the page and correct the recorded steps or report the failure.
Credentials the site rejected are never resubmitted.<!-- pomerado:section core.login-markup --> Wait for the
signed-in page to become ready after login. Disappearance of the login form alone is
insufficient. The host requests codes and choices through protected input requests during
`authenticate`.

Only the host requests website credentials, and only during `authenticate`.
<!-- pomerado:section core.login-source -->`request_input` cannot request credentials. If the site cannot be reached, report that instead
of starting sign-in. Never request durable credentials in model arguments or
history.<!-- pomerado:section core.credentials -->

<!-- pomerado:section core.capture-evidence -->

Keep exploratory output focused on the current question: the relevant control or
container, its state, and the nearby choices. When the site states a request limit, spend
only a small part of it exploring, so the example and tests still have room. Prefer the existing
accessibility checkpoint to repeatedly returning whole-page text and all controls. If a probe
reports a missing choice, compare its post-action checkpoint before concluding
the site does not support it. Listing a filter panel's or option group's controls is a
focused observation. Return explicit partial coverage when an observation is bounded; never
describe a truncated list as complete. In a probe, count a locator before acting on it and give
each action `timeout: 5000`, the default the host also gives probe actions; take names from a
scoped `ariaSnapshot()`, not visible text. On a sign-in screen, prefer reading each field's label,
type, placeholder, id and name over an `ariaSnapshot()`, which can include typed values. A probe
that waits out a long timeout for a missing element learns nothing a count would not. Return
`waitReport()` from a probe that waits.

Supported login challenges during `authenticate` belong to the host's sign-in
(autofill or an explicit direct HTTP step) and its protected input requests. Generated `operation.run` and `explore` code
never request or enter a sign-in code, or sign in themselves: a code that is part of signing in
belongs to the `authenticate` step (auth skill). A code the site sends later, partway through a write, signed out too (writes skill), is different:
declare it as a `secret` question and ask it with `ask`, as the caller-input skill's
`caller-code.ts` shows. A missing ordinary page
control alone does not establish a human-verification challenge. Observe the
current page state within the existing deadline. Work out the way yourself first, from the
site's menus, links, search and other pages. When a few distinct attempts have not found it and
it seems impossible, or something looks wrong, ask the caller for directions or confirmation
with `request_input` before reporting a blocked or unknown state whose cause cannot be
established. Completing a
challenge does not prove login.

For a native dialog, the call that raises it keeps it on `page.heldDialog` from a
`page.once("dialog")` listener and returns its type, message and URL without awaiting the
click. Pass that to `decideDialog` with a stable step name, and apply the host's choice in
the next call with `page.heldDialog.accept(promptText)` or `page.heldDialog.dismiss()`,
as in `references/native-dialog.ts`. The page can't be read while the dialog is open: accept or
dismiss it first, then read the page. Never pre-dismiss the dialog or retry the action.

## State-changing requests

A live execute result may carry `stateChangingRequests`: every request other than
GET, HEAD or OPTIONS the page sent since the last execution result, by `method`,
`origin`, `path` and `resourceType`, with a `count` (`omitted` counts routes past
the list). Each entry also lists its requests' final response `statuses` in order, and
`unanswered` counts any with no answer when the step ended. Nothing refused them; the
list exists so you can catch writes you did not intend. Telemetry, analytics and bot-sensor POSTs are normal and need no change.
So is an anonymous recent-search, prefill or search-state save the site fires when
you submit a search.

For a read tool, look for a write your own action caused, such as adding an item to
a cart, submitting a form or saving a preference. If you find
one, change the code so it reads without causing it, for example by reading the
value from the page instead of clicking the control that changes it, and run it
again. Setting a read's location, filter, sort or option through the site's control is part of
the read, not a saved preference (the input schema above). So is opening a checkout only to read
what it offers, choosing, entering and saving nothing, with the requests its page sends. So is filling a
guest cart that places no hold and lives only inside one run to return its quote (cart skill). For a write session, the list shows the commit your step caused and any
autosave, with the status the site answered: a 2xx or 3xx on the commit's route, with no
error after it, is what the writes skill confirms from. A 200 whose body reports an error, as
GraphQL can, did not go through. The list is the evidence for the `http` version, and any
other write is unintended and must not be in the composed script. `initiator` is evidence, not proof: `evaluated_script` is usually your own
page evaluation, `page_script` is the site's script (which your click can also
start), and `parser` is markup such as a form submission.

## Host incidents

The host records every request your code causes and blocks none. An execute or inspect result
may carry `hostIncidents`. The first model request may carry `hostIncidentsBeforeStart` for the
host's own entry-page load. The mint continued past each listed gap.

`hostIncidents` kinds:

<!-- pomerado:section core.incident-kinds -->

Unclear means possible. `websiteEffect: may_have_dispatched` makes that execution's
effect possible: reconcile current state before claiming success, and never repeat
a claimed example or an uncertain write blindly: in a write session or a maintenance
repair, read back whether the write happened first, and do the write only if it did not.
`hostBug: true` marks a suspected Pomerado defect, which the host has reported. On a
`dialog`, report it in your diagnostics and do not work around it. On an `observation_gap`
or `capture_unavailable`, note it in `finish_build` coverage and keep building. A gap never
stops a read. A write the gap covers has an unknown outcome, so never repeat it without the
read-back above.
<!-- pomerado:section core.standalone-completion:start

## Standalone execution and completion

Use the ordinary `defineOperation` API and existing Kernel-shaped browser calls above. `liveBrowser` is native Playwright and `pureFiles` is local computation. The host retains Guardian review, caller authority, source reads, questions, deadline/cleanup and no-replay rules. It offers no browser replacement or captured replay facility. An invalidated native executor ends this attempt; never use a new browser to repeat an uncertain effect.

Declare explicit input and output schemas, concrete types and bounds for each supported field. A detail read verifies the requested record identity and final page state.

`finish_build` returns the current integration files and schemas after shared checks. A read needs a successful example using supplied values. A write needs its original confirming act receipt and current source; compose it without running it again. Return the task result and honest evidence, not unsupported success claims.

Only the host asks for website credentials and only during `authenticate`. Give it the observed field selectors, slots, allowed identifier kinds, format and submit. No generated source receives the raw password; follow the same destination, stale field/focus, no-readback and code-handle rules as hosted execution. Correct a refused binding by reading the current screen. A rejected credential needs caller correction; do not resubmit it.

pomerado:section core.standalone-completion:end -->
