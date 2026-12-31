---
name: cart
description: Read before building any tool that reads, adds to, changes or checks out a cart: when to sign in or use a guest cart or checkout, read the cart before and after, quantity, account values and site limits.
---

# Carts and checkout

Read this for any tool that reads, adds to, changes or checks out a cart. A read tool may open a
checkout only to read what it offers, choosing, entering and saving nothing. For a write, the
writes skill's session, commit and publication rules still apply; this adds what a cart needs.
When the site has other cart tools (the core skill, `reference/site-tools.json`), prefer carrying
over their handling of the page states this tool shares with them.

## Sign in, or use a guest cart or checkout

Before the first live add, settle which cart below the tool uses, because publication accepts only
a signed-in cart, a guest cart that no person or later call must find, or the guest cart of a
browser session the tool declares. When the request and the rules below leave that open, ask with
`request_input` and add nothing until it is answered.

A cart a later call must find, such as a standalone add-to-cart, view-cart, change-cart or
checkout tool's, runs on the caller's account or, on a host that keeps browser sessions, in a
browser session the tool declares (below), because a signed-out cart otherwise lives in one
browser session. On the account, sign in before reading or changing it (for a write, before
the first `act` step; the auth skill) and judge the account's cart only from the account. Prefer
the account's cart when the build holds a login or the request names the caller's account, and a
browser session's guest cart when the build holds no login and the site lets a guest use its cart
and check out.

On a browser session, a guest add-to-cart declares `write.browserSession: "creates"`, which starts
a session or adds to the one its caller passes, and reads the cart before and after the add as
below. A write on that cart, such as a change-cart or checkout tool, declares `"requires"`, starts
from the cart the session holds and never adds its items again, and a view-cart read declares
`read.browserSession: "requires"` and reads the cart the session holds. A checkout there checks out an
existing cart (Read the cart before and after) through the site's guest checkout (below), and
keeps the step that places the order after the purchase's final confirm, refusing on the caller's
no (Minimums and refusals), so a build or run that stops before submitting never reaches that step.

A tool that fills a cart and returns its quote in one run, such as the items, totals, shipping,
tax, fees and any quote or cart number the site shows, and stops before checkout, may use the
site's guest cart when the build holds no login. No later call must find that cart, so the tool
needs no sign-in, and no cart rule is a reason to ask the caller for one. On a guest cart that places
no hold, such a tool is a read, and filling that cart is part of the read. A tool whose cart the
caller means to view, change or check out in a later call is not such a tool, even when it returns
the cart's lines and totals.

A read that only opens the session's own empty cart or order for a store and a delivery or pickup
mode, because the site shows prices or stock only there, adds nothing to it, changes nothing the
account or an earlier visit already holds, such as items already in a cart or a saved store,
address or preference, and needs no sign-in: that step is part of the read, and the tool is no
cart tool. Keep it as a step of the read, and say in the description that it opens an empty cart
and adds nothing. Reserving a pickup or delivery time slot is a hold, a write.

A tool that fills the cart and places the order in the same run, or checks out a browser
session's guest cart (above), may use the site's guest checkout when the site offers one and the
build holds no login. Prefer either to creating an
account. Before acting on a notice, find its container in the page's structure (its form or
group), not its place in the accessibility snapshot, which can hide dividers. A notice applies
only to the controls in its own container. On an Olo checkout, the contact form with
Continue to Payment is the guest checkout, and the notice that continuing creates an Olo Account
belongs to the Continue with Apple button. Decide before you sign in, since a build that sent a
login keeps it. Take the guest's contact details, and the shipping details where the order ships,
as inputs, which a host that fills inputs from the payer's profile fills as payer inputs, and fill
the card as the caller-input skill says.

## Take the product as the site's tools do

