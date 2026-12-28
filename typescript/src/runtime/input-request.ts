import { Data, Either, Schema, type Effect } from "effect";
import { FileInput } from "./files.js";

/**
 * One way for a running mint, maintenance or run to ask its caller. A
 * request's questions are shown and answered together. A notice (something the person must do
 * outside the form) is a request whose one question is the `confirm` "Did you do it?". Every
 * surface (Dashboard, MCP, REST) answers through `validateAnswer`.
 */

/** A question's key in the request and in the answer. */
export const questionIdPattern = /^[a-z][a-z0-9_]{0,63}$/;
export const QuestionId = Schema.String.pipe(Schema.pattern(questionIdPattern));
/** The host's opaque name for an offered option; a script's or provider's own value stays private. */
const OptionId = Schema.String.pipe(Schema.pattern(/^[a-z0-9_]{1,64}$/));

const Label = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(256));
/** The longest prompt any question takes, in UTF-16 code units. */
export const longestPrompt = 2000;
const Prompt = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(longestPrompt));
const maximumOptions = 50;
const maximumQuestions = 8;
/** The longest free-text or secret answer any question accepts. */
export const maximumAnswerLength = 16_384;
const Length = Schema.Int.pipe(Schema.between(1, maximumAnswerLength));

/** An option as the minting agent proposes it. */
const ProposedOption = Schema.Struct({
  id: OptionId,
  label: Label,
  /**
   * A detail of the caller's own account, such as a saved card or a passenger. A host that masks
   * shows `maskedLabel` in place of its full label.
   */
  accountSpecific: Schema.optional(Schema.Boolean),
  maskedLabel: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64))),
});
export const InputOption = Schema.Struct({
  ...ProposedOption.fields,
  /**
   * Picking it is the caller's no to the write that asks, as a confirm's no is. Only a script
   * marks it, never the minting agent's own question.
   */
  declines: Schema.optional(Schema.Boolean),
});
export type InputOption = typeof InputOption.Type;

/** An option's label where a host masks: an account-specific one shows masked. */
export const publicOptionLabel = (option: InputOption) =>
  option.accountSpecific === true ? (option.maskedLabel ?? "••••") : option.label;

/** How the MCP form lists an offered option in a free-text field's description. */
export const listedOption = (option: InputOption, label: string) => `${option.id} (${label})`;

/** Folds case, accents and spacing, as `chooseOption` does, without its punctuation step. */
const foldedAnswer = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * The offered options a choice's own text repeats: text the owner was shown for it, its label,
 * masked label or listed MCP form entry ("id (label)"), ignoring accents, spacing and letter
 * case. A free-text field lists the options, so an owner may type or paste one back instead of
 * picking it. A bare id never counts: the Dashboard hides ids, so text equal to one (an owner's
 * carrier "O2" against a hidden `o2`) is the owner's own answer.
 */
export const optionsRepeatedBy = (options: readonly InputOption[], text: string) => {
  const said = foldedAnswer(text);
  return options.filter((option) =>
    [option.label, option.maskedLabel].some(
      (shown) =>
        shown !== undefined &&
        [shown, listedOption(option, shown)].some((offered) => foldedAnswer(offered) === said),
    ),
  );
};

const distinctIds = (options: ReadonlyArray<{ readonly id: string }>) =>
  new Set(options.map((option) => option.id)).size === options.length;
const distinctIdsMessage = { message: () => "option ids must be unique" };
const Options = Schema.Array(InputOption).pipe(
  Schema.minItems(1),
  Schema.maxItems(maximumOptions),
  Schema.filter(distinctIds, distinctIdsMessage),
);
const ProposedOptions = Schema.Array(ProposedOption).pipe(
  Schema.minItems(1),
  Schema.maxItems(maximumOptions),
  Schema.filter(distinctIds, distinctIdsMessage),
);

const base = { id: QuestionId, prompt: Prompt };
/** A question its asker lets the caller skip: an answer may leave it out (`validateAnswer`). */
const skippable = {
  optional: Schema.optional(
    Schema.Boolean.annotations({ description: "true when the caller may skip this question." }),
  ),
};
/** Whether the caller may skip the question, leaving it out of their answer. */
export const isOptional = (question: Question) =>
  "optional" in question && question.optional === true;
/**
 * The answer its asker recommends: the caller sees it, and an asker that goes on without an
 * answer takes it. It is never the caller's answer, so it consents to nothing.
 */
const choiceFields = {
  ...base,
  ...skippable,
  type: Schema.Literal("choice"),
  options: Options,
  recommended: Schema.optional(OptionId),
};
const multiChoiceFields = {
  ...base,
  ...skippable,
  type: Schema.Literal("multi_choice"),
  options: Options,
  minSelections: Schema.Int.pipe(Schema.between(0, maximumOptions)),
  maxSelections: Schema.Int.pipe(Schema.between(1, maximumOptions)),
  recommended: Schema.optional(Schema.Array(OptionId)),
};
const selectionsFitOptions = (question: {
  readonly minSelections: number;
  readonly maxSelections: number;
  readonly options: readonly InputOption[];
}) =>
  question.minSelections <= question.maxSelections &&
  question.maxSelections <= question.options.length;
