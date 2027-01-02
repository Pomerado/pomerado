---
name: caller-input
description: Validate the caller's input, refuse a bad value or fail on one the page did not apply with the right error, and ask the run's caller mid-run for what only they know, such as a choice only the page offers or a code the site sends.
---

# Caller input

## Validate it, and fail with the right error

A published tool is an API: every caller reads its input schema and acts on its errors. Refuse a
bad value before the tool touches the site, and fail loudly whenever the run cannot return what
the caller asked for. Never return results computed without a value the caller supplied, except
an input that tailors the answer, which a read returns labeled with the value the site applied.

Apply each caller input the way the site applies it, and only that. Don't add your own
constraints between inputs, filter them, or swap in a value the caller didn't give; a write
follows the site's preselected substitute only when the caller's own task asks for whatever the
site ends up with (writes skill). For example, a store and a delivery ZIP that the site sets
separately are both applied as given, even when they're far apart.

1. Express in the input schema everything it can hold, so the host refuses a bad value before
   the script runs: each field's type, an enum of the site's full set of options when the
   options are fixed, a minimum and maximum for numbers, counts and lengths, a format such as a
   date-only `CalendarDate` or a pattern for a code, and which fields are required. A URL input
   accepts every link form the site itself uses for the same kind of page.
2. Check every rule the schema cannot hold before any site action, and throw
   `new errors.InvalidInput(message, { field })` at once, starting "Caller input error:" and
   naming the field and the rule. Such rules include:
   - an end date on or after its start date, and a check-out after its check-in;
   - a date the task rules out, such as a departure before today in its airport's time zone.
     A date is past when it is before today in the site's time zone; UTC's date can be a day
     ahead or behind. On a site with places in several time zones, use the place's zone, such
     as a restaurant's or a departure airport's, when the tool knows it before any site action,
     and otherwise refuse only a date that is past in every time zone, such as one before
     yesterday in UTC;
   - a count below one, or above the site's own limits, such as a party size or quantity the
     site caps, found while building and stated in the message;
   - inputs that exclude each other, such as a store and a ZIP code where the site takes one;
   - at least one of a set the tool needs one of, such as a record's number or its name.

   Prefer going on over refusing when an optional input the site doesn't take disagrees with
   another input, unless it sets a limit or a match the caller wants held, such as a maximum total
   or the expected recipient.

   When the refusal is obvious, start the message with "Caller input error:" so the caller gets
   it. It is obvious when the input alone breaks a rule of the task, as above, checked
   before any site action. It is also obvious when the page itself refuses the value in its own
   words, which the message quotes. It is also obvious when the form marks an upload required and
   the tool's input for that upload holds no file, checked before filling anything. Never use that
   start for a breakage, which goes to repair: a URL the tool built itself, a page whose layout or
   controls the tool no longer finds, or a lookup, slider or list that hadn't loaded. Nor when a
   suggestion list or picker offered nothing, or a write finds a day disabled without the page
   saying why. Prefer not starting a refusal of an ambiguous value with it (below).