Take the product as the identifier and option values the site's own pages use, such as a
product number and a size, so a caller can pass a search or details tool's output straight in.
When `reference/site-tools.json` lists such a tool, use its identifier, field names and option
values (the core skill). Do the same for any other choice a read tool lists: a write accepts
that tool's option id. Quantity, each option the product offers, in one input that lists each
option's group and value, and, when the site lets a visitor set one, the location or store are
inputs; a tool that took one option label keeps taking it. When the store, stock or prices
follow the delivery address, an add-to-cart tool takes it as an optional input, one of the
account's saved addresses, and keeps the address the account has selected when it is left out:
an add places no order, and a checkout still chooses its address as below. Set the options as
"Configure, then read" in the core skill says before adding the product: a value the product
does not offer throws `InvalidInput` with `field` and `available`. Then read back the version
the page selected, its item ID where the page shows one and each group's value, and return them.
When the page offers a subscription or recurring delivery the caller didn't ask for, choose the
one-time purchase, whatever the page preselects, and read back that it took, or refuse before the
add's commit mark when it offers no one-time purchase.
Prefer reading as an option group's default the choices the site's item data marks as default,
or the page preselects when the item's options open, not ones it shows selected in a group a
pick opens. A caller then sends only the options it changes; the writes skill says when an
option the input leaves out keeps them. A read of the item's options prefers reporting a
required group with a minimum of at least one, or with the preselected choices that meet it. A
group whose choices are the product's versions, each its own item with its own ID, has no
default: one the caller's options and product identifier leave unset is a short required group
(Minimums and refusals), even when the page preselects a version. A choice the caller named in
the product's name or ID counts as set. Opening an item's details or
options from
its own card, name or picture, not a control labelled add or plus, is a read. Prefer finding
the item's row or card by the site's own item ID where the page carries one, over its picture or
position, since a site's pages can differ in layout. Where the page carries no item ID, open each
card with the requested name in turn and keep the one whose own details prove the requested ID;
when each card's details show another ID, refuse with `InvalidInput` before the add's commit
mark, naming those IDs. When the caller gives the product's name rather than its ID, match it
against the listings' names with `matchOption` from `pomerado/runtime`, never by whole title,
and any size or count the caller gives against each listing's own size field where the listing
shows one, not its title, and add the one listing that fits both. Otherwise refuse with
`InvalidInput` before the add's commit mark, with each candidate in `available` by its name and
size from its own fields, without page decoration such as ratings or badges.

Prefer opening a product by its ID at the site's own page for that ID over the site's search,
which can hide an item that is out of stock. A product identifier the site has no page for opens
its not-found page or a search: name that page, and a search that lists no product with that
identifier, among the answers of every wait on the product page, and return it as the
caller-input skill says, before any commit mark.

An item's options often come in groups whose option labels repeat, such as "None" or "Less"
under both a sweetness group and an ice group. Match the caller's value against a group's choices
with `matchOption`, which reads past a price or note on a choice's label, never with a cleanup of
the labels of your own. Find each option inside its own group, by the
group's heading or fieldset, never by its label across the whole item dialog. Before the first
pick, on every run, read every group the dialog shows, not only those the inputs use, and check
every requested option and every required group against that read, so a refusal leaves the item
as it was. Check a group a pick opens or changes once that pick is set, and never refuse an option
in it before then (the core skill, "Configure, then read", step 2). Prefer reading
each group's minimum and maximum picks from what the page states for the group, not by counting
its controls. They are the store's limits on the group's total picks, counting each choice's
quantity, never the number of choices the group offers; check a limit on one choice apart from
them. Prefer reading
choices that each carry a quantity control as their group's options, and setting each pick
through that control. Scroll each choice into view, opening its group when collapsed, before
picking it. A pick can open groups nested under it, so read the dialog again after a pick that
redraws it. After a group's picks, read what the page shows selected in it; when that differs from the
request, throw `InputNotApplied` as the core skill's "Configure, then read" step 3 says, naming
the group and what the page shows, before the add's commit mark. A list of saved
addresses or stores can show the same name twice: choose by every part the input gives, such as
the unit, and ask the caller or refuse when more than one entry still matches (a checkout asks,
below), never take the first. Choose a saved address with the core skill's address helpers, such
as `resolveAddress` from `pomerado/runtime` with the saved entries as its suggestions, and compare
a part they leave aside, such as the unit, with `sameText`, never with matching of your own.

When the tool takes an item's or store's page link as its identity, compare the identifiers in
it, such as the store and item ids, after decoding both links, never the raw text of a name in
the path, which the site may encode in more than one way, and ignore tracking parameters and a
trailing slash.

