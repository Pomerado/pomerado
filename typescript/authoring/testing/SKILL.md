---
name: testing
description: Design and run combined live test cases for a read. A read signed out runs a wide, varied first batch of about 10 to 20; a signed-in read runs four inputs at most. A write skips this skill and proves its tool with one run.
---

# Test a read with combined live cases

This skill is for reads. A write does the original task: it proves its tool with its act session
(writes skill), designs no tests, runs no live test and builds no offline test suite<!-- pomerado:section testing.write-http-check -->. It still checks its
composed script's read-back and comparison offline over what the session read (writes skill),
and before its session it rehearses the steps ahead of its first save, read-only, on varied
samples it finds as below (writes skill, "Before the session").
As the one exception, a write whose build runs in test mode, because its caller confirmed the
site account is a test account, prefers one no-match case in `test/cases.json` when it takes an
item's id, key or URL: a made-up value in the site's own format that the site has no record of,
expecting `invalid_input`, with `purpose` naming the capture of the site's not-found page. A host
that runs it does so on the composed script with every commit mark settled, so it stops before
any save; other hosts ignore it. A
read proves its operation with its example, run again after each fix as the core skill says, then tests what the example did not
exercise with live cases, each designed to cover as much as it can. A read signed out runs a
wide, varied first batch (below). A signed-in read runs at most four distinct inputs beyond its example
(Signed-in reads, below). Report what
no run exercised as untested in `coverage`. The scope follows what the tool is now: a read that
becomes a write mid-build, a repair included, stops testing from then on; a read that signs in
mid-build keeps to the signed-in bound from then on, and only cases run signed in count for it;
and a repair that rebuilds a signed-in tool or a write as a read signed out tests it as one.

Use execute with purpose=test, target, relative entrypoint/test file, fixtureRefs,
caseFilter, maxWorkers and timeoutSeconds. Fixtures are host-authorized immutable
inputs. Offline cases may use isolated workers; a live test is one read-only flow. It starts
like the example, from a reset page (`AGENTS.md`, "Reads, writes and examples").
A read proves its operation with purpose=example and iterates from that start; running the
example or a live test again after a fix is normal, but keep rounds few: fix everything a run
shows before you run again (Run and fix the cases, below).

## The combined case

Optional inputs the example left unset are where tools ship broken: a filter the site ignores, a
value read from the wrong field, an input the code drops. One well-designed case finds all three.
Design it as soon as you know the page and its inputs, and run it once the example passes:

- Set every optional input and filter the example left unset, together, in one case. Take each
  value from what the site shows: an option in the page's own picker or filter panel, or a value
  in the example's own output rows. Choose each value so it excludes something: at least one row
  the example returned, or the site shows unfiltered, fails it, while some rows still pass every
  filter. A status that only some of those rows have, a date range that leaves out one row's
  date, a price ceiling below one row's price and above another's, a category the page lists
  beside others. A value every example row already satisfies proves nothing: a tool that ignores
  that filter passes anyway. Never a person's or account's name, number, code or email, or a private record's, such
  as an order number, which Guardian refuses as a private identifier: list such a filter under `notTested`
  unless the caller's own input supplied its value.