3. Throw the error that matches what happened:
   - A refusal the tool makes itself, because the caller's request can't be met as given or
     breaks a rule the tool enforces, when it returns no declared refusal (writes skill):
     `InvalidInput`, never a plain `Error` and never `InputNotApplied`, which is only for a valid
     value the page didn't apply.
   - `InvalidInput`: the caller's value is wrong or the site does not offer it. It breaks a rule
     above, or is not among the options the page lists, such as a store missing from its
     picker. When the site offers each value but lists no results for them, a read returns an
     empty result.
     For a filter or checkbox list, prefer reading the options the control offers
     before acting on one named after the caller's value, and refuse with those options when
     the value isn't there. Read the whole list, or search within it where the site lets you,
     before matching the value or refusing it: every page, letter or section the site splits it
     into and whatever a "show more" hides, never only its first page or first 50 or 100 options.
     Pass `field`, and `available`, every option
     the page offers as selectable, or the entries a search within the list showed, less those the
     site marks as unavailable (core skill, "Configure, then read"), each as the
     field's input schema takes it, whenever the page
     lists them, and `available: []` when that leaves none, the refusal has no `kind` and its
     message doesn't start "Caller input error:".
     When the list shows only the site's top choices and nothing opens the rest, the message says
     the value isn't among the choices shown, never that the site doesn't offer it.
     `available` lists only values the caller could send back unchanged in that field, each on
     its own, and a range goes in the message. When a refusal
     lists choices, list the site's standalone named options before entries from a broader list
     or picker. When those choices are ids, give each one's name beside it in the message, never a
     bare id alone, plus whatever tells near-duplicates apart, so the caller can pick. In any
     list of choices a result returns, prefer pairing each choice's name with its id, plus whatever tells near-duplicates apart. An
     option taken from the
     caller's own account goes in `available` as `{ label, accountSpecific: true, maskedLabel }`,
     marked as a question's option is ("Declare, read, ask", step 3). When the page refuses the
     value with an error of its own, prefer passing as `field` the input that error belongs to,
     matched by where the page puts it, such as the field or label it sits under, or the field
     whose `aria-describedby` points at it, even when its words don't name the field. An error
     that covers several inputs or none, such as a notice for the whole form, leaves `field`
     out. The caller corrects the input and runs again. A write follows the site's preselected
     substitute instead when the caller's own task asks for whatever the site ends up with
     (writes skill).
   - `InputNotApplied`: the value is valid and the site offers it, but the page did not apply
     it after the tool's bounded retries. It ignored, reset or replaced the value, such as a
     filter, sort or date (on a write, a location or store too), and the read-back shows its own
     default or another value (core skill, "Configure, then read"). Throw
     `new errors.InputNotApplied(message, { field, requested, applied, step, siteMessage })`:
     `field` the input's name, `requested` the caller's value, `applied` the value the page kept
     as read back (left out when it shows none), `step` the tool's step that failed, such as
     `set_location` or `apply_sort`, and `siteMessage` the page's own error when it showed one.
     The run then fails and returns nothing computed without the caller's value. A read, or a
     run that left the site untouched, may run again with the same request. On a write, check
     it before the first commit step: a write that may already have changed the site still ends
     as a possible change, never retried. Never let an answer to a question make a filter, sort,
     date or other value that narrows the results optional or lookup-only.
     `errors.LocationNotApplied` is an older name for the same error; write `InputNotApplied`.
     Not this error: a number on a stepped scale set to a step as the search skill says and
     returned as applied, a filter group the page disables reported as not offered, a
     broader choice that covers the value, a search query the site corrected or rewrote,
     returned with `applied_query` and `query_corrected` (core and search skills), or a value a
     write typed that the site rewrote before any save, kept and reported as the writes skill
     says. Nor is a value a write's save kept differently that its output lists in
     `saved_differences`: free text before the final commit, and any value after it.
   - An input that tailors the answer, such as a location, store or vehicle, that the site still
     won't apply, or a location it says it does not serve, on a read: not an error (core skill,
     the input schema, "Inputs that tailor the answer").
   - An option the page still shows as unavailable once every other input is set, such as a
     booked date or a sold-out size: not an
     error on a read, the site's no to a valid request on a write (core skill, "Configure, then
     read"); a write follows the site's preselected substitute only when the caller's own task
     asks for whatever the site ends up with (writes skill).
   - A read whose site says no to the whole request, such as a product it no longer sells,
     prefers returning that no as a declared refusal with `site_message` over throwing (writes
     skill).
   - A write whose total is over the caller's price limit, such as `max_total`, before its first
     commit mark, or after only setting steps (`write.settings`): return the refusal its output
     schema declares, `status` `"refused"` and `reason` `"over_price_limit"` beside the total the
     page shows and the limit (writes skill), never throw it. A run with the limit below the
     price then tests the tool without buying, and a host may refuse to publish a paying write
     whose output doesn't declare it.
   - A write that declines the task because the caller's own value otherwise rules it out, such
     as a product number whose page names another item than the caller's: `InvalidInput`,
     thrown before the mark of the commit it guards (writes skill). Pass `field`, the input the
     caller would change, `kind`, the reason as a stable lowercase token such as
     `item_mismatch`, and `available` where the page lists choices, and give in the message the
     values the caller needs, such as what the page shows beside the caller's value. That is a
     refusal: the run reports why, and that it changed nothing unless an earlier marked step
     ran, and the caller can run again with corrected input. It differs from a failure, a tool
     that broke, and from a write that may
     have changed the site and could not confirm it (both below). A write returns a refusal as
     its output only when its output schema declares that refusal, and only where the writes
     skill says one completes the run, such as before its first mark: any other output a write
     returns without `verified()` reports a possible change.
   - A read whose search for the caller's name or place opens one record whose name or place
     differs from the caller's value, other than the one result the site's own search returns
     for the caller's full text, which a read uses unless it plainly fails the request, such as
     a record in another place than the caller named (core skill): prefer `InvalidInput`, with
     `field` that input and `available` that record as the input takes it, over
     `InputNotApplied`, which is for a valid value the page didn't apply. Don't return that
     record's data as the caller's answer.
   - When the site itself says no to a valid request, such as an item out of stock, return the
     writes skill's refusal quoting the site.
   - A write whose steps may have changed the site and then failed or could not confirm the
     change: let it end as a possible change, which is never retried. Never throw
     `InvalidInput` or `InputNotApplied` to make it look untouched (writes skill).
   - A control the site has but the tool could not find, open or read, or a page that changed:
     `OperationFailure`, never `InvalidInput` or `InputNotApplied`.
   - When the site answers that it has no such item for an id, key or URL in a form the tool
     accepts, prefer returning that answer as a declared refusal with `reason` `not_found` and
     `site_message` over `InvalidInput`, before any commit mark (writes skill); one thrown as
     `InvalidInput` passes `kind` `not_found`. In a read over several identifiers, list it as
     missing instead (core skill, Partial results). Name that answer among the answers of every
     wait on the item's page, so the run ends on it rather than on a timeout. This holds for
     signed-in tools and writes too.

   **Choices the site offers.** Whenever the site offers a set of choices for something the
   caller specified, of any kind, such as a store, region, category, variant or filter value,
   read the choices the page offers for it before acting on the value, then:
   - apply the caller's value when it is one of them;
   - when several of them are parts of the value, so that results from only one would be
     incomplete, such as a whole area the site splits into parts, a read covers every one,
     selecting each where the control takes several or running each and merging, and returns
     which it covered; a write, or a control that takes only one, refuses with them as
     `available`;
   - when several match and any one alone would satisfy the value, such as the stores near a
     caller's location, they are alternatives: refuse with them as `available`;
   - otherwise refuse at once with `InvalidInput`, `field` and `available`, the choices offered:
     never click, type or wait for a value the page did not offer. A write follows the site's
     preselected substitute instead when the caller's own task asks for whatever the site ends
     up with (writes skill).

   Never pick another value for the caller, such as a near match, the page's default, the first
   option or one part of several, except a value that matches several site entries equally, where
   a read may take the first and return the one it used, or a read's looser match or the one
   result the site's own search returns for the caller's full text, returning the option it
   used, but never for an address, pickup or drop-off value (core skill). Never report
   a refused or unapplied value in the output instead of throwing, such as a `sort_applied: false`
   flag or a "best-effort" or "lookup-only" description. The cases above that return results
   with what applied, and a declared refusal, are the only exceptions.