const selectionsMessage = { message: () => "selection bounds must fit the options" };
/** A recommended choice names an offered option; a recommended multiple choice fits its bounds. */
const recommendationOffered = (question: {
  readonly options: readonly InputOption[];
  readonly recommended?: string | readonly string[] | undefined;
  readonly minSelections?: number | undefined;
  readonly maxSelections?: number | undefined;
}) => {
  const { recommended } = question;
  if (recommended === undefined) return true;
  const picks = typeof recommended === "string" ? [recommended] : recommended;
  return (
    new Set(picks).size === picks.length &&
    picks.every((id) => question.options.some((option) => option.id === id)) &&
    (question.minSelections ?? 1) <= picks.length &&
    picks.length <= (question.maxSelections ?? 1)
  );
};
const recommendationMessage = {
  message: () => "recommended must name offered options within the selection bounds",
};

/**
 * What the caller may write in their own words on a choice or a multiple choice. Every question
 * the minting agent asks allows both (`withOwnWords`); a script's choice allows its own text only
 * when it declares it, and a host question allows neither.
 */
const ownWords = {
  /**
   * The caller may answer with their own text: a choice's `{ other }` instead of an offered
   * option, a multiple choice's `other` as an option of their own beside or instead of the picks.
   * A multiple choice's `other` counts toward `minSelections`, never `maxSelections`, and stays
   * the caller's text even when it repeats an option.
   */
  allowOther: Schema.optional(Schema.Boolean),
  /** The caller may add `note`, their own clarification, beside the options they pick. */
  allowNote: Schema.optional(Schema.Boolean),
};
/**
 * What a sign-in question asks for, so a program that answers questions can tell them apart:
 * - `verification_code`: a code the site sent, or an authenticator app's code.
 * - `approve_on_another_device`: an approval the person gives outside the job, such as in the
 *   site's app or by opening an emailed link.
 * - `choose_sign_in_method`: how the site should confirm it's the person, such as text or email.
 * - `corrected_password`: the password again, after the site refused it.
 * - `corrected_username`: the email, phone, username or other identifier again, after the site
 *   refused it.
 * - `other`: any other sign-in question, such as a first login, a security answer or a link.
 */
export const SignInPurpose = Schema.Literal(
  "verification_code",
  "approve_on_another_device",
  "choose_sign_in_method",
  "corrected_password",
  "corrected_username",
  "other",
);
export type SignInPurpose = typeof SignInPurpose.Type;
/**
 * Where the site sent what a sign-in question asks for: a text message, an email, an
 * authenticator app, a notification in the site's app or on a device signed in to it, a WhatsApp
 * message or a voice call.
 */
export const SignInChannel = Schema.Literal(
  "text",
  "email",
  "authenticator",
  "app",
  "whatsapp",
  "voice",
);
export type SignInChannel = typeof SignInChannel.Type;
/** The longest destination a sign-in question names, as the site masked it. */
export const longestSignInDestination = 80;
/**
 * A host's sign-in question's purpose, and where known, its channel and the destination the site
 * showed, only in the masked form the site itself showed, such as `(•••) •••-1234`, on one line.
 * Only the host marks a question so, never the minting agent (`AgentRequest`) or a script
 * (`asksAsDeclared`).
 */
export const SignInAsk = Schema.Struct({
  purpose: SignInPurpose,
  channel: Schema.optional(SignInChannel),
  destination: Schema.optional(
    Schema.String.pipe(
      Schema.pattern(/^[^\r\n]*\S[^\r\n]*$/u),
      Schema.maxLength(longestSignInDestination),
    ),
  ),
});
export type SignInAsk = typeof SignInAsk.Type;
const signInField = { signIn: Schema.optional(SignInAsk) };
const ChoiceFields = Schema.Struct({ ...choiceFields, ...ownWords, ...signInField });
export const ChoiceQuestion = ChoiceFields.pipe(Schema.filter((question) => recommendationOffered(question), recommendationMessage));
const MultiChoiceFields = Schema.Struct({ ...multiChoiceFields, ...ownWords });
export const MultiChoiceQuestion = MultiChoiceFields.pipe(
  Schema.filter(selectionsFitOptions, selectionsMessage),
  Schema.filter((question) => recommendationOffered(question), recommendationMessage),
);
/**
 * A choice as the minting agent proposes it: whether the caller may answer in their own words is
 * the host's to say, never the agent's.
 */
const ProposedChoiceFields = Schema.Struct({ ...choiceFields, options: ProposedOptions });
export const ProposedChoiceQuestion = ProposedChoiceFields.pipe(
  Schema.filter((question) => recommendationOffered(question), recommendationMessage),
);
/** A multiple choice as the minting agent proposes it (see `ProposedChoiceQuestion`). */
const ProposedMultiChoiceFields = Schema.Struct({ ...multiChoiceFields, options: ProposedOptions });
export const ProposedMultiChoiceQuestion = ProposedMultiChoiceFields.pipe(
  Schema.filter(selectionsFitOptions, selectionsMessage),
  Schema.filter((question) => recommendationOffered(question), recommendationMessage),
);
export const TextQuestion = Schema.Struct({
  ...base,
  ...skippable,
  type: Schema.Literal("text"),
  maxLength: Schema.optional(Length),
  /** The text its asker recommends (see `choiceFields`). */
  recommended: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(maximumAnswerLength))),
  /**
   * What the text is, where a host treats it as it treats a username: a billing tax ID, which the
   * model and the site read as typed and a host keeps out of published files and saved records. A
   * number that also identifies a private person to a government is a `secret` question instead.
   */
  textKind: Schema.optional(
    Schema.Literal("tax_id").annotations({
      description: "Set tax_id when the answer is a billing tax ID.",
    }),
  ),
  ...signInField,
});
export const ConfirmQuestion = Schema.Struct({
  ...base,
  ...skippable,
  type: Schema.Literal("confirm"),
  /** A native prompt dialog's text, sent only when the caller confirms. */
  followUp: Schema.optional(
    Schema.Struct({
      prompt: Prompt,
      defaultText: Schema.optional(Schema.String.pipe(Schema.maxLength(maximumAnswerLength))),
    }),
  ),
  /**
   * The asker closes the question itself once what it asks about happens, as an off-page sign-in
   * approval's once the page shows it landed. Until then the caller's answer counts as ever.
   */
  closesOnItsOwn: Schema.optional(Schema.Boolean),
  ...signInField,
});
/**
 * A one-time code, a TOTP code, other private text or a part of a payment card; masked everywhere
 * downstream. A card part's handle goes only into a host card-fill step, never into source.
 */