- Expect `result`, and say in `purpose`, for each input, the row field that shows it applied and
  an example row it excludes. After it runs, read its full output (`live_tests` action `plan`,
  naming the case, then the file a large output's digest names) and check that every returned row satisfies every input it set, such as each
  row's status the one asked for, each date inside the range and each price under the ceiling;
  that the rows it excludes are absent, so the rows differ from the example's; and that the tool
  read each input back as the site applied it. When the tool takes a date range, one case starts
  and ends the range on days the site shows data for, and checks that the earliest and latest
  returned days equal its bounds. A row that breaks a filter, or a result no different from the example's,
  is a bug in the tool: fix the code, never the case.
- When the tool returns a list and the example did not run page two, set `next_page: true` on
  this case, so it runs page two through the cursor page one returned, under the same filters.
  Check that page two holds rows page one did not and that they still satisfy every filter. The
  host fails a page two whose rows were all on page one already.
- Add a second case only for inputs that cannot be satisfied together: options of one control
  that exclude each other, filters that together leave no rows, or an input that opens a page
  with a different structure (other fields or sections). Never one case per input.
- When the tool stops on a notice or wall it knows by words and an input is free text, choose a
  value whose ordinary results hold those words, and expect `result`. Pair it in offline tests
  with a few differently worded headings or alerts for the real notice, which must still stop.
- List anything the combined cases did not set under `notTested`, with why, and in `coverage`.

## Signed-in reads

Where the host runs no signed-in live tests, `live_tests` answers `unavailable` and the example
alone proves a signed-in read's tool. Otherwise a signed-in read runs at most four distinct
inputs in a build or repair, beyond its example, each chosen for high value and broad coverage:
its combined case first, the second case above where it needs one, and one no-match case,
preferably a made-up key for an input that takes a record's own id, key or URL, else a query or
filter the site has no results for, as a read signed out runs it (below). The host enforces
it: a batch or `testInput` that would add a fifth input is refused as `limit` and runs nothing.
Running an input that already ran again, after a fix or on `src/tool-http.mjs`, is free, so
merge inputs into those cases rather than adding a case, and run every case you ran on
`src/tool.mjs` on `src/tool-http.mjs` too. The host runs them on the build's
own signed-in browser, one at a time and warm, never on a new browser. Each case stays a read
under the signed-in session rules that already apply to the example: it saves no record, view or
setting, and a filter the site saves with a view or setting goes through the page's own row query
or is restored in the same step, as the workspace guide says. Design no example run cold, no
second no-results case and no edge cases.<!-- pomerado:section testing.signed-in-http --> Publication review reads
the host's record of the cases you ran signed in, judges a failing case as a bug, and treats
what you did not test as disclosure, not a gap. Then go on at "Run and fix the cases", below.

## Find varied samples

The example is one sample. Callers send others, and the inputs that break a tool are the ones
that differ from the example in ways it never showed: another page template, a feature turned
off, a record ten times larger. Before you design a read signed out's first batch, find several
other real, public samples of what the tool's main input picks, such as other stores, listings,
items or a platform's other tenants, and see how they differ from the example:

- Find them as a visitor would: through the site's own search, directory, store locator,
  category or brand listings, its sitemap (`/sitemap.xml`, often named in `/robots.txt`), or the
  links on the example's own pages. Take them from several listings, regions or categories, not
  the first rows of one list. On a platform that hosts many tenants, take tenants its own
  directory, search or links list, including some in other countries when it serves them.
- Open about five to eight of them cheaply, read-only: the page's embedded data or the data
  request the page sends, rather than every step of the page, where that shows enough. Compare
  their pages and data with the example's, and name each way they differ. Look for:
  - another page template, theme or version, whose data sits elsewhere or has other fields;
  - a feature turned off, such as no pickup or delivery, online ordering paused or nothing for
    sale, and a closed, sold-out, empty or not yet open record;
  - a page that now redirects to another host or path while the site's own data still answers;
  - a much larger record, such as hundreds of items, many pages or deep option trees;
  - another country, currency, language, or address, date or number format;
  - another URL shape the site's own links use for the same record, such as a locale prefix,
    a short link or another host of the site, including another domain the same business or
    platform serves it from, such as a storefront, short-link or regional domain its own pages,
    redirects or sitemap name;
  - names with punctuation, accents or other scripts, and fields the site leaves blank.
- Choose the batch's samples so that each difference you found has a case, then add samples
  from other listings or regions. Cases that all share the example's template, region and
  state test one sample many times. For a tool whose input picks a record, store or tenant,
  aim for at least five distinct ones beyond the example in the first batch, each case's
  `purpose` naming the difference it covers.
- Treat each variant as a valid input: return what that record offers and say what it lacks,
  such as a menu marked as not taking pickup orders, rather than failing; refuse only what the
  site itself refuses.
- A large record also tests the site's limits. Run it once, at the pace the site's own pages
  use, never in a burst that could get the build's address rate limited, and prefer one
  request for many items where the site's own pages send one.
- List under `notTested` each difference you saw but could not test, with why.

When the main input is free text, such as a search query, its samples are unlike queries: a
broad one, a narrow one, an identifier, one with several constraints and one that lands on a
chooser or other in-between page (search skill, "Find the filters"). Explore them before you
settle the input schema, not only in the batch.

Use only records the site lists publicly to any visitor, never a person's or an account's
(below). A few minutes of looking is enough; never let the search for samples stop the build.

In a repair or a requested change, the failure shows a sample the tool did not handle. Find
another public sample with the same trait, never the caller's own input, and keep a case on it,
so the tool is tested on that trait from then on. A host that keeps a tool's passing cases runs
them again in its later repairs, so the tool's tests grow with each failure it meets.

## A read signed out: a wide first batch

Where the host offers `live_tests`, the host runs a read signed out's cases for you in
parallel. Testing is your job, not the caller's: never wait to be told to try another record, retailer or value.

Design the tests yourself. You saw the site: its controls, the values it offers and the ways its
pages differ. Choose the cases that would show the tool works for callers other than this one,
not mechanical variations of the example's input. Start as soon as you know the page and its
inputs, and refine the cases once the example passes; run no batch before then. Make the first
batch wide and varied, about 10 to 20 cases. Test rounds are few, and a narrow batch shows
problems one at a time, such as a format, then a closed record, then another layout, each costing
a fix and a full rerun. The host runs a batch on several browsers at once, so more cases cost
little time. Root some cases in the inputs and some in your own code, as below. Start with:
- the combined case above, with page two in it, and its second case where needed;
- the example's own input once more, which a host with several browsers runs cold, first on a
  new browser with an empty profile: the proof that the tool works for a caller the site
  remembers nothing about, with no location, store or filter left from your exploration;
- when the example runs in place of a caller's input the tool refused, that input, expecting
  `invalid_input`;
- each of the caller's `otherExampleInputs`, expecting what the site gives it, or
  `invalid_input` for one the site refuses. A signed-in read's distinct inputs take them first;
- When a read takes a lookup input that can match nothing, put one no-match case in the first
  plan. Use an input the schema accepts and the site does not match (a made-up record key in the
  site's own format is fine). Skip a person's or account's name, number or code. Observe the
  site's settled answer to that exact input or its own refusal at the field before choosing an
  expectation. An unchanged default view, an unfinished load or a block proves nothing.
  Name the supporting capture in the case's `purpose` when the host retains one. If evidence
  the review requires is unavailable, disclose the gap rather than claiming proof.
  Expect `empty` for an empty result list, including when the site reports zero, or
  `invalid_input` when the tool refuses with the field named. For a read without a primary
  result list, use `expect: result` with `noMatch: true` if the answer is a count or total
  of 0 or the not-found marker declared in the output schema.
  If the site returns other items for that list lookup without a no-match signal, test the
  observed fallback as `result` and disclose that the site showed no no-match state, not that
  it proved absence. Set `noMatch: true` for that fallback only if the host's publication
  rules explicitly accept it. Use a lookup distinct from the example and every matching
  case (changing only paging does not count). Keep a corrected query labeled `query_corrected`
  and an unapplied location labeled as unapplied; neither proves the requested search had no
  matches.
  Follow the host's per-version test requirements on current source, within the existing case
  budget and session rules. When no lookup applies or the host cannot run the case, do not
  invent a case, a new session or proof.

Then cover each item below, in its own case or merged into one above where they fit together, or
say under `notTested` why it does not apply to this tool:
- each kind of query the request or the tool's description names, such as a search by name, by
  category or by identifier: a search by the exact name or code of something the site lists
  publicly, such as a product, a place or a book's ISBN, finds that item;
- many results with the next page, and a query with a single result;
- a closed, sold-out or unavailable record, returned as such, never as available or with a quote
  or total to act on, when the site readily offers one that a quick search or browse finds. If
  none turns up reasonably, drop this case and say why under `notTested`; never keep hunting for one, and never let its absence stop the build;
- a boundary value: the earliest or latest date the site offers, or the lowest or highest count
  or price it takes;
- a value other than the default for each control;
- the varied samples you chose (Find varied samples, above): other stores, sellers, regions or
  tenants that differ from the example, each such case setting as many inputs as still return
  rows;
- for a free-text input, a value the example used written another way, such as in other case or
  with other spacing, punctuation, accents or another language's characters;
- for a details or lookup tool, several records that differ in kind and layout, not variants of
  the example: a single option, grouped options, a multi-item page, a document or order page of
  another kind;
- for other reads, another route or date range; a location or other tailoring input the site
  won't apply (`result`, with the applied value beside the requested one and the site's message,
  never presented as the requested one's results; `error` when the registered source throws
  `InputNotApplied` for it); an option the page lists but greys out, such
  as a sold-out size, which a read returns as unavailable data.

Find each value on the site, in a listing or picker you opened; never invent it. Then read your
own script and add a case for each branch no case above runs, so every branch runs at least once.
A branch is a path the code takes only sometimes: a fallback when the first selector or request
finds nothing, an optional dialog or banner it closes, a field it reads only on some pages, a
retry. A script that reads a sale price when a sale badge shows, and the regular price otherwise,
needs one case with each. Name the branch in the case's `purpose`.

For read outputs with non-essential identity or metadata fields, choose a source record where
one is absent or blank, including whitespace-only text, and include it in the existing cases.
Follow the core skill's Output fields rule: keep that field nullable and check that absence or
a blank returns null beside the other results, rather than a failure or an invented value.
If no such record is found within the testing limits, disclose the gap as untested; a failed
read or loading page is not evidence of absence.

A blank or over-long value of a free-text input needs no live case: the input schema refuses it
before the site is touched, so bound every free-text input there, non-empty and with a
`maxLength` no longer than the site's own field takes (core skill; an input whose one value fills
every box the caller didn't answer takes no one box's limit and fills only the boxes it fits), and
publication reads that schema. So does a value
outside an enum input. An input that takes the site's URLs is the exception: keep one case
with a URL on a host that is none of the site's, expecting `invalid_input`, even when the
schema's host pattern refuses it. A later change that accepts more of the site's hosts widens
that pattern, and then only a kept case shows the tool still refuses every other host. An
input that takes more than one domain, such as another domain the same business or platform
serves it from, keeps such a case for each: a look-alike of it, such as the name with one letter
swapped or the domain as a subdomain of an unrelated host, expecting `invalid_input`.
An input whose choices come from the site, such as a store, region or filter value the schema
takes as a string, answers a made-up value the site does not offer within seconds, with
`invalid_input` listing the choices offered, never a wait for that value, a timeout or another
value picked (caller-input skill, "Choices the site offers"). Such a case can be the made-up
value of the no-results case. An input is covered by a
case that uses it, or changes it from its default: its other values, such as each order a sort
offers, need no case or `notTested` entry of their own unless one opens a page with a different
structure (other fields or sections), never one that only reorders or filters the same rows.
Whatever you saw this site could break on while exploring, such as a panel that loads late, a
pop-up, a layout that changes with the number of results or a value written differently on
another page, belongs in the cases above.