## Ask the caller during a run

Try first. Ask only for what the page or the caller uniquely knows at that point:

- a choice whose options exist only once the run reaches them: the open seats of the
  flight the caller just chose, the delivery slots for the cart the run just filled, or
  which of the account's saved travelers, addresses or payment methods to use;
- whether to take a paid add-on within the tool's purpose that the page shows on the way to a
  commit when the input leaves it open, asked before the commit mark; a paid upsell outside the
  tool's purpose is declined, never asked (writes skill);
- which of several site entries the caller's value matches equally, such as a restaurant with
  several locations or a city with several airports, with those entries as the options, each
  selecting exactly one, when the tool asks rather than refusing with them or, in a read, rather
  than taking the first in the site's order; no tool takes the first for an address, pickup or
  drop-off value (core skill). That is ambiguous, as is a near-miss name the site
  offers alternatives for: prefer not starting a refusal of either with "Caller input error:"
  (above). A day or option the page greys out, with or without a reason, is not ambiguous and
  never a question (core skill, "Configure, then read");
- a code that is not part of signing in (auth skill): a code the site sends during a write, signed out too
  (writes skill), such as a confirmation code by text or email;
- a fact only the caller has that the site now asks for.

Never ask for a value the request, the input or an earlier answer already supplied, a private
one included: use that value. Never undo an answer that declined something by doing it anyway
or by offering it as an input (core skill), except a costly choice a write still meets on its
path, which stays an input or a declared question (writes skill). In the tool, take it from its input, or a private one, such as
part of an identity number, through a declared `secret` question, never a plain-text field.
When question review finds a question redundant, remove the ask and use the supplied value; a
reworded question still asks for it again. A placeholder that stands in for a redacted value,
such as "[redacted value]", supplies nothing. A supplied value the site rejects, or two that
conflict, can still need a question, one that names the actual problem.

While you build, ask for a billing tax ID that an ordinary form field takes with a `text`
question of `textKind: "tax_id"`, never a `secret` one: you read it, and the site may show it
back. Its prompt says the answer will be readable. When you hold one only as a handle and a
review denied it because the site shows it back, ask for it once more this way, saying why. The
finished tool takes it as an input, and no published file holds it. A government identity number
of a private person stays a `secret`, and so does the number of a field that may take one, or one
you are unsure about.

