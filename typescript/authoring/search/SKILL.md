---
name: search
description: Read before settling a search or listing tool's inputs: the site's own filters, sort and location, applied and read back, and honest empty results.
---

# Build a search from the site's own controls

A search or listing tool returns what the site shows for the caller's query and filters. Every
input changes what the site does on that run, and every value it returns comes from that run's
results. "The tool throws" below means the published tool's code throws at run time, so that run
fails or reports a bad input; it never means ending the build.

## Find the filters

One query shows one page. Before you settle the input schema or ask a design question, run
several unlike queries: a broad one, a narrow one, an identifier such as a part number or code,
one with several constraints at once, and one that lands on a chooser or other in-between page,
such as a list of subcategories to pick from, instead of results. Name each input for the kind
of thing the site lets a caller narrow by, such as a `subcategory` or a `region`, never for the
one value a sample query showed in it.

On each results page, read every control that narrows, orders or configures them: the filter panel, chips, the sort menu, range sliders
and boxes, toggles, and every group that is collapsed, scrolled out of view or behind an "All
filters", "More" or "Show all" button (core skill, the input schema). Make every
control that narrows, orders or configures the results an optional input wired to its control,
such as cabin class (economy or first) on a flight search, even one the request never names and
whether or not you ask about it, since callers of the tool can set it; ask about one only as
`AGENTS.md` ("Try hard, then ask") allows, and left unset it keeps the page's default. A filter
the site turns on by default is such a control too: an optional input defaulting to the site's
setting, never a setting the tool fixes on its own. Leave out
only controls unrelated to the purpose, which change neither which results come back nor their
order, such as a layout or language switch. A safety default (core skill, "Safety defaults") is not
an input either, and the tool turns it off. Nor is a filter, sort or location the request, the caller or
the owner declined: it is never an input for any caller (core skill). This survey is build
work. The published tool does not repeat it: on each run it opens only the groups the caller's
inputs use (see "Apply and read back").

- Take each input's choices from the site. When it offers the same choices for every query, the
  enum lists all of them as the page shows them. When they depend on the query but always come
  from one set the site defines that you can read whole, the enum lists that set and the run
  still matches the value against this search's page. Otherwise, such as for sizes or brands,
  take a string and match it against the choices this search's page offers.
- Filters and sort are choices: set them as "Configure, then read" in the core skill says, and
  read the results last. Match a caller's value against the choices the group offers on this
  search's page as "Choices the site offers" in the caller-input skill says. A broader choice
  such as "Show all" that covers a value the list lacks may stand in for it: return the rows the
  site gives, saying so in the description. A control the site has but the tool could not find,
  open or operate makes it throw `OperationFailure`.
- A price or other numeric range is a number, never a label to match: a slider's labels and
  steps often change with the result set. Set the caller's exact number wherever the site takes
  one, even only in the URL or data request it uses for the range. Where it takes only steps, set
  the nearest step past the caller's bound (up for a maximum, down for a minimum, or none when no
  step lies past it) and drop the rows past the caller's number, with `total_results` null since
  the site's count includes them; only where the rows don't show that number, set the nearest
  step inside the bound instead, or return no results and say why when none is. Read the applied
  bound back (core skill, "Configure, then read") and return the bound the results meet beside
  them; when it is narrower than the caller's, return both and say the results are a subset.
  For a range slider, prefer setting its value in one move and waiting once for the results, not
  after each step.
- A filter group the page disables for this result set, such as a price filter when only one
  result shows, is part of the answer: check that a group is enabled before opening it, never
  wait on a disabled one, and return the results with that filter reported as not offered.
- Never set a filter or sort in code, even one the request names: each is an input, and a
  declined one (above) is neither set nor an input. When the site offers a sort, it is an
  optional input listing every order the site offers. A page size visitors cannot change is the
  site's; state it in the description.

## Apply and read back

On every run, set each input the site has a control for through that control, or through the URL
or data request the site itself uses for it when the control is unreliable (testing skill), never
by filtering the returned rows except for a number range, as "Find the filters" says, then read it back from the site's committed state: the
applied-filter chips, the selected sort, an option the site shows selected, or the results header.
A URL naming the input does not show it applied. When a filter did not apply, the tool throws
`InputNotApplied` naming it (caller-input skill), so the run fails; it never returns
unfiltered results as filtered.<!-- pomerado:section search.http-read-back -->