An optional screen, such as a promotion, an offer, a survey or a consent banner, opens wherever the
site decides: at any step, in any order, on any call, so a later run meets it at a step other than
the one where you did. Give each screen in the `optionalScreens` set a case whose run meets it, and
name in its `purpose` the step where it opened. Then read the script: every call that runs a step
where a screen could open lists it in its set, and no step checks for it, waits for it or expects
it at one point. When a run meets a screen at another step than the session did, or one the set
lacks, add it to the set of every call that could meet it, never a check at that step. When the
run's `waitReport()` shows a declared screen kept or refused, its `reason` says why, such as a
control name that does not decline or a recognizer that matched two screens: fix the recognizer
or the control, never the check.

Write them in `test/cases.json`, as in these four of a first batch:

```json
{
  "cases": [
    { "id": "every-filter", "purpose": "Sort, the in-stock switch and the Lamps category the example left unset, from the filter drawer's options: every row is in stock and in Lamps, prices ascend, and page two continues under the same filters.", "input": { "query": "desk lamp", "sort": "price_low", "in_stock": true, "category": "Lamps" }, "expect": "result", "next_page": true },
    { "id": "example-again", "purpose": "The example's input on a new browser, cold.", "input": { "query": "desk lamp" }, "expect": "result" },
    { "id": "second-store", "purpose": "Another store from the store picker; its results page has no pickup column.", "input": { "query": "desk lamp", "store": "Mill Street", "in_stock": true }, "expect": "result" },
    { "id": "nothing", "purpose": "A made-up query no product matches returns an empty list.", "input": { "query": "qzvx lamp" }, "expect": "empty" }
  ],
  "notTested": [
    { "what": "A location the site cannot apply", "reason": "The site ships one catalog everywhere and has no location control." }
  ]
}
```