Work the request already covers proceeds without a question, such as finding the right field
or choosing among alternatives the request already allows. A supplied value the site does not
offer, whether the page does not list it or greys it out, is not such a question either, and
never one to ask about: it follows .agents/core/SKILL.md ("Configure, then read"), which never
substitutes another value; a write follows the site's preselected substitute only when the
caller's own task asks for whatever the site ends up with (writes skill). Asking the
owner to revise it or stop is the minter's own `request_input` question while it builds, as
`AGENTS.md` says.

Use a published input instead whenever the value is stable and the caller can supply it
up front, such as a flight number, a date or a quantity. Never ask for a password, a
username or any other login: the host asks for a login itself and signs in. Never ask
for something the page shows, for permission to proceed with the operation the caller
already asked for, or to solve a CAPTCHA.

Ask only when an answer can change what the run does next. When every answer would end it,
end it without asking, in the site's own words. When the request says to ask about a notice,
read the page again after a yes and go on if the notice is gone.

In a write, give each `choice`, `multi_choice` or `text` question that passes no `order`,
whose answer the caller could know before the run, an optional free-form input too. When the
caller sends it, use it and don't ask, matching each option it names as step 3 of "Declare,
read, ask" matches a saved entry; when they leave it out, or a name in it matches no option
or several, ask as before.

## Declare, read, ask