## Quantity

Quantity is an optional input that defaults to 1, declared with `defaultedInput`, and is never
listed as required. A quantity of 1 needs no quantity control on the page. When the view the item
is added from has no quantity control, bring its cart line to the expected quantity after adding
it, or refuse a quantity above 1 before adding anything.
The request decides whether quantity adds that many to the cart or sets the line to that
number; ask when it does not settle which. Build only that one, and state it in the tool's
description and the quantity field's description, such as "Units to add; an existing line grows
by this many". A quantity stepper you cannot type into holds its value in its accessible value
or its text; read it there, and change it with its own buttons.

## Read the cart before and after

Open the cart through the site's own cart link in its header or menu, and on to the full cart
when that link opens a preview panel, never a cart address written into the code: a site can serve more than one cart page, and only its own link opens the
one the account uses. Return a notice the cart shows about the cart or a line, such as a quantity
it adjusted, in the site's own words. Return whether each line is one-time or recurring where
the page shows it. Return each threshold the cart shows, such as a store's order minimum, as its
own entry with what it gates, the amount, how much more the cart needs and whether it blocks
checkout.
Read the cart's lines before the write, in the session and in the composed script; never
assume the cart starts empty, except as the last paragraph of this section says. Afterwards,
confirm the add or quantity change from the site's reply to the request that made it, as the
writes skill confirms a commit from its response: check that the changed cart line in that reply
is the requested product or line, by the id the reply gives, at the expected quantity (that line's
earlier quantity plus the input, or the input); when the before read already holds a line of the
same item and options, the changed line is the one whose id the before read lacks, or whose
quantity rose, never the first line that matches. Only when no reply carries a cart line, read the
cart again and check the changed line there the same way. Then call `verified()`. When the reply carries the
whole cart, or the cart was read again, compare every other line it shows with the before read
and return the lines as it shows them; when the reply carries only the changed line, return that
line and compare no other line. Take a field the reply leaves out that names the item, such as
its name or size, from the read that chose the item, never by matching the caller's words again.

After adding, removing or updating a cart line, verify that any total or subtotal you return
comes from the site's post-action reply or settled cart view and reflects the updated lines.
If you can't confirm an amount, report it as unconfirmed alongside the confirmed cart change.
Never repeat the write just to refresh a total.

Wait for the add's outcome inside the dialog or region the site shows it in, with each sign
scoped to match one element there, and read a cart count the page shows after the add with
`waitForChange`, as the core skill's Confirm step says, never at once.
When the add's click or its wait fails or shows no outcome, that reply, or a fresh load of the
cart when no reply carries a cart line, can still settle it the same way; when either shows the
line as it was before, throw `OperationFailure` saying the cart shows it not added.
Prefer needing identity, chosen options and quantity only for the lines the run changes or
buys, with every other value optional, so a price the page doesn't show clearly can't fail the
read before `verified()` (writes skill, "Check the read-back"). Report other lines as the page
shows them, a line with no quantity control or price included, rather than as an error. Prefer
comparing each requested option with the line's options and the options nested under them. When
comparing two reads of the lines, such as to list other lines that changed, compare a line's
values only where both reads could read them, so a value either couldn't read isn't a change, and
prefer comparing
`unit_price_minor` with `unit_price_minor` and `line_total_minor` with `line_total_minor` (core
skill, output fields), so a line's quantity, new or above one, doesn't read as a price change.
After the tool's final commit, a line that changed to another quantity than expected, such as
one the site capped, is still the written line: call `verified()` and list it in
`saved_differences` (writes skill). A checkout settles the cart once, and reuses that read for the
cart's line checks, the plan and the before read. It reads the lines it is about to buy before its
commit, and refuses for a subscription or recurring line the caller didn't ask for, naming it,
rather than working around it to pay.
When the purchase click or its wait fails or shows no outcome, the account's order list or
receipt can still settle it: an order found there as new, by the writes skill's read-back rules,
was placed, so call `verified()` and return its details.
When the site confirms the order but its receipt can't be read, call `verified()` and return
`orderPlacedReceiptUnreadable` from `pomerado/runtime`, with `OrderPlacedReceiptUnreadable` a
branch of the output's top-level union, rather than throwing: it tells the caller the order went
through.