export const SecretQuestion = Schema.Struct({
  ...base,
  ...skippable,
  type: Schema.Literal("secret"),
  secretKind: Schema.Literal(
    "one_time_code",
    "totp",
    "private_text",
    "card_number",
    "card_expiry",
    "card_cvc",
    "billing_postal_code",
  ),
  maxLength: Schema.optional(Length),
  /**
   * The caller may decline to give it (`{ declined: true }`), such as a private detail of their own
   * the site asks for. Only the host offers it, and a decline ends the build.
   */
  allowDecline: Schema.optional(Schema.Boolean),
  ...signInField,
});
export type SecretKind = typeof SecretQuestion.Type.secretKind;
/** A website login. Only the host raises it, and its answer goes only to the credential store. */
// These bounds also apply to caller-supplied credentials without a saved-login service.
const maximumCredentialUsernameLength = 1024;
const maximumCredentialPasswordLength = 16384;

export const CurrentLoginStep = Schema.Struct({
  identifierKinds: Schema.Array(
    Schema.Literal("username", "email", "phone", "account_number"),
  ).pipe(Schema.maxItems(4)),
  password: Schema.Boolean,
});
export type CurrentLoginStep = typeof CurrentLoginStep.Type;

export const CredentialQuestion = Schema.Struct({
  ...base,
  type: Schema.Literal("credential"),
  fields: Schema.Literal("username_password", "password"),
  reason: Schema.Literal("missing_credentials", "invalid_credentials", "credentials_expired"),
  /** The expected username, shown masked outside the owner's protected page. */
  username: Schema.optional(
    Schema.String.pipe(Schema.minLength(1), Schema.maxLength(maximumCredentialUsernameLength)),
  ),
  currentStep: Schema.optional(CurrentLoginStep),
  allowSave: Schema.Boolean,
  siteOrigin: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(2048)),
  /**
   * The gateway's offer on an eligible login (`passwordlessEligible`): the site may send a sign-in
   * code instead, so the answer may leave out the password. Saving requires `allowCodeSave`.
   */
  allowPasswordless: Schema.optional(Schema.Boolean),
  /** A verified mint may save a username-only login with explicit owner consent. */
  allowCodeSave: Schema.optional(Schema.Boolean),
  /**
   * The owner may answer without a login (`CredentialAnswer.declined`): they have no account on
   * the site, or want only what it shows signed out. Absent, a login is the only answer.
   */
  allowDecline: Schema.optional(Schema.Boolean),
  ...signInField,
});

/**
 * Whether a login may begin with only its username: a new unsaved login, never a saved login's
 * repair, which keeps its username and replaces only the password. The gateway also refuses such
 * an answer unless it accepts username-only logins (`allowPasswordless`).
 */
export const passwordlessEligible = (question: typeof CredentialQuestion.Type) =>
  question.currentStep === undefined &&
  question.fields === "username_password" &&
  question.allowSave;

/** The most inputs a hand-off may show beside the browser. */
export const maximumShownInputs = 20;
/** A top-level operation input's name, as a hand-off's `show_inputs` lists it. */
export const shownInputPattern = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/**
 * The operation inputs a hand-off may show beside the browser, by their top-level names: at most
 * `maximumShownInputs`, each once. A host never shows a secret or a file there, and masks as it
 * decides.
 */
export const ShownInputs = Schema.Array(
  Schema.String.pipe(Schema.pattern(shownInputPattern)),
).pipe(
  Schema.maxItems(maximumShownInputs),
  Schema.filter((names) => new Set(names).size === names.length, {
    message: () => "shown inputs must be unique",
  }),
);

/**
 * The run hands its live browser to a person, who does the task `prompt` describes, such as
 * reviewing a form before it is submitted, then marks it done (`{ done: true }`). The host shows
 * the page, the prompt and the inputs `show_inputs` names. It is the only question of its request,
 * which only a script or the host raises, and it waits up to `browserHandoffWaitMs`. A host that
 * cannot show the browser to a person fails the request with `Unavailable`, never answers it.
 */
export const BrowserHandoffQuestion = Schema.Struct({
  ...base,
  type: Schema.Literal("browser_handoff"),
  show_inputs: ShownInputs,
  ...signInField,
});

/**
 * A file the person attaches, which only a build asks for, on a host that takes file answers. The
 * answer is a reference the host resolves, such as an upload's id; the host keeps the bytes.
 */
export const FileQuestion = Schema.Struct({ ...base, ...skippable, type: Schema.Literal("file") });

export const Question = Schema.Union(
  ChoiceQuestion,
  MultiChoiceQuestion,
  TextQuestion,
  ConfirmQuestion,
  SecretQuestion,
  CredentialQuestion,
  BrowserHandoffQuestion,
  FileQuestion,
);
export type Question = typeof Question.Type;