1. Declare every question the run may ask in the contract,
   `defineOperation({ name, input, output, questions }, ...)`, by id, with its `type`
   and a short `prompt`. The publication review reads these declarations once, so the
   prompt names the choice or value, never a private value. Write `questions` as a plain
   literal inside the entrypoint's own `defineOperation` call: during the build the host
   reads it from that source, not from the running script, and a computed or imported
   declaration declares nothing, so every question is refused as `Undeclared`. Each question
   the example asks is also reviewed before the build's owner sees it. An id starts with a
   lowercase letter and holds only lowercase letters, digits and underscores, up to 64
   characters (`page_title`, not `pageTitle`); the host refuses an invalid id before the
   script runs, and each `ask` uses the declared id exactly.
   - `{ type: "choice", prompt, allowOther? }`: one option; `allowOther` lets the caller
     type their own answer, returned as `{ other }` (a build's `request_input` always
     allows it, `AGENTS.md`). Own text that repeats exactly one
     offered option's label (or its listed form entry, `id (label)`) returns that option.
   - `{ type: "multi_choice", prompt, minSelections?, maxSelections? }`: several options,
     at least one unless `minSelections` says otherwise, at most the options offered.
   - `{ type: "text", prompt, maxLength? }`: free text.
   - `{ type: "confirm", prompt, followUp? }`: yes or no, returned as `{ confirmed }`.
   - `{ type: "secret", secretKind, prompt, maxLength? }`: a code the site sent that is
     not part of signing in, during a write, signed
     out too (`one_time_code`; a code that is part of signing in is a `code` field of the
     `authenticate` step, never a question), an
     authenticator code (`totp`, which a saved login's TOTP fills without asking) or
     other private text (`private_text`). It stays out of traces,
     logs and the minting model. A secret you ask during the build with `request_input`
     comes back to you as a handle such as `{{secret.s1}}`, which the host fills in only
     when your explore, test or `act` source runs live, and only where it is the whole
     string passed to `fill`, `type` or `pressSequentially` or a field of a request to this
     site (core skill); the published script never holds a handle and asks for the value
     with `ask` instead. Prefer a `secret` question of kind `private_text` for an access
     code, such as a gate, door, alarm or lockbox code.
   - When the host says it fills the card from a payment method, never ask for card
     parts: call `fillCard({ fields: [{ selector, slot }], total })` in the act step that
     presses pay, never as a `card_fill` execution, with each card field's own CSS selector, matching one editable field across the page's frames,
     even inside the payment processor's frame, its slot
     (`card_number`, `card_expiry`, `card_cvc`, or for an expiry split into month and year
     fields `card_expiry_month` and `card_expiry_year`, only when the year field takes four
     digits) and the order total the checkout shows as
     `{ amount, currency }`. A checkout that asks for the card before it shows a final total
     takes the caller's limit as `total`, or, with none, the amount it shows so far: each
     item's price times its quantity plus the shipping or fees it shows, with no tax. Fill
     the card only when that amount is within any limit the caller set, after the
     purchase's final confirm passed that amount as the `order`'s `total` with
     `noFinalTotal: true`, never calling it the order total. Before pressing pay, read the
     final total when the page shows one; when it is over `total`, press nothing: refuse for
     the limit as the cart skill says, or report it as below. When the page shows neither a
     final total nor every item's price, fill nothing and refuse. A card the site only
     holds for a booking, charging nothing now, such as against a no-show or late
     cancellation fee, passes `total: { amount: "0", currency }` written in the call,
     which reads nothing on the page. So before the fill and again before the press, read
     what the page says is due now: a hold fills and presses only when nothing is due now. An
     amount payable later at the venue, or a no-show or late cancellation fee, is not due
     now; for a hold this check takes the place of the final total check above. A checkout
     that asks for the card only to guarantee the booking and shows such a fee but no other
     amount has nothing due now. A deposit or
     prepayment due now is a charge: read the amount due now from the page, have the
     purchase's final confirm pass it as the `order`'s `total`, its prompt quoting the
     deposit and the refund or cancellation terms the page shows, then pass that amount as
     `total`, never a price payable later. A booking that charges the card saved on the
     site presses after that confirm the same way. Read the amount due now again before the
     press, and when it changed, press nothing and report it as below. A step that charges
     anything else now passes the total it shows instead. A write that charges or holds a
     card only for some inputs, such as a booking that takes a deposit at some venues and
     asks for no card at others, declares `payment: "optional"` in its `write`, so its
     caller may leave the payment out. When `noPaymentMethod` is true, the run has no
     payment method to fill: its `approveCard` and `fillCard` stop it with nothing
     charged, and the host tells the caller what to send. So add no refusal of your own
     for a missing card, and when the page shows a card is needed before the step that
     starts a timed hold, call `approveCard` there instead of starting the hold, with the
     amount due now it shows, or 0. A repair never adds a charge, such as a deposit or
     prepayment, to a write that only holds a card or charges nothing; only a change the
     caller asks for adds one. On a checkout the site opened in a
     pop-up, also pass `popup: { opener: "primary", origin }` as a sign-in step names it.
     The host fills
     the card and clicks nothing, so the step that calls `fillCard` goes straight on to
     every press after it, under the write's commit rules: any submit that sends the
     card, then pay. The host reviews that whole step before the cardholder approves,
     then runs it through with no other review. Fill the card last: first settle and read
     back everything that can change the order, such as the pickup or delivery time,
     quantities and options, and every pre-checked box, such as one that saves the payment
     details, with any question about them answered, and untick
     a free box the page serves ticked whose only effect is beyond the order: unticking it changes
     no item, amount, delivery or payment, and the purchase goes through without it. Then fill the
     card and press pay in
     that one step, with no question between them unless the checkout itself requires one.
     The filled card lasts only minutes, a step that leaves or reloads the checkout clears
     it, and a host may refuse to fill it again once a request that may have charged went
     out. So never leave the checkout once the card is in: when something must change
     after that, such as a pickup time that moved from 12:15 to 12:30, don't go back to
     change it, and don't press again in a later step after a press failed, unless the
     host says the press never reached the site. Report it instead: a build ends with
     `report_blocked` naming it, and a run fails saying so, before the order's commit
     mark when it can. A booking whose site holds the slot only for minutes once its
     checkout starts, such as a table held for 5 minutes, gets the cardholder's approval
     before that hold whenever the page shows the amount due now before the step that
     starts it: 0 for a card the site only holds, or a deposit shown on the slot with its
     refund or cancellation terms. Ask the purchase's final confirm with that `total`,
     call `approveCard({ total })` with the same amount, then in that same step choose the
     slot, read the checkout's amount due now and, when it is that total, fill the card
     and press pay as above; the fill asks the cardholder nothing more. An answer of
     `{ approved: false, asksAtFill: true }` means the host approved nothing ahead and its
     fill gets any approval the card needs instead, asking the cardholder there when the
     card needs it: go on the same way, and never stop or report on it, since only a
     refusal, which throws, stops the purchase. When the
     checkout's amount differs, press nothing and report it as above. A hold
     that ran out is the site's timer, never its refusal (writes skill): choose the same
     slot again once and go on the same way. When the amount due now, or its refund or
     cancellation terms, show only once the hold has started, choose the slot, then ask
     the purchase's final confirm on that checkout with its amount due now as `total`,
     its prompt quoting the terms it shows. Never fill on that hold, which came before
     the yes: after the yes, call `approveCard({ total })` as above, then in that same
     step choose the same slot again for a fresh hold, read the checkout's amount due
     now and, when it is that total, fill the card and press pay as above. A tool that
     pays never reads a field's
     value or the page's markup, runs or plants code in the page, opens a DevTools
     session, takes an accessibility snapshot, screenshot or PDF of the page, records the
     page, or reads a request body, in any step: write every act step that way from the
     start, reading what the page shows as text instead, such as a price, total or
     confirmation with `locator.textContent()`, `innerText()`, `allInnerTexts()`,
     `getAttribute("<literal name>")` other than `"value"`, `count()` or `isVisible()`.
     The host checks the files a paying step or the tool loads: every file under `src/`,
     the step's entrypoint and the files they import. A probe nothing imports doesn't
     count, so keep page-reading probes in their own files under `explore/` or `scratch/`,
     never imported by the step that fills the card. Only an explore step before the card
     is filled may read the page that way. A billing detail field in the card form is
     named in the same call as the card's other fields, and the host fills it from the
     payer's billing profile: `billing_postal_code`, `cardholder_name` (or
     `cardholder_given_name` and `cardholder_family_name` for a split name),
     `billing_address_line1`, `billing_address_line2`, `billing_city`, `billing_region`
     (state or province), `billing_country` (a two-letter code such as `US`) or
     `billing_country_name`, `billing_email` and `billing_phone`. Name only the ones the
     checkout requires: a step that names one the payer's profile lacks fills nothing.
     A billing country, state or postal code that is a native `<select>` takes its slot
     too, and so does a billing country or state that is a combobox: a box marked
     `role="combobox"` or `aria-haspopup="listbox"` whose list marks its options
     `role="option"`. Name the box a person clicks to open the list, never the list. In
     the payment processor's frame as on the page, the host chooses the one option that
     names the payer's detail, a country only in a list of countries and a state only in
     its own country's list of states, and the fill fails naming the field when no one
     option does. A billing country or state in any other custom dropdown takes no slot,
     and neither does a billing address field outside the card form: set those in the
     tool's own code before the card fill, from the tool's own input for that detail (on a
     host that fills inputs from the payer's profile, a payer input). Such a dropdown
     inside the payment processor's frame is set the same way, through the frame with a
     frame chain, from the tool's own input; throw `OperationFailure` naming it only when
     the tool's code can't set it. Use a slot for each billing field in the card form that
     takes typing, is a native select or is such a combobox, and the tool's own input only
     for the rest, never both for one field: the host fills its slots after the tool's
     code and replaces what that code set.
   - From any tool that reaches a checkout's payment step, whether it fills the card,
     asks for it or stops there, prefer returning `card_on_file`: whether the account
     already has a card saved on the site, as a boolean; and `card_form_fields`: the
     labels of the card form's fields the page shows. Neither carries a card's digits:
     drop or mask any a label shows, such as a saved card's last four.
2. For a choice, read the options in the execute call that reaches it and return them as
   plain JSON. Each option has a `value` the script acts on and a `label` the caller
   reads, with everything the page shows for its entry; the label of an item's offer, by
   seller or listing, names everything that differs between the offers as the page shows it,
   condition included, not only seller and price. A host may ask as one a `choice`'s options
   that are the same in everything it is given (label, masked label and marks, only spacing
   aside), taking the first, and refuse any others whose labels read alike, ignoring case,
   accents and spacing: when two still do, add to each label the first detail the page shows
   that differs between them, such as a phone number, recipient, card expiry or bed type, never
   its place in the page's list, and leave alike the options the page shows nothing different
   for. Values are unique within a question. Take each option from the items the page
   lists for that choice, never from other text on the page. Offer only options the page
   will accept: skip taken seats, disabled slots and sold-out items. The value never leaves
   the run; the caller sees only the label. Mark an option that stops the write with
   `declines: true`. Picking it is the caller's no, as a confirm's no is.
3. Mark an option taken from the caller's own account (a saved traveler, address, card
   or account) with `accountSpecific: true`, a `label` that reads in full as the site
   shows the entry, and a `maskedLabel` that keeps it
   recognizable without its numbers or email: a card's brand and last four digits, an
   address's city and state, with its saved label name if it has one, never its recipient,
   street, unit or ZIP. A host that masks shows the masked
   label with its own notice; other hosts show the full label. A masked label
   that still shows five or more digits or an email address is replaced by the label's
   last four digits or a numbered placeholder. A question names the entry or value it asks
   the caller to choose or confirm, and never says it hides or masks anything or points the
   caller to a protected page: a host that masks says so itself.
   Prefer taking the saved entry the caller
   can name as an optional input, matching each entry whose full label contains it as
   whole words or whose masked label it is, and ask only when the input is empty or
   matches no entry or several,
   offering only the matches when several match.
   A purchase's final confirm, a choice or a confirm, also passes `order` with the
   checkout's `currency`, its `items` (each `name`, `quantity`, `unit` for an item sold by
   weight or measure, and `price` each, `lineTotal` or both), `fees` (each `name` and
   `amount`), `discount`, `shipping`, `tax`, `tip` and `total`, amounts as decimal text,
   `noFinalTotal: true` when `total` is no final total (writes skill), `delivery`
   (`method`, `date` and `to`, the address's city and state, or a list of them, one per
   shipment, when the order ships in several), and `selected` and `unticked`, up to 10 labels
   each of the options the page served preselected that the tool left as served and of the
   boxes it unticked (cart skill), when the checkout shows them,
   which everyone sees unmasked, so never the recipient, street, unit, ZIP, an email or
   phone number or a card's details. Ask it
   with one `ask` call that writes the question and its
   `order` in place, as in `ask({ confirm_order: { order: { currency, items, total } } })`,
   with its `options` when it is a choice, never with `askOne` or an object of questions
   built before the call: a host reads what the tool pays with from that call and may refuse
   to publish one asked another way.
   A confirm's `order` that only shows an existing order for context and charges nothing, as a
   cancel, return or change can, ends with `existing: true`.
   When a card pays for or holds the order, `order` also
   names where that card comes from as `card`: `"site_saved"`, a card saved on the caller's
   account on the site, or `"host_filled"`, the one `fillCard` fills. The host words that
   card for the caller, so the prompt names no card and states only the site's terms the
   page shows, such as the amount due now and the cancellation or no-show policy. Ask it
   once the run knows which card pays, such as after reading whether the account has a
   saved card or after the caller chose one: after a confirm that named `"site_saved"`, the
   host fills no card.
   A site may ask for the security code of the card saved on the account, such as to
   confirm that card at checkout. On a host that fills a payment method, name that card
   `"site_saved_code"`: the saved card pays, and the host types only its security code
   from the payment card it fills. Then call `fillCard` naming only the security code's
   field (`card_cvc`), the `total` as above, and `savedCard: { brand, last4 }`, the saved
   card's last four digits and, when the page names it in its text or a card logo's `alt`,
   `aria-label` or `title`, its brand, as the page shows them, read from the page in that
   step, never written in the code, and passed only to `fillCard`, never returned or
   logged; leave `brand` out when the page names none. The host types that code only when
   that card is the one it fills, and fills nothing else after that confirm; call no
   `approveCard` after it, which follows only a confirm that named `"host_filled"`. When
   the page shows no last four for the saved card, fill nothing and stop before the commit
   mark, saying the site asks for the saved card's security code.