An account can hold several carts at once, such as one per store or a separate section for some
items, each with its own lines and totals, and a page may show one at a time. Find the cart the
call is about by the store or section its input or item names, open it through the site's own
control for that cart, and read its lines, count and subtotal inside that cart's own container.
Lines in another cart stay out of that read and out of the comparison of other lines.

A tool that removes or changes a cart line chosen by its item and options takes a line as a match
when it holds every option the caller names, each compared with `matchOption` from
`pomerado/runtime`, even when the line holds more options. It acts on the one matching line. When
several lines match, it refuses with `InvalidInput` as ambiguous, with each matching line in
`available` by its line id, item name, options and quantity. When none matches, or a line id the
caller gives isn't in that cart, it refuses with `InvalidInput` as not found, with every line in
that cart in `available` the same way.

When the tool fills the cart, take it as empty if the page shows no cart control and no empty-cart
label, and expect only the requested items at their requested options and quantities. For checkout
of an existing cart, take what to buy as one optional input: the lines where the site lets the
caller choose, or the whole cart, which the caller must say outright. Select only the chosen lines
with the site's controls, never removing lines and putting them back. When the site can't buy only
those lines, or the caller's list is empty, refuse with `InvalidInput` before the card fill or pay
press. An unset input never authorizes the whole cart: where the site lets the caller choose
lines, ask what to buy before the final confirm, naming every line in the cart; where the site
only sells the whole cart, the final confirm may ask outright whether to buy the whole cart,
with every line in its `order`. Buy nothing until the caller answers, and list every line being
bought in the final confirm. Read back every line of the checkout's order summary with the
other reads before the card fill, or before pressing pay when there is none, and confirm it
matches the items, options and quantities the tool is to buy.

After the yes to the final confirm, load the order summary from the site again before the card
fill, or before the order's commit mark when there is no fill. The page left open can miss changes
while the caller answers, so compare the fresh summary with the confirm: every line at its options
and quantity, and whichever of the total, address and payment method the caller confirmed. If
anything differs, order nothing and say what changed. When loading it again would lose what the run
entered, open the cart or summary in another tab of the same session and compare that instead.

A marketplace's order summary can list a different item ID for the same product than its cart did,
so never match the summary to the cart by item ID alone. When exactly one line to buy is missing
from the summary and exactly one summary line holds an ID the cart lacks, take that summary line
as the missing line only when its name and quantity, and any options it shows, match the missing
line's and those of no other line the cart held, one not being bought included; then ask the
caller whether to continue or stop before the final confirm, and name the summary's ID in that
line's `name` in the confirm's `order`. When the summary holds anything else, a second changed ID,
an expected ID at another quantity or a match that isn't unique included, return the writes
skill's refusal for a site's no, naming the site's state and listing each summary line as read, by
its item ID, quantity and name, before the order's commit mark.

An order summary can give each item its own row, or group several items under one shipment with
an item's link or ID beside its row rather than inside it. Match each item to its own quantity in
either layout, not to a count for the whole shipment.

## Several carts on one account

Some sites keep a separate cart for each store or seller in one account, such as food delivery,
grocery and multi-vendor marketplaces, and list them in a cart switcher. Act on one cart, found
by the cart or store identifier the site shows, taken as an input when the caller names a cart,
and leave every other cart as it is. When the site asks to clear another cart before adding,
that is a question for the caller (the writes skill). The switcher and the other carts are the
caller's other records: in every step's output, while building and in the tool, return only the
target cart's entry, with one exception. To show the others stayed the same, compare them inside
the step and return for each other cart only its identifier, its line count and whether it
changed, never its items, store name or totals.

## The delivery address

When the site sets the delivery address on the account or the session rather than inside
checkout, read the address the cart will use first. When it already matches the input, matched as
the core skill says, change nothing and ask nothing. Setting it changes the account or session,
so choosing it is a step with its own commit mark, and saving an address-book entry is another,
separate one (the writes skill). Set it only when it differs, after every check that can refuse,
such as finding the item and its options and that it can be ordered now, so a refusal leaves the
account as it was. When the store, stock or whether the item can be ordered follow the address,
read them for the input's address without saving it where the site allows, such as through an
address preview or a store page that takes the address in its link, and refuse before the marked step.
Otherwise set the address with the site's control that picks one for this order, then check, and
when one refuses, say in the refusal that the account's address changed. Prefer that control
over editing a saved address. When saving the address-book entry is the only way to apply a
detail such as the unit, ask any question about it only on a run that needs the save.