/** An amount as the checkout shows it, in the order's currency, never a long number. */
export const Amount = Schema.String.pipe(Schema.pattern(/^\d{1,9}(?:\.\d{1,3})?$/u));
/** The longest item name an order shows, in UTF-16 code units. */
export const longestItemName = 200;
const ItemName = Schema.String.pipe(Schema.pattern(/\S/u), Schema.maxLength(longestItemName));
/** The most labels an order's `selected` or `unticked` lists. */
export const mostOrderLabels = 10;
/**
 * One line of an order: the item as the checkout names it, how many, its price each and the
 * line's total, as the checkout shows them. An item sold by weight or measure gives its `unit`,
 * its quantity in that unit and its price per unit.
 */
export const OrderItem = Schema.Struct({
  name: ItemName,
  /**
   * A whole number unless the item gives its `unit`; then up to three decimal places (checked in
   * OrderFacts).
   */
  quantity: Schema.Number.pipe(
    Schema.between(0.001, 99_999),
    Schema.filter((quantity) => Number(quantity.toFixed(3)) === quantity),
  ),
  unit: Schema.optional(
    Schema.Literal(
      "g",
      "kg",
      "mg",
      "oz",
      "lb",
      "ml",
      "L",
      "fl oz",
      "pt",
      "qt",
      "gal",
      "mm",
      "cm",
      "m",
      "in",
      "ft",
      "yd",
    ),
  ),
  price: Schema.optional(Amount),
  lineTotal: Schema.optional(Amount),
});
/** A fee the checkout charges, by its name there. */
export const OrderFee = Schema.Struct({ name: ItemName, amount: Amount });
/** A destination's city and state, with no digit, so no street, unit or ZIP. */
export const DeliveryTo = ItemName.pipe(Schema.pattern(/^\P{Nd}*$/u));
/**
 * How, when and where the order arrives, as the checkout shows them: a method, a date, the
 * destination's city and state (`to`, `DeliveryTo`), or any of them.
 */
export const OrderDelivery = Schema.Struct({
  method: Schema.optional(ItemName),
  date: Schema.optional(ItemName),
  to: Schema.optional(DeliveryTo),
}).pipe(
  Schema.filter(
    (delivery) =>
      delivery.method !== undefined || delivery.date !== undefined || delivery.to !== undefined,
    { message: () => "a delivery has a method, a date, a city and state, or several" },
  ),
);
/**
 * The facts of the order a purchase confirm asks about. Everyone who sees the request sees them,
 * so they hold nothing from the caller's own account but a delivery's city and state, never a
 * street address or a card. Fees, a discount and a tip go in their own fields.
 */
export const OrderFacts = Schema.Struct({
  currency: Schema.String.pipe(Schema.pattern(/^[A-Z]{3}$/u)),
  items: Schema.Array(OrderItem).pipe(
    Schema.minItems(1),
    Schema.maxItems(20),
    Schema.filter(
      (items) => items.every((item) => item.unit !== undefined || Number.isInteger(item.quantity)),
      { message: () => "each item has a whole quantity unless a unit" },
    ),
  ),
  discount: Schema.optional(Amount),
  fees: Schema.optional(Schema.Array(OrderFee).pipe(Schema.maxItems(10))),
  shipping: Schema.optional(Amount),
  /** One delivery, or one per shipment when the order ships in several. */
  delivery: Schema.optional(
    Schema.Union(
      OrderDelivery,
      Schema.Array(OrderDelivery).pipe(Schema.minItems(1), Schema.maxItems(10)),
    ),
  ),
  tax: Schema.optional(Amount),
  tip: Schema.optional(Amount),
  total: Amount,
  /**
   * The page shows no final total before the purchase click, so `total` is the goods price plus
   * the charges the page shows.
   */
  noFinalTotal: Schema.optional(Schema.Literal(true)),
  /** The labels of the options the page served preselected that the tool left as served. */
  selected: Schema.optional(Schema.Array(ItemName).pipe(Schema.maxItems(mostOrderLabels))),
  /** The labels of the boxes the page served ticked that the tool unticked before ordering. */
  unticked: Schema.optional(Schema.Array(ItemName).pipe(Schema.maxItems(mostOrderLabels))),
  /**
   * The card that pays or holds the order: one saved on the caller's account on the site, the one
   * the host fills (`fillCard`), or the one saved on the site with its security code typed from
   * the one the host fills (`site_saved_code`), for a site that asks to confirm that code. The
   * notice names it in the host's words (`orderCardLines`), so the question's prompt never does.
   * A host fills no card after a confirm that named the site's, and only that code after one that
   * named the site's with its code.
   */
  card: Schema.optional(Schema.Literal("site_saved", "host_filled", "site_saved_code")),
});
export type OrderFacts = typeof OrderFacts.Type;

/** How the notice names the order's card, by its source. */
const orderCardLines = {
  site_saved: "Card: a card saved on your account on this site.",
  host_filled: "Card: the payment card you gave for this run.",
  site_saved_code:
    "Card: a card saved on your account on this site, with its security code typed from the payment card you gave for this run.",
} as const satisfies Record<NonNullable<OrderFacts["card"]>, string>;

/**
 * An order's facts in the host's own words, as a request's notice shows them. Each item and fee
 * name, and a delivery's method, date and city and state, is quoted, so none reads as the host's
 * words. Each shipment's delivery follows the one before it after a semicolon. A line's total is
 * labeled, as in `(line total 14.97 USD)`, so it never reads as a price each. The options the page
 * served preselected (`selected`) and the boxes the tool unticked (`unticked`) each get a sentence
 * of their own right after the order line, outside any item's name. An order with none
 * of the later fields (`unit`, `lineTotal`, `discount`, `fees`, `tip`,
 * `delivery`, `noFinalTotal`, `card`, `selected`, `unticked`) reads exactly as it did before them. With `noFinalTotal`, its amount is never
 * called the total. Its card, when it names one, comes last.
 * With `unlabeledTotals: true`, a line's total reads as a tool on an earlier core wrote it,
 * `(14.97 USD)`, which a host still accepts (`asksAsDeclared`).
 */