4. Ask once for everything the step needs, between two execute calls:
   - `await ask("code")` returns that question's answer;
   - `await ask(["seat", "note"])` returns one answer per id;
   - `await ask({ seat: { options: seats }, code: {} })` passes a choice's options, and
     nothing for the other types.

   With an array or an object, `ask` returns one answer per question id, so read
   `answer.<id>`, as in `answer.seat`.
   For one question other than a purchase's final confirm, `askOne("seat", { options })`
   returns that answer directly.
   One ask takes up to eight questions, with up to 50 options per choice. A choice
   returns the chosen `value`, a multi-choice an array of values. Write answers into
   the next call's code with `JSON.stringify`.

The run waits with its browser open and its active budget stopped, and the next call
starts on the same page. Continue from there. Do not reload, search again or repeat an
earlier step, except to take a quote again as the writes skill says or to load the order summary
again as the cart skill says. Never resubmit anything the run already submitted. A second click on a
marked step is not a resubmission when `blockingRequiredFields` returned the fields you
asked for and you called `notCommitted` for that step before asking: fill the answers, check
the step again, then call `enteringCommit` again for that step, and click once, as the writes
skill says. The wait can be long, so in that next call confirm the page still shows the chosen
option before acting on it.

## Hand the browser to a person

A run can stop at one step, hand its live browser to a person, and go on once they mark the
step done. The person sees the page and your prompt, and may review it, correct fields or do
the step themselves, submitting included.