A check that the delivery or pickup place stayed the same during the run compares only its
address, ZIP or store, never text that moves with the clock.

## Values the account lacks

A value the flow needs that the account lacks, such as a delivery address, is a question for
the caller: ask with `request_input` while building, and in the tool take it as an input or a
declared question (the caller-input skill). Never invent it, and never save it to the account
unasked. Fill only the billing fields the card form shows; a card form that asks for part of an
address is no reason to ask the caller for the rest of the address. A save option the page
pre-selects, other than one that saves a card, is a question, as `AGENTS.md` says; in the tool,
an unset save option means off, not the page's default.

Choosing the delivery address and payment method is part of a checkout's job, even when the
account has saved ones the page pre-selects: take each from the input, such as which saved
address or a new one, or ask before the commit mark which to use (the writes skill). Never use
the page's selection silently. Offer each saved address and payment method as an
account-specific option as the caller-input skill says, and say in the labels
which one the page pre-selects. The cards to choose from are the account's saved cards and,
where the host fills a card and the site takes a typed one, the host's card; on a site that takes
only its saved cards, refuse the host's card with that reason before the commit mark. Untick a
box the page pre-ticks to save a card and read it back unticked, never asking about it. Take a
saved address or payment method the caller names as the caller-input skill says, asking rather
than refusing when it matches none or several, each option labeled with everything the page shows
for its entry so no two read alike. Read every saved address the page lists,
opening a list it collapses behind a control, and when checkout opens on its address step with
none selected, choose there the same way, never adding or editing an address to do so. Choose it
for this order only, never adding or
saving a card, leaving the saved entries and the account's defaults as they are, and when
the page shows that the choice changed a default, report it in its own output field (writes
skill). A checkout tool takes an optional input for whether to use the credits, gift card balances
and promotions the checkout applies or offers (the writes skill). When the caller leaves it unset,
ask before the commit mark, as for the payment method. A paid add-on within the tool's purpose,
such as a protection plan for the item bought, is an input or a question too. A paid membership,
subscription or trial the checkout offers is
outside its purpose: decline it without asking, never accept it without an input the caller set,
and handle its pop-up as conditional (the forms skill), since it shows only to some accounts. A panel the
site shows between the cart and checkout offering more items is conditional too: go on through
its own continue control, adding nothing.

## Minimums and refusals