`purpose` says in a sentence what the case establishes. `country`, the two-letter ISO code of
the country a case's place, region or storefront is in, when the request, its examples or the
case's input names one, lets the host run the case from there. `expect` is `result`, `empty`,
`invalid_input` or `error`: a loud refusal the tool throws on purpose, `InputNotApplied`; any
other throw is a bug and fails the case. Expect `empty`, `invalid_input` or `error` only for an
input the site really has no results for, does not offer or cannot apply, or `invalid_input` for
one that matches several of the site's options equally where the tool refuses with them as
`available` for the caller to choose one (core skill), naming in `purpose` the capture of the
site's own list of them; a value the input schema refuses, such as a blank or over-long one, needs
no case, since the schema bound is its test, except an off-site URL on a URL input (above). An
input that tailors the answer and that the site won't apply expects `result`, labeled with the
applied value, or `error` when the registered source throws `InputNotApplied` for it. Apart from a made-up value in the no-results
case, use real values the site offers, which you saw while
exploring: listed options, places, dates, counts, records and retailers the site lists. Never use
a person's or account's name, number or code, or a private record's, such as an order number,
and never the caller's own values beyond
the caller's inputs and the example's. List under `notTested` anything the tool claims that you chose not to test,
with why. A choice the request, the caller or the owner declined is not part of the tool (core
skill), so it is never tested.