When setting one control reloads the result list, order matters: set that control, commonly a
location or store, before the filters and sorts its reload would drop. Open only the groups the
caller's inputs use. For a control inside a drawer or collapsed group, open the group first and
wait for its panel to show and any loading overlay to clear; click the visible label or option,
never a hidden input; when choosing reloads or navigates the results, wait for that reload to
finish: the row identifiers or the results header changed and then settled (`waitForChange` on
them), never every card's value holding still, since values that load lazily may never settle.
Then read the choice back where the page shows it: an applied chip, the selected sort, the results
header, or the reopened panel when nothing else shows it. A follow-up choice that will reload the
results anyway can wait for that reload instead. Close a drawer or panel you opened with its own
close control or Escape, and check it closed. After the last step that changed the results, wait
for that change with `waitForChange`, then read the rows you return with `waitForRows`, which
passes at once on a settled page (core skill). Skip another `waitForChange` or settle when no step
changed the results since the last one.

When the tool sends the page's own data request (Answer quickly, below), each input that request
carries goes in it instead of through a control, and is read back from its answer, such as the
query, filters, sort and location the answer echoes as the site worked them out. The rules above
hold: an input the answer doesn't show applied throws `InputNotApplied`.

## Location

When the results, prices or availability depend on a location or store, offer it as an optional
input, a ZIP or postal code or a store as the site takes them, even when the request names
neither: it tailors the answer. Apply it, read it back and always return it, as `applied_store`
or `applied_zip`, the site's default included when the caller gave none, as the core skill's
input schema says ("Inputs that tailor the answer"). The stores the site offers for a location
are choices like any other (caller-input skill, "Choices the site offers"). Look up a value the
caller names as the core skill's input schema says.

## Results

Wait for the search's answer with `waitForOutcome` (core skill). Prefer naming its error, its
no-results message and its results over waiting for the results alone, and name results by the
page's most stable sign, such as the result count or heading for the query, over one layout's
classes. Read every field from the result's own record on each run: the page's structured
data when it has the same fields, otherwise the card (core skill). Quote a price for the
listing or selection that offers it. When the request doesn't choose among relevant
listings that show different prices, return the observed prices with their listing identities
and currency, not one unqualified price. Use a stable listing selection as an input when the
site supports it (caller-input skill). Ask only if the caller still needs one price and the
supplied inputs do not settle which listing.
Lean toward more information (core skill, output fields): return the facts each card shows
without a click that a caller
could reasonably use to choose among results, with full displayed values, and a maker or provider
line in its own field. Return only the site's results for these inputs, with
related or recommended items, the filters the site offers and each card's whole text only as
`include` sections (core skill, optional sections). Each field of a result other than its identity
is nullable (core skill, list items). A list of records whose fields are
user-defined, such as a CRM's or a table app's, follows the records skill for its output
instead: a small default keyed by field name, with every other field through its inputs. Read
the results once the rows you return
have their key fields, filled in and holding still (`waitForRows`). When the site marks results
as suggestions rather than matches, such as "no exact matches, showing similar items", return
that. A search the site answers with another page in place of its results, such as a category
or brand page, lists that page's products as the results, with that page's name as
`applied_query` and `query_corrected` true (below). A search the site answers with a page that
offers only choices instead of products, such as subcategories, follows "Choices the site
offers" in the caller-input skill: choices that are parts of what was searched return the
results of every one, through the site's own view of all of them when it has one, never by
picking one, and name the choices covered; more than the run can cover return what was covered
as partial results (core skill). Choices that are different meanings of the query are
alternatives, refused with them as `available`. A category page that lists products beside its
subcategories returns its products. Keep the matches apart
from related items, recommendations and sponsored carousels, and mark a card that stands for
a group of variants, such as "6 flavors" or "3 colors", as the core skill's "Results, related
records and groups" says. Check that the
page's echo of the query, such as a results heading, matches it with
`sameText(echo, query, { query: true })` from `pomerado/runtime`, except a query the site
corrected or rewrote (below). A search
that applied every input and got the site's authoritative no-results answer for that search
returns an empty list, never an error, unless other evidence contradicts it. For a lookup,
return `not_found` only after a complete search of what was asked. If the listing searched
for that lookup is partial, follow the site's in-scope continuation or use its exact lookup
when available. If the run cannot verify the rest within its permissions and limits, follow
the core skill's partial-results rule within the published output contract: keep verified
results and list unresolved keys under `missing` where supported, otherwise report an
`OperationFailure` naming what could not be verified, not `not_found`. Do not expand a
caller-selected scope or fetch more pages just to return a requested page or an already
verified match. A caller's place or name the site
didn't recognize is not that: look it up through the site's suggestions as the core skill's input
schema says, returning the option it used, or refuse with its suggestions as `available`, never
an empty list that doesn't say why. The site's own error page or error
banner, or an error status or error body from any data
request the page depends on, is a failure: throw `OperationFailure` naming what the site showed,
never an empty list or a success built from it. When such a reply is itself the site's
authoritative no-results message for that search, or the page answers it with that message,
as some store finders do for a 404, or with a refusal of the caller's value (caller-input
skill), that answer stands. An
empty answer that other evidence on the same page
contradicts for the same inputs is a failure too: throw `OperationFailure` naming what that
evidence shows.