When the site refuses the order as asked, such as an order under its minimum or an empty cart
at checkout, the tool returns the writes skill's refusal for a site's no, with the site's reason,
before its commit mark whenever the page shows the limit first. When the read before the first
pick finds problems with the caller's choices, such as an option its group does not list, more
picks than a group takes, or a short required group the tool does not ask about, refuse once with
`InvalidInput` for all of them, naming each group in the message with its reason, such as a short
group with the picks it has and the picks it needs, over passing on the site's generic words. When
one input holds the item's options, make it `field`, with each problem group's choices in
`available` as that input takes them, each starting with its group's name. A tool that asks for
missing picks instead (the core skill, "Configure, then read") asks for every short group in one
question, and for each short group a pick opens, in that question or right after the pick. A
tool or its repair never chooses or keeps an option the caller didn't give in an item's required
group, other than the group's default.
When the page shows a per-item minimum or limit that the quantity, with what the cart already
holds, falls outside, prefer refusing the same way before the add's commit mark, and name the
site's message about it among the answers of the add's wait as a refusal.
A purchase, through a cart's checkout or a product page's own buy button, that takes a limit of
the caller's, such as a maximum total, reads the final total, or the amount below when the page
shows none, and compares it before the order's commit mark, and
returns the refusal its output schema declares, `reason: "over_price_limit"`, giving the total
and the limit, before its first commit mark, or after only setting steps (`write.settings`),
rather than throwing it (the caller-input and writes skills). The context's `spendingCap`, when
set, is such a limit: refuse so as soon as the items the page shows total more than its `amount`
in its `currency`, giving that subtotal. Run each refusal of the
caller's own input as soon as the page shows what it needs, before any check of the page's
state that fails the run. Check only the
options the tool sets or the caller asked for, never every checked box, and never fail or refuse
because the page served one ticked. Before the purchase's final confirm, untick with one click
a free box the page serves ticked whose only effect is beyond the order: unticking it changes no
item, amount, delivery or payment, and the purchase goes through without it. Name each box
unticked so in the confirm's `order` as `unticked`, and one that
won't stay unticked as `selected`, leaving the caller to decide at the confirm. Read
any other preselected option, a radio or required choice included, except a membership,
subscription, trial or safety default the tool turns off, as page state and name it in `order` as
`selected`, rather than failing. Check the caller's limit against the amount the order charges
after credits, as the page shows it, before the purchase click. When the page shows each item's
price but no final total before it, check the limit against the goods price, each item's price
times its quantity, plus every shipping or other charge the page shows for the purchase, leaving
out tax and anything the page doesn't show yet, and refuse for the limit only when that amount is
over it; never require a full pricing summary for the limit. The confirm's `order` then gives that
amount as its `total`, with `noFinalTotal: true`, each shown charge on its own line, such as
`shipping` or `fees`, and no `tax`. Say plainly in a refusal or output that reports the amount that
it is not the full total and that tax isn't included, never calling it the order total.
When the caller set a limit and the page shows no final total and not every item's price, refuse
with `InvalidInput`, `field` the limit, before the purchase click.
Never add items, raise a quantity or change the
delivery method to meet a limit. While building, ask the
caller to revise or stop, as `AGENTS.md` says. When they stop, or their answer cannot be met
either, end with `report_blocked` and explain the site's limit: a build that only reached the
limit never completed the write, so it never publishes.

On the caller's no to a purchase's final confirm, prefer returning a refusal the output schema
declares (the writes skill) before the order's commit mark, with nothing ordered, over throwing: a
no is the caller's choice, not a failure.

An account's state can change the add or buy flow, so that its controls would change an open
order or a line already in the cart instead. A product already in the cart can show that line's
quantity control in place of its add control, so wait for either with `waitForOutcome` (the core
skill), not for the add control alone. Read that state before the commit mark. A buy control the
page replaces with one that adds the item to an open order is still the purchase: take it under
the buy's commit mark, and name in the confirm the order the item joins as that page shows
it. When the tool's
inputs cover that change, as its quantity does for a line already in the cart (Quantity, above),
continue, bringing a line whose quantity control shows in place of its add control to the earlier
quantity plus the input, or to the input, with that control under the add's commit mark; otherwise
return the writes skill's refusal for a site's no, naming the site's state, before the commit mark.

Where the build runs test cases (testing skill), prefer including an item already in the cart,
an item the site shows as unavailable, an item shown at a discounted price and an item the
site's search shows twice, and, for a checkout, a cart under the store's minimum, a store that is
closed or not delivering now, and a limit below the total. These are suggestions: a build that
can't find such a case on the site goes on without it.

An example item that is out of stock doesn't end the build. The tool returns that as the site's
refusal for the item, and the build publishes on it as the writes skill says.

An item or store that can't be ordered right now, such as a store that is closed or takes only
scheduled orders, or an item marked unavailable, often hides or relabels the add control, or
shows a dialog saying so, rather than showing an error. Read the store's and the item's state
before waiting for the add control, and return the state the site shows, in its own words,
before any commit mark, setting the address included, never pressing past such a dialog or
retrying. A state that lasts only for now, such as a store closed until it opens or not
delivering at this hour, is the writes skill's no for now, with its own reason code and the time
it takes orders again when the page shows one; one that lasts, such as an item the store no
longer sells, is the refusal for the item, as for one out of stock. A checkout checks
availability first, before its first commit mark and before asking its caller anything the page
doesn't need first, such as which payment method to use: that the store takes orders now and
that each item, quantity, time slot and delivery or pickup method can be had, as soon as the
page shows it. Never wait out a timeout for a control the page replaced. A prompt to check
availability shown in place of an answer is no answer: press it and read what the site then
shows. An item the store lists only on a menu it serves at other hours can't be ordered now:
return that as the writes skill's no for now, naming that menu and its hours.