A read that returns one record with a side list prefers `resultsList: null` in `test/cases.json`,
so the host judges each case by the record's values, not by that list. A list read whose output
holds more than one list prefers `resultsList` naming its results list.

## Run and fix the cases

Run them with `live_tests` action `run` (`cases` null runs them all). One
Guardian review covers the batch; each case starts like the example, on a page reset to the
site origin that keeps its browser's site data, in parallel browsers where the host has them
(a signed-in read's on its own browser).
Each result says whether the case ran `cold`, first on a new browser with an empty profile, or
`warm`, on a browser that kept what earlier steps left. A case that passes warm and fails cold
relies on something the site remembered: set that value from the input. A case that is blocked
or challenged warm while the same input passes cold is the reverse: the site scores the cookies
the browser built up, often by how much it sent in the last minutes, and the build's own requests
spent them. Change no code for it: ask for a new browser where the host offers one, run those
cases again on it, and say in coverage what happened and that runs should start without the
site's cookies, since the tool must work from a browser with none of them. When most of a batch's
cases fail at the same step before the part they test, such as setting a location, address or
store, or a pop-up or banner covering a control, fix that step first and run only
`example-again`, which a host with several browsers still runs cold, until it
passes, before the whole batch again. A pop-up
or banner that shows only on some visits is declared in the call's `optionalScreens` set, closed
whenever it shows, never waited for (forms skill). You get every result: its status, what it returned, and a failure's
error with the source line that threw. Name cases in action `plan` to read their outputs (a large one comes
as a digest naming the file that holds it), and check what they mean, not just pass or fail: every item matches the filters, the order follows
the sort, the applied location is the one asked for or labeled as another, page 2 differs from
page 1. A failing case is a bug in the tool: fix the code at that line. Never drop the input,
narrow the schema except where the site itself bounds the value, or change a case's expectation
to match what it returned to make it pass; fix the code. The one exception is a case that
expected an answer the site itself does not give for that input. Confirm the site's own answer in
a capture of the site's own controls or a URL they produce, never a challenge, sign-in, blocked or
loading page: for `empty`, a page that reads back the input as the site applied it and shows the
site's no-results state; for `result`, such a page listing the site's own results for it, such as
near matches for a query nothing matches exactly; for `invalid_input` or `error`, the site's own
form refusing that input, with its own validation message or, where the captures hold the site's
responses, a 400, 413, 414 or 422 response to the request its form sent, or, for `invalid_input`
on a value that matches several of the site's options equally, the site's own list of them. A
refusal of the request
your tool made proves nothing, since that request can be wrong, and neither does a 401, 403, 404,
405, 429 or 5xx. Then change the expectation to what the site shows, and name that capture in the
case's `purpose` and in `coverage`; review accepts the change only against it. Name a capture by
its exact path, a snapshot listed in `captures/index.json` or
`captures/results/<executionId>.json`, not by an execution ID alone: a later look can drop an
earlier snapshot from the index, while its file stays readable by path. Prefer the snapshot that
shows the site's own controls applying the input. Where the site
itself bounds a value, such as its own field's maximum length, put that bound in the input schema
rather than a case. Before you run again,
fix everything the batch revealed: read every failure and every output, and batch as many fixes
as you can into one edit rather than one fix per run. Then rerun the failing cases and every case
the fixes can touch, all of them together in one batch named in `cases`, in the same round on
each version you ship whose source the fixes changed; a version you stopped fixing and will not
ship needs none. Each batch waits on its slowest case and its own review, so aim for few
rounds; the cases that passed run again once after your last edit. A
run that returns partly filled results, or passes only when run again with no block or challenge
in the batch it failed in, is missing a wait for content: fix the wait, not the retry, then run that input again a few times. When a case times out
twice at the same step of the tool, and no block or challenge caused it, prefer changing the
approach over running it again.

A filter or sort case that fails because the results lost the choice is often order or waiting,
not the control. When setting one control reloads the list, such as a location or store, set it
before the filters and sorts its reload would drop, and after each reload wait for it to finish,
the row identifiers or the results header changed and then settled, never for every card's value
to hold (search skill).

A case that keeps failing at the same control after two fixes is usually a custom widget, not a
missing wait: a styled checkbox or option whose click does not change its state, a drawer that
hydrates late, or a list that reloads and drops the choice. Stop reworking the click. Look at
what the site did when that control did apply, in a probe or the captures where the host keeps
them. When the results URL then carries the choice, apply it through that URL (`AGENTS.md`,
"Work through the page's own controls").<!-- pomerado:section testing.data-request-filter --> Either way, read the input back
from the site's committed state or the answer.

After the example passes, read its returned fields once at the answer and again about 10 s later
on the same page; a field that changed is filled late, so wait for it in source or describe it as
live, such as a countdown. A run that sits idle after its answer showed, or opens controls its
input did not use, works for more than it returns: trim it. Where a run's result reports timing
for each step, read it, and prefer to remove waits and round trips the answer does not need, such as a
wait on a page no step changed or a probe repeated on every poll, never one the answer needs.
A slow tool still publishes. Read every string in each result.
After each run with output the host reports output checks: values that hold code, styles, markup
or template leftovers, text read collapsed or cut short, a whole card's text, repeated entries or
records, and fields that never vary or are always empty. Check each against the page: fix a wrong
value at the read in source, never by cleaning the string afterwards; a correct value needs no
change (publication skill). Set each `include` value the tool offers in the combined case or
another live run. A tool that returns a list runs page two live with the cursor page one
returned (pagination skill).

Results count only for the version, the source and the case as they ran: an edit makes them stale.
After an edit, rerun only the cases it can affect, never the whole suite after each small change.
Finish in this order: make your last edit, run every case once more (`cases` null) on each
version you ship, run the example last, compare its first record with the page field by field,
then call `finish_build`. Publication review reads the
host's record of your cases (`publication/tests.json`), not your account of them, and judges
them against what the tool claims: a failing case, or, for a read signed out, a claim no passing
case tests while time remained, holds publication back.
Publication review starts only when at least 70% of the cases you ran on the code you publish pass. Inconclusive results count neither way.
Deleting or changing a case after it failed keeps its last result in the record as retired,
counting neither way once no case runs that input with that expectation (`testRetired`). A
failure that passes when run again on the same code is kept as flaky and counts, unless the site
blocked or challenged a browser in its batch (siteBlocked), which counts neither way. A rerun on
the same code that the site blocked or challenged leaves the case inconclusive; any other
inconclusive rerun, such as a host fault, leaves the failure as the case's result. Any other retired failure stops counting only on what the host can check: a case that passes the
same input after you change the code, with a result the old case's own expectation accepts
(`excusedBy`; an `InvalidInput` refusal satisfies `error`), or an input schema bound on a value
the input supplied (`outsideSchema`), which publication checks against the site's own field; a
field the schema newly requires never counts. Rebuilding a case under a new id with the same input
and expectation clears nothing and adds another retired failure each time. The record's `clearedBy` says what can
clear each failure that still counts. When `live_tests` answers `no_time`, run the example last and publish; the record says time
ran out. If publication review then denies for a failure only a new batch could clear, and no batch is left, prefer
`report_blocked` with reason `host_refused`, naming the refused live tests and the finding.

When the host offers no `live_tests`, a read runs its cases one input at a time instead: execute
purpose `test`, target `liveBrowser`, with `testInput`, the tool's input as JSON text; the host
may limit how many. A signed-in read's inputs there count toward the same four.<!-- pomerado:section testing.http-cases -->

The example uses the caller's input, or your `exampleInput` when that input is empty or, once the
tool refused the caller's input with `InvalidInput`, in its place (`AGENTS.md`, "Reads, writes and
examples"), and offline tests always use the caller's input. If a test shows the schema must widen, widen it in source;
publication reads the schemas from current source, and only a changed flow needs a fresh example
(publication skill).<!-- pomerado:section testing.offline-fixtures -->

- pureFiles: parsers/calculation with ordinary files and meaningful assertions.<!-- pomerado:section testing.saved-targets -->
- liveBrowser: authorized fresh observation for real-site behavior. Optional read
  smoke checks do not grant purchases, cart additions beyond a read's own guest cart, uploads, holds or
  autosave.

Choose cases that catch actual risk: applied filters, IDs, units, authoritative empty
versus absent/loading data, partial coverage, schema failures, variants and changed
terms. Avoid assertions that merely
copy implementation expressions.
Report actual passed/failed/skipped/unsupported counts and missing evidence; an
all-skipped suite proves nothing. Never fabricate absent response bodies or assets.

The platform supplies compilation and runners. If a requested runner/fixture mode
is unavailable, report unsupported and preserve the exact gap. Do not install an
alternate network-enabled runner or silently call production from an offline test.

<!-- pomerado:section testing.capture-evidence --><!-- pomerado:section testing.later-cases -->