Retail and grocery grids often interleave sponsored copies of their organic results and put
promoted carousels above or inside the grid (core skill, "Results, related records and
groups"). Return each item once, keyed by its own ID (pagination skill). Before the first example, list the grid's item
IDs for a typical query, and check that no ID repeats and that the first rows match the query.
Read the query the site applied from the page's embedded state, such as its search data, rather
than from a selector scoped to one container, which another layout of the results page breaks.
When the site corrected or rewrote the caller's query, such as fixing its spelling, its echo
or search box shows the query it searched: return the site's results and say so, never silently
and never as `InputNotApplied`, with that query as `applied_query` and a `query_corrected`
boolean; when the site only fixed its spelling,
a tool that ranks the results ranks them against that query as well as the caller's. The same
holds for the query an HTTP version's answer echoes. An echo that passes the `sameText` check
above, with nothing on the page saying the site searched another query, is the caller's query,
with `query_corrected` false.

## Answer quickly

A search should answer in seconds. Every click and wait runs on every call, so a run does only
what its inputs need.

Try the fast path first. While exploring, check whether the page's own data request or embedded
data carries the result fields. When the page's data request does, the default design is: open the
site's page once, then send that request from the page (`page.evaluate(() => fetch(...))`) with
the caller's values, built the way the page builds it, and read the results and each input's
applied value back from its answer. A request sent from a page that has already loaded often
answers in well under a second, where filling the form and waiting for the results takes many
seconds. Use the page's controls only for an input the request can't carry, such as a value the
site resolves only through a control on the page, and then catch the page's own answer in the same
call as the step that sends it (`Promise.all([page.waitForResponse(...), button.click()])`, core
skill). Take a value the page makes itself, such as a CSRF token, a session or nonce value, a
challenge result or a signed parameter, only from the page's own state or its own earlier requests
in this call; never invent, replay or synthesize one. When the request can't be built from what the
page produced for this call, or the site answers with a challenge, a block or a refusal, fall back
to the page's controls for that call. Prefer the data request over a results URL that encodes the
caller's values: such a URL breaks whenever the site changes its encoding, while the request names
or places each value the way the build saw the page send it. Read rendered rows only when neither a
data request nor embedded data carries the result fields. Send the data request once per call, never
several at once to the same endpoint: a site may throttle a browser that sends a burst.

- The main path visits only the controls an input sets: a filter, sort, quick switch or other
  optional control the caller left unset is never opened, clicked or waited on, so a run with
  every optional input unset touches none of them. Read its applied state from the page's data
  or results where they show it; otherwise return it null with the reason in the description. A
  search never opens a control to read it. Always return
  `applied_filters`: the groups the tool set, as the page reads them back.
- Return the site's offered filter groups, in a field such as `available_filters`, only with
  `include: ["filters"]` (core skill, optional sections). When the page already shows the groups without a click,
  the tool may return those, and says they are the visible ones.
- Skip a step whose result the page already shows, such as a location, store or sort that is
  already the caller's, and the change wait that would follow it (core skill).
- Fetch a per-result extra the cards lack, such as availability, in one batched request when the
  site offers one, never one request per result.
- Reach the results by the data request above when one carries them, otherwise by the route the
  build proved (`AGENTS.md`, "Work through the page's own controls"), falling back to the search
  box once. `references/navigation.ts` shows the route and the fallback.
- How many results one call returns, and the way to the next page, follow the pagination skill.

## Pages

A search returns one page of results per call and a cursor to the next: read the pagination
skill before you settle the schema. The window is the first `limit` results in the site's
order, sponsored ones in place.

## Describe and test it

The description briefly states the design decisions, limits and interpretations a caller needs,
such as the site's default location, how many results one call returns and how the site pages. A
search sets every input you expose in at least one live run before publishing, as the testing
skill says, most of them together in one combined case, and also runs the path with every
optional input unset, which its example often already is; a signed-in one runs that combined case
and at most one more. A search signed out's cases also include one query the site answers with a
fallback or "no exact matches" view, whose expectation you write only after seeing what the site
shows for it. Give each input an
`examples` value the site offers for a typical query.