export const orderNotice = (
  order: OrderFacts,
  options: { readonly unlabeledTotals?: boolean } = {},
) => {
  const money = (amount: string) => `${amount} ${order.currency}`;
  const items = order.items.map((item) =>
    [
      `${item.quantity}${item.unit === undefined ? "" : ` ${item.unit}`} × ${JSON.stringify(item.name)}`,
      ...(item.price === undefined
        ? []
        : [`at ${money(item.price)} ${item.unit === undefined ? "each" : `per ${item.unit}`}`]),
      ...(item.lineTotal === undefined
        ? []
        : [`(${options.unlabeledTotals === true ? "" : "line total "}${money(item.lineTotal)})`]),
    ].join(" "),
  );
  const fees = (order.fees ?? []).map((fee) => `${JSON.stringify(fee.name)} ${money(fee.amount)}`);
  const deliveries = (order.delivery === undefined ? [] : [order.delivery].flat()).map((delivery) =>
    [delivery.method, delivery.date]
      .flatMap((part) => (part === undefined ? [] : [JSON.stringify(part)]))
      .concat(delivery.to === undefined ? [] : [`to ${JSON.stringify(delivery.to)}`])
      .join(", "),
  );
  const labels = (heading: string, given: ReadonlyArray<string> | undefined) =>
    given === undefined || given.length === 0
      ? []
      : [`${heading}: ${given.map((label) => JSON.stringify(label)).join("; ")}.`];
  return [
    `Order: ${items.join("; ")}.`,
    ...labels("Selected on the page", order.selected),
    ...labels("Unticked before ordering", order.unticked),
    ...(order.discount === undefined ? [] : [`Discount: ${money(order.discount)}.`]),
    ...(fees.length === 0 ? [] : [`Fees: ${fees.join("; ")}.`]),
    ...(order.shipping === undefined ? [] : [`Shipping: ${money(order.shipping)}.`]),
    ...(deliveries.length === 0 ? [] : [`Delivery: ${deliveries.join("; ")}.`]),
    ...(order.tax === undefined ? [] : [`Tax: ${money(order.tax)}.`]),
    ...(order.tip === undefined ? [] : [`Tip: ${money(order.tip)}.`]),
    order.noFinalTotal === true
      ? `No final total is shown before this purchase; the amount below is the goods price plus the charges the site shows. Amount: ${money(order.total)}.`
      : `Total: ${money(order.total)}.`,
    ...(order.card === undefined ? [] : [orderCardLines[order.card]]),
  ].join(" ");
};

/** Who raised the request; it decides deterministically where the answer goes. */
export const InputSource = Schema.Literal("kernel_auth", "agent", "script", "system");
export type InputSource = typeof InputSource.Type;

export const InputRequest = Schema.Struct({
  id: Schema.UUID,
  source: InputSource,
  /** Host-private binding of an existing login-field save offer to its actual questions. */
  savedLoginFieldSave: Schema.optional(
    Schema.Struct({
      valueQuestionIds: Schema.Array(QuestionId).pipe(
        Schema.minItems(1),
        Schema.maxItems(maximumQuestions),
      ),
      consentQuestionId: QuestionId,
    }),
  ),
  notice: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(16_384))),
  /** A script's purchase confirm: its order's facts, which its notice shows (`orderNotice`). */
  order: Schema.optional(OrderFacts),
  questions: Schema.Array(Question).pipe(
    Schema.minItems(1),
    Schema.maxItems(maximumQuestions),
    Schema.filter(
      (questions) => new Set(questions.map((question) => question.id)).size === questions.length,
      { message: () => "question ids must be unique" },
    ),
  ),
}).pipe(
  Schema.filter(
    (request) =>
      request.source === "system" ||
      !request.questions.some((question) => question.type === "credential"),
    { message: () => "only the host asks for a login" },
  ),
  Schema.filter(
    (request) =>
      !request.questions.some((question) => question.type === "browser_handoff") ||
      ((request.source === "script" || request.source === "system") &&
        request.questions.length === 1),
    {
      message: () => "a browser hand-off is the only question of a script's or the host's request",
    },
  ),
  Schema.filter(
    (request) => {
      const save = request.savedLoginFieldSave;
      if (save === undefined) return true;
      if (request.source !== "system" && request.source !== "kernel_auth") return false;
      const consent = request.questions.find((question) => question.id === save.consentQuestionId);
      return (
        consent?.type === "confirm" &&
        consent.followUp === undefined &&
        new Set(save.valueQuestionIds).size === save.valueQuestionIds.length &&
        save.valueQuestionIds.every((id) =>
          request.questions.some(
            (question) =>
              question.id === id && ["text", "secret", "choice"].includes(question.type),
          ),
        )
      );
    },
    { message: () => "a field-save offer must name the host's value questions and consent" },
  ),
);
export type InputRequest = typeof InputRequest.Type;

/** The question every notice asks once the person has acted outside the form. */
const noticeQuestionId = "done";
/** A notice: `message` says what to do outside the form; the person then confirms yes or no. */
export const noticeRequest = (id: string, source: InputSource, message: string): InputRequest => ({
  id,
  source,
  notice: message,
  questions: [{ id: noticeQuestionId, type: "confirm", prompt: "Did you do it?" }],
});