When the order must take one of a service's tiers of speed, class or service level, take the
caller's choice from an optional input and keep it as given. A delivery speed left unset, or
asked for as "standard", takes the free option the page offers that arrives soonest, for each
shipment, in place of the tier the site presents as standard; with no free option, ask the caller
to choose among the offered options, each with its fee where the page shows it, and an option to
stop that orders nothing, rather than refusing. A paid option the page leaves
unselected beside the option chosen for that shipment is no reason to stop or ask. For any other tier left unset, choose the tier the
site presents as standard, not one sold as faster, larger or premium; when the site shows no
standard tier, ask the caller which to use.

An "earliest" pickup or delivery time moves with the clock: pick it in the step that places the
order, or right before the card fill when the host fills the card or picking it reloads the
checkout. When the site says that time is gone and offers the next one, the next one is still
the earliest. A time the caller names from a list that moves with the clock is a range: take the
earliest and latest times the caller accepts, and choose the first offered time between them.

In the step that places the order, name the site's reply to that order request and the order's
ID shown on the page as that wait's answers, beside the site's refusal and error messages, as the
writes skill says for a commit, and read the ID from the reply or the page it leaves. Prefer
passing a sign of progress that can show before them as that wait's `loading`, or as an outcome
whose key you name in `pending` as the writes skill says, over an answer that ends the wait.

## A checkout's inputs and output

Prefer building a checkout for any order a caller could place on the site, not only the
request's. The inputs and outputs below are good practice, not a must for every checkout: sites
differ, so take and return what this one offers.

Prefer taking as inputs what the site lets a caller choose, such as the items with their options
and quantities, with the unit for an item sold by weight or measure, pickup or delivery with its
place and time, and a tip. A limit input such as a maximum total is not needed when the host holds
the purchase to the context's `spendingCap`; keep any limit input the tool already takes and
check each limit that is set as "Minimums and refusals" says.
Take each as an input without asking the owner whether to, and list a branch the session did not
run as untested (publication skill).

Prefer returning what the site shows for the order placed, such as the order or confirmation
number and its status, the lines bought, the subtotal, fees, tax, tip and total charged, the
payment method as the page labels it, the pickup or delivery time and place, and any link to the
order's status: only fields the session's confirming step read filled for its own order, named and
typed as the core skill says.

Prefer returning each line bought with its quantity, its unit when the site sells it by weight or
measure, its unit price, with the unit it is per when the page shows one, and its line total, read
with `readPrice` in the currency the page shows (the core skill's output fields), and each fee, one the page
shows under a line included, as its own entry, by its name on the site and its amount, with the tip and any discount in their own
fields. Return each credit, gift card balance or promotion applied as its own entry the same way,
with the total before them and the amount charged after them. When the order leaves in the cart
a line of an item it bought, report that line. This output is a suggestion, separate from the `order` a
purchase's final confirm passes (the caller-input skill), which has its own fixed fields.

Prefer avoiding these, which fit the tool to the build's one order:

- a rule the request sets for that order, such as which item to pick or a price range, written
  into the code, the tool's name or its description: make it an input, with the request's value
  in `exampleInput`, or as its default only when the request states it for every call (the core
  skill);
- a value the page works out for that order, such as its total or a fee, written in as a
  constant, whether passed to `fillCard`, checked before the commit or used to find a control,
  such as a pay button labeled with it: read it in each run;
- an input made required that neither the site nor every caller needs, such as a second address
  line or a price limit, or a choice the site offers, such as an item's options, with no input. A
  costly choice the site pre-selects, such as a tip, still stays an input or a question (the
  writes skill).

## Description

The description states the decisions a caller needs to use the tool right (the publication
skill): that it acts on the signed-in account's cart or on the guest cart of the browser session
it declares, which its caller passes to the site's later tools, checks out as a guest or starts its
own guest cart that lives only inside one run, which no later call or person must find (such as a
tool that fills a cart and returns its quote), whether
quantity adds or sets, what it returns, and what it leaves out, such as placing the order.