- Add a hand-off only when the build's request asks for a person to review or do a step, such
  as "let me check the form before it's submitted" or "I'll enter the signature myself".
  Never add one on your own. Never use one to get past a CAPTCHA or a bot check. Never use one
  to sign in, unless the request asks for a person to sign in.
- Declare it in `questions` like any other question, named for its context, such as
  `review_claim`:
  `{ type: "browser_handoff", prompt, show_inputs }`. Write `prompt` as the task the person
  does, naming what to check: "Check the claim form: the policy number, the amount and the
  description. Correct anything that is wrong, then mark this step done." List in
  `show_inputs` the inputs that help the person check, by their top-level names, up to 20.
  Never list a secret or a file.
- When the request wants the check optional per run, add a boolean input named for the
  context, such as `review_claim_before_submit`, with the default the request gives, and hand
  off only when it is true. Never a generic name such as `review_before_submit`. When the
  request wants the check every time, add no input.
- Fill the form first, then call `await handOff("review_claim")`. It resolves once the
  person marks the step done, and asks nothing else in the same request. The deadline pauses
  meanwhile, up to 30 minutes.
- In a write, the person may submit, so every declared commit step not yet confirmed reads
  sent once the hand-off opens. After it, read the page again and handle both outcomes:
  - The person submitted: read the site's confirmation, call `verified()` and return the
    result.
  - The form still waits: check it is the same form, such as by its id, with no confirmation.
    Call `notCommitted(name)` for the step, then enter it with `enteringCommit` and submit, as
    usual. The form keeps the person's corrections. `notCommitted` works once per step in a
    run, so a step you already put back before the hand-off can't go back again: a second call
    throws `CommitAlreadySent`. Hand off before the step's first click.
  - Anything else, neither the same form nor a result you can read: throw
    `new errors.HandoffStateChanged()`. The run stops without acting further and reports
    `handoff_state_changed`, with a possible change to the site for a write.