const Text = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(maximumAnswerLength));
const ChoiceAnswer = Schema.Union(
  OptionId,
  Schema.Struct({ other: Text }),
  Schema.Struct({ option: OptionId, note: Schema.optional(Text) }),
);
const MultiChoiceAnswer = Schema.Union(
  Schema.Array(OptionId),
  Schema.Struct({
    options: Schema.Array(OptionId),
    other: Schema.optional(Text),
    note: Schema.optional(Text),
  }),
);
/** A hand-off's answer, which the host writes once the person marks the step done. */
export const BrowserHandoffAnswer = Schema.Struct({ done: Schema.Literal(true) });
export type BrowserHandoffAnswer = typeof BrowserHandoffAnswer.Type;
const ConfirmAnswer = Schema.Struct({
  confirmed: Schema.Boolean,
  text: Schema.optional(Schema.String.pipe(Schema.maxLength(maximumAnswerLength))),
});
/**
 * The owner's answer to a login request when they will not give one: they have no account on the
 * site (`no_account`), or want only what the site shows signed out (`public_only`).
 */
export const LoginDecline = Schema.Literal("no_account", "public_only");
export type LoginDecline = typeof LoginDecline.Type;

export const CredentialAnswer = Schema.Struct({
  identifierKind: Schema.optional(Schema.Literal("username", "email", "phone", "account_number")),
  username: Schema.optional(
    Schema.String.pipe(Schema.minLength(1), Schema.maxLength(maximumCredentialUsernameLength)),
  ),
  password: Schema.optional(
    Schema.String.pipe(Schema.minLength(1), Schema.maxLength(maximumCredentialPasswordLength)),
  ),
  saveLogin: Schema.Boolean,
  /**
   * The owner declined to give a login, where the question offers it (`allowDecline`): the
   * answer then holds no identifier or password and saves nothing.
   */
  declined: Schema.optional(LoginDecline),
});
export type CredentialAnswer = typeof CredentialAnswer.Type;

/** The caller's answer to every question of one request, keyed by question id. */
export const InputAnswers = Schema.Record({ key: QuestionId, value: Schema.Unknown });
export type InputAnswers = Readonly<Record<string, unknown>>;

/**
 * A choice's validated answer: an offered option's id, the caller's own text instead of one, or
 * an option with the caller's note.
 */
export type ChoiceValue =
  string | { readonly other: string } | { readonly option: string; readonly note: string };
/**
 * A multiple choice's validated answer: the picked options' ids, or with the caller's own option
 * (`other`) or note beside them.
 */
export type MultiChoiceValue =
  | readonly string[]
  | {
      readonly options: readonly string[];
      readonly other?: string;
      readonly note?: string;
    };

/** The offered option a choice's answer picks, if it picks one rather than giving own text. */
export const pickedOption = (value: ChoiceValue): string | undefined =>
  typeof value === "string" ? value : "option" in value ? value.option : undefined;

/** A validated answer, typed by its question. */
export type ValidAnswer =
  | { readonly type: "choice"; readonly value: ChoiceValue }
  | { readonly type: "multi_choice"; readonly value: MultiChoiceValue }
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "confirm"; readonly value: typeof ConfirmAnswer.Type }
  | { readonly type: "secret"; readonly value: string }
  | { readonly type: "credential"; readonly value: CredentialAnswer }
  | { readonly type: "browser_handoff"; readonly value: BrowserHandoffAnswer }
  | { readonly type: "file"; readonly value: string };
export type ValidAnswers = Readonly<Record<string, ValidAnswer>>;

export class InvalidAnswer extends Data.TaggedError("InvalidAnswer")<{
  readonly questionId?: string;
  readonly reason:
    | "missing_answer"
    | "unexpected_answer"
    | "malformed"
    | "unoffered_option"
    | "other_not_allowed"
    | "note_not_allowed"
    | "selection_bounds"
    | "too_long"
    | "username_not_allowed"
    | "password_required";
}> {}

const decodeAs = <A, I>(schema: Schema.Schema<A, I>, value: unknown) =>
  Schema.decodeUnknownEither(schema, { onExcessProperty: "error" })(value);