`references/browser-handoff.ts` fills an example claims form, hands it to a person for review
when its input asks, then returns the person's submission or submits the form itself.

## When no answer comes

`ask` throws `ScriptInputFailure`:

- `NoResponse`: the caller did not answer within the request's window (at most 30 minutes
  for a hand-off and ten minutes for any other question, less when the job's window ends
  sooner). The run fails as `no_response`. It
  is never retried or repaired, and its result says whether a step before the question
  may already have changed the site.
- `Unavailable`: the host could not put the question to the caller, or the answer did
  not fit the question. A host that cannot show its browser to a person refuses a hand-off
  this way.
- `Unauthorized`: the caller's access to the job was revoked while the run waited.
- `Undeclared` or `InvalidOptions`: the ask names an id that `questions` does not
  declare, gives a choice no options or duplicate values, gives options to another type,
  or offers fewer options than the selection bounds need.

Let these failures end the run. Never catch one to pick a default, the first option or
a guessed value. For a write, ask every question you can before its first commit step,
reading options in a step that saves nothing, so an unanswered question leaves the site
unchanged rather than holding a partial save. A question whose options the site shows only past
a saved step, such as delivery slots for a cart that step filled, may come after it. A hold or a cart the run made
before the question is reported as a possible change when no answer comes.

## During a mint

A read build's example run, or a write build's `act` step, asks the build's owner
through the same request, and the answer comes back to the running script. Ask the owner each
decision once per build: one a declared question will ask during the run needs no
`request_input` of your own first. The host reuses an earlier answer to a choice,
multi_choice, text or confirm question, never a secret, code or login, for a later ask with the
same id, type, prompt and options, so keep a declared question unchanged between runs unless its
review asks for a rewording. Guardian
reviews each question first. When it asks for a rewording, nobody is asked, the `ask`
fails and the execution's result carries `scriptQuestion` with Guardian's rationale:
change the declared question as it says and execute again. If the owner does not answer
in time, the result carries `scriptQuestion` `unanswered` and the build goes on: decide
how to continue without the answer, as when your own `request_input` returns
`no_answer`. A write step that sent something before its question is reported as a
possible change; verify the site's current state before any further write. In a write
repair, or once the build is signed in or holds a login, an unanswered question still
ends the build as `no_response`. A read repair may still get `unanswered` or `no_answer`
while signed in: go on as above. Do not turn an
account-specific choice into a published input to work around a question; a value the
caller can type, such as a member number, is a free-form input instead.

`references/caller-choice.ts` books a seat on the caller's chosen flight: it asks for a
seat and a saved traveler once the flight's seat map is shown, then books once and calls
`verified()` after reading the confirmation back.
`references/caller-code.ts` asks for the code the site sends to confirm an address
change and enters it on the same page.
<!-- pomerado:section caller-input.protected-answers:start

## Standalone protected answers

Declare questions in the operation contract using the existing SDK schema and ask through `ask`. Ordinary answers are caller input, not extra authority. A `secret` answer is delivered privately for its declared purpose; during minting it returns an opaque handle. Use that handle only as a whole value at an authorized destination, never transformed, logged, returned, stored or read back. Website login credentials are requested only by the host during `authenticate`; TOTP/one-time codes are caller-supplied, with no stored seed automation.

pomerado:section caller-input.protected-answers:end -->