const validateOne = (
  question: Question,
  value: unknown,
): Either.Either<ValidAnswer, InvalidAnswer> => {
  const invalid = (reason: InvalidAnswer["reason"]) =>
    Either.left(new InvalidAnswer({ questionId: question.id, reason }));
  const offered = (id: string) =>
    question.type === "choice" || question.type === "multi_choice"
      ? question.options.some((option) => option.id === id)
      : false;
  switch (question.type) {
    case "choice": {
      const decoded = decodeAs(ChoiceAnswer, value);
      if (Either.isLeft(decoded)) return invalid("malformed");
      const answer = decoded.right;
      if (typeof answer === "string" || "option" in answer) {
        const option = typeof answer === "string" ? answer : answer.option;
        const note = typeof answer === "string" ? undefined : answer.note;
        if (!offered(option)) return invalid("unoffered_option");
        if (note !== undefined && question.allowNote !== true) return invalid("note_not_allowed");
        return Either.right({
          type: "choice",
          value: note === undefined ? option : { option, note },
        });
      }
      if (question.allowOther !== true) return invalid("other_not_allowed");
      // Own text that repeats exactly one offered option picks it.
      const [repeated, ...more] = optionsRepeatedBy(question.options, answer.other);
      return Either.right({
        type: "choice",
        value: repeated !== undefined && more.length === 0 ? repeated.id : { other: answer.other },
      });
    }
    case "multi_choice": {
      const decoded = decodeAs(MultiChoiceAnswer, value);
      if (Either.isLeft(decoded)) return invalid("malformed");
      const {
        options: selected,
        other,
        note,
      } = "options" in decoded.right ? decoded.right : { options: decoded.right };
      if (new Set(selected).size !== selected.length) return invalid("malformed");
      if (!selected.every(offered)) return invalid("unoffered_option");
      if (other !== undefined && question.allowOther !== true) return invalid("other_not_allowed");
      if (note !== undefined && question.allowNote !== true) return invalid("note_not_allowed");
      // An option of the caller's own counts toward the least they must choose.
      const chosen = selected.length + (other === undefined ? 0 : 1);
      if (chosen < question.minSelections || selected.length > question.maxSelections)
        return invalid("selection_bounds");
      return Either.right({
        type: "multi_choice",
        value:
          other === undefined && note === undefined
            ? selected
            : {
                options: selected,
                ...(other === undefined ? {} : { other }),
                ...(note === undefined ? {} : { note }),
              },
      });
    }
    case "text":
    case "secret": {
      const decoded = decodeAs(Text, value);
      if (Either.isLeft(decoded)) return invalid("malformed");
      if (decoded.right.length > (question.maxLength ?? maximumAnswerLength))
        return invalid("too_long");
      return Either.right({ type: question.type, value: decoded.right });
    }
    case "confirm": {
      const decoded = decodeAs(ConfirmAnswer, value);
      if (Either.isLeft(decoded)) return invalid("malformed");
      if (decoded.right.text !== undefined && (!question.followUp || !decoded.right.confirmed))
        return invalid("unexpected_answer");
      return Either.right({ type: "confirm", value: decoded.right });
    }
    case "credential": {
      const decoded = decodeAs(CredentialAnswer, value);
      if (Either.isLeft(decoded)) return invalid("malformed");
      // A decline is the whole answer: no login, nothing saved, and only where it is offered.
      if (decoded.right.declined !== undefined) {
        if (question.allowDecline !== true) return invalid("unexpected_answer");
        const { username, password, identifierKind, saveLogin } = decoded.right;
        if (username !== undefined || password !== undefined || identifierKind !== undefined)
          return invalid("unexpected_answer");
        if (saveLogin) return invalid("unexpected_answer");
        return Either.right({ type: "credential", value: decoded.right });
      }
      if (question.fields === "password" && decoded.right.username !== undefined)
        return invalid("username_not_allowed");
      if (question.fields === "username_password" && decoded.right.username === undefined)
        return invalid("malformed");
      if (decoded.right.saveLogin && !question.allowSave) return invalid("unexpected_answer");
      if (question.currentStep !== undefined) {
        const { identifierKinds, password } = question.currentStep;
        const kind =
          decoded.right.identifierKind ??
          (identifierKinds.length === 1 ? identifierKinds[0] : undefined);
        if (identifierKinds.length > 0 && (kind === undefined || !identifierKinds.includes(kind)))
          return invalid("unoffered_option");
        if (identifierKinds.length === 0 && decoded.right.identifierKind !== undefined)
          return invalid("unexpected_answer");
        if (password && decoded.right.password === undefined) return invalid("password_required");
        if (!password && decoded.right.password !== undefined) return invalid("unexpected_answer");
        return Either.right({ type: "credential", value: decoded.right });
      }
      if (decoded.right.identifierKind !== undefined) return invalid("unexpected_answer");
      if (
        decoded.right.password === undefined &&
        (!passwordlessEligible(question) ||
          (decoded.right.saveLogin && question.allowCodeSave !== true))
      )
        return invalid("password_required");
      return Either.right({ type: "credential", value: decoded.right });
    }
    case "browser_handoff": {
      const decoded = decodeAs(BrowserHandoffAnswer, value);
      if (Either.isLeft(decoded)) return invalid("malformed");
      return Either.right({ type: "browser_handoff", value: decoded.right });
    }
    case "file": {
      const decoded = decodeAs(FileInput, value);
      if (Either.isLeft(decoded)) return invalid("malformed");
      return Either.right({ type: "file", value: decoded.right });
    }
  }
};

/** The caller's answer declining a secret question that offers it (`allowDecline`). */
const SecretDecline = Schema.Struct({ declined: Schema.Literal(true) });
const offersDecline = (question: Question) =>
  question.type === "secret" && question.allowDecline === true;
const declines = (question: Question, value: unknown) =>
  offersDecline(question) && Either.isRight(decodeAs(SecretDecline, value));

/**
 * The one validator of an answer against its request: every question but those the caller skipped
 * (`isOptional`), nothing else. A declined secret (`allowDecline`) is left out of the valid answers,
 * and since it ends the build, the answer may then leave out the request's other questions too,
 * but each other secret that offers the decline is still answered or declined.
 */
export const validateAnswer = (
  request: InputRequest,
  answers: unknown,
): Either.Either<ValidAnswers, InvalidAnswer> => {
  const decoded = decodeAs(InputAnswers, answers);
  if (Either.isLeft(decoded)) return Either.left(new InvalidAnswer({ reason: "malformed" }));
  const given = decoded.right;
  const unexpected = Object.keys(given).find(
    (id) => !request.questions.some((question) => question.id === id),
  );
  if (unexpected !== undefined)
    return Either.left(new InvalidAnswer({ questionId: unexpected, reason: "unexpected_answer" }));
  const declining = request.questions.some((question) => declines(question, given[question.id]));
  const valid: Record<string, ValidAnswer> = {};
  for (const question of request.questions) {
    if (!Object.hasOwn(given, question.id)) {
      if (isOptional(question) || (declining && !offersDecline(question))) continue;
      return Either.left(new InvalidAnswer({ questionId: question.id, reason: "missing_answer" }));
    }
    if (declines(question, given[question.id])) continue;
    const checked = validateOne(question, given[question.id]);
    if (Either.isLeft(checked)) return Either.left(checked.left);
    valid[question.id] = checked.right;
  }
  return Either.right(valid);
};

/**
 * The secret questions the caller declined (`allowDecline`), from the answers `validateAnswer`
 * returned: those it left out that the caller could not skip.
 */
export const declinedQuestions = (
  request: Pick<InputRequest, "questions">,
  answers: ValidAnswers,
) =>
  request.questions.filter(
    (question) =>
      question.type === "secret" &&
      question.allowDecline === true &&
      !isOptional(question) &&
      !Object.hasOwn(answers, question.id),
  );

/**
 * Whether a question's answer is protected: a secret or a website login, which goes only to the
 * broker or the credential store, or a browser hand-off, which only the owner's protected page
 * answers, since the person there holds the signed-in browser and may type secrets into it. Every
 * other answer is a plain business answer.
 */
export const isProtectedQuestion = (question: Question) =>
  question.type === "secret" ||
  question.type === "credential" ||
  question.type === "browser_handoff";

/**
 * The longest any other request waits: Kernel waits about ten minutes for one step's input, and
 * nothing parks, so every source shares this one bound, except a browser hand-off's.
 */
export const maximumInputWaitMs = 10 * 60_000;

/**
 * The longest a browser hand-off waits for the person to finish the step. It may outlast the
 * provider's ten-minute wait for one step's input because the host, not the provider, holds the
 * browser while the person works: a host keeps the browser session alive for the whole wait, with
 * any idle timeout longer than this bound.
 */
export const browserHandoffWaitMs = 30 * 60_000;

/** Whether a request hands the browser to a person. */
export const isBrowserHandoff = (request: InputRequest) =>
  request.questions.some((question) => question.type === "browser_handoff");

/** How long a request waits for its answer: a hand-off `browserHandoffWaitMs`, any other less. */
export const inputWaitMs = (request: InputRequest): number =>
  isBrowserHandoff(request) ? browserHandoffWaitMs : maximumInputWaitMs;

/**
 * Whether an artifact's declared script questions (its `questions`, by id) include a browser
 * hand-off, so a run of it may hand its browser to a person. A host that shows the browser only
 * when it starts one with a visible window reads this before it launches the run.
 */
export const handsOff = (questions: Readonly<Record<string, unknown>> | undefined): boolean =>
  questions !== undefined &&
  Object.values(questions).some(
    (declaration) =>
      typeof declaration === "object" &&
      declaration !== null &&
      Reflect.get(declaration, "type") === "browser_handoff",
  );

/**
 * `NoResponse`: the window ended unanswered, and the job fails as `no_response`. The others
 * mean the request could not be asked or its answer could not be used.
 */
/**
 * `Refused`: Guardian did not allow the request, so nobody was asked. `Invalid`: the host could not
 * accept the request as asked. `Unavailable`: the host could not review, deliver or read it.
 */
export class InputRequestFailure extends Data.TaggedError("InputRequestFailure")<{
  readonly code: "NoResponse" | "Unavailable" | "Unauthorized" | "Invalid" | "Refused";
  /** The host step that failed, for the full failure record. */
  readonly operation?: string;
  /** The failure behind it, kept for the full failure record. */
  readonly cause?: unknown;
  /**
   * The host's own sentence when it could not answer a question itself and asked nobody, such as
   * a code text that never came. Only an autofill sign-in waits on one: a mint's screen refuses
   * with it, telling the minter, and a run's replay fails on it.
   */
  readonly hostReason?: string;
}> {}

/** Bounds a source puts on one request. */
export interface AskBounds {
  /** The source's own end, such as a provider step's expiry or a native dialog's. */
  readonly sourceEndsAt?: number;
  /**
   * Completes when the source no longer needs the answer, as when Kernel moves past the step;
   * the request then closes and the asker fails with `InputSuperseded`.
   */
  readonly superseded?: Effect.Effect<void, InputRequestFailure>;
  /**
   * Told once the request is open to its caller, with its deadline: a new one once published, a
   * rejoined one with the expiry it already had. A request its saved answers settle never opens.
   */
  readonly opened?: (request: {
    readonly requestId: string;
    readonly expiresAt: string;
    readonly rejoined: boolean;
  }) => Effect.Effect<void>;
  /**
   * A script's step had, by its journal when it asked, made no browser call or left every commit
   * step it declares unsent, so it can't have placed an order yet. Absent when it may have, or the
   * source can't tell; an owner's yes to an order then answers no purchase confirm it asks.
   */
  readonly commitsUnsent?: true;
}

export class InputSuperseded extends Data.TaggedError("InputSuperseded")<{}> {}

/**
 * The one way a job asks its caller. It resolves with every question answered but those the caller
 * skipped, or fails.
 */
export type InputAsker = ((
  request: InputRequest,
  bounds?: AskBounds,
) => Effect.Effect<ValidAnswers, InputRequestFailure | InputSuperseded>) & {
  /**
   * Reads back the secrets the caller already gave to these requests of the job, registering
   * them with the job's broker, for a worker that took over a step they answered. Returns the
   * secret values.
   */
  readonly recoverSecrets?: (
    requestIds: readonly string[],
  ) => Effect.Effect<readonly string[], InputRequestFailure>;
};
