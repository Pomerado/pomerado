import { Effect, Either, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { asksAsDeclared } from "../../src/execution/declared-questions.js";
import { OrderFacts, orderNotice, type InputRequest } from "../../src/runtime/input-request.js";
import { makeScriptInput, type ScriptQuestionDeclarations } from "../../src/runtime/script-input.js";

const decodeOrder = Schema.decodeUnknownEither(OrderFacts, { onExcessProperty: "error" });
const decoded = (order: unknown) => {
  const result = decodeOrder(order);
  if (Either.isLeft(result)) throw new Error(String(result.left));
  return result.right;
};
const refused = (order: unknown) => Either.isLeft(decodeOrder(order));

describe("an order's notice", () => {
  // A host on a later core recomputes the notice of a tool on an earlier one and compares the two,
  // so an order of the earlier shape keeps its exact words.
  it("keeps the exact words for an order of the earlier shape", () => {
    expect(
      orderNotice(
        decoded({
          currency: "USD",
          items: [{ name: "Synthetic lamp", quantity: 1, price: "12.00" }],
          total: "12.00",
        }),
      ),
    ).toBe('Order: 1 × "Synthetic lamp" at 12.00 USD each. Total: 12.00 USD.');
    expect(
      orderNotice(
        decoded({
          currency: "EUR",
          items: [
            { name: 'Synthetic "cable"', quantity: 2, price: "4.50" },
            { name: "Café mug", quantity: 99_999, price: "0.001" },
          ],
          shipping: "0.00",
          tax: "0.81",
          total: "9.81",
        }),
      ),
    ).toBe(
      'Order: 2 × "Synthetic \\"cable\\"" at 4.50 EUR each; 99999 × "Café mug" at 0.001 EUR each. Shipping: 0.00 EUR. Tax: 0.81 EUR. Total: 9.81 EUR.',
    );
    expect(
      orderNotice(
        decoded({
          currency: "GBP",
          items: [{ name: "Synthetic kettle", quantity: 3, price: "20" }],
          tax: "12",
          total: "72",
        }),
      ),
    ).toBe('Order: 3 × "Synthetic kettle" at 20 GBP each. Tax: 12 GBP. Total: 72 GBP.');
  });

  it("shows each line's total, a measured quantity, fees, a discount and a tip", () => {
    expect(
      orderNotice(
        decoded({
          currency: "USD",
          items: [
            { name: "Synthetic shake", quantity: 3, price: "4.99", lineTotal: "14.97" },
            { name: "Synthetic pears", quantity: 1.25, unit: "lb", price: "3.49", lineTotal: "4.36" },
            { name: "Synthetic rope", quantity: 2, unit: "m", price: "1.10" },
          ],
          discount: "2.00",
          fees: [
            { name: "Service fee", amount: "2.99" },
            { name: "Delivery fee", amount: "0.00" },
          ],
          shipping: "0.00",
          tax: "1.20",
          tip: "3.00",
          total: "26.72",
        }),
      ),
    ).toBe(
      'Order: 3 × "Synthetic shake" at 4.99 USD each (line total 14.97 USD); 1.25 lb × "Synthetic pears" at 3.49 USD per lb (line total 4.36 USD); 2 m × "Synthetic rope" at 1.10 USD per m. Discount: 2.00 USD. Fees: "Service fee" 2.99 USD; "Delivery fee" 0.00 USD. Shipping: 0.00 USD. Tax: 1.20 USD. Tip: 3.00 USD. Total: 26.72 USD.',
    );
  });

  // A checkout that shows only a line's total, such as for an item sold by weight, never has the
  // tool work out a rounded price each.
  it("shows a line by its total alone when the checkout shows no price each", () => {
    expect(
      orderNotice(
        decoded({
          currency: "USD",
          items: [
            { name: "Synthetic shake", quantity: 3, lineTotal: "14.97" },
            { name: "Synthetic pears", quantity: 1.25, unit: "lb", lineTotal: "4.36" },
          ],
          fees: [],
          total: "19.33",
        }),
      ),
    ).toBe(
      'Order: 3 × "Synthetic shake" (line total 14.97 USD); 1.25 lb × "Synthetic pears" (line total 4.36 USD). Total: 19.33 USD.',
    );
  });
});

describe("an order's preselected and unticked options", () => {
  const lamp = {
    currency: "USD",
    items: [{ name: "Synthetic lamp", quantity: 1, price: "12.00" }],
    total: "12.00",
  };

  // A long item name fills its own 200 characters, so the options the page served get sentences
  // of their own, never a place inside the item's name.
  it("names them in their own sentences after the order line, outside the item name's cap", () => {
    const title = "x".repeat(200);
    expect(
      orderNotice(
        decoded({
          ...lamp,
          items: [{ name: title, quantity: 1, price: "12.00" }],
          selected: ["Synthetic one-year plan", 'Gift "receipt"'],
          unticked: ["Share my details with a synthetic partner"],
          shipping: "0.00",
        }),
      ),
    ).toBe(
      `Order: 1 × "${title}" at 12.00 USD each. Selected on the page: "Synthetic one-year plan"; "Gift \\"receipt\\"". Unticked before ordering: "Share my details with a synthetic partner". Shipping: 0.00 USD. Total: 12.00 USD.`,
    );
    expect(orderNotice(decoded({ ...lamp, unticked: ["Save this card"] }))).toBe(
      'Order: 1 × "Synthetic lamp" at 12.00 USD each. Unticked before ordering: "Save this card". Total: 12.00 USD.',
    );
    expect(orderNotice(decoded({ ...lamp, selected: [], unticked: [] }))).toBe(
      'Order: 1 × "Synthetic lamp" at 12.00 USD each. Total: 12.00 USD.',
    );
  });

  it("take up to ten labels each, each one line of up to 200 characters", () => {
    const labels = (count: number) => Array.from({ length: count }, (_, at) => `Synthetic box ${at}`);
    for (const field of ["selected", "unticked"]) {
      expect(refused({ ...lamp, [field]: labels(10) })).toBe(false);
      expect(refused({ ...lamp, [field]: labels(11) })).toBe(true);
      expect(refused({ ...lamp, [field]: ["x".repeat(200)] })).toBe(false);
      expect(refused({ ...lamp, [field]: ["x".repeat(201)] })).toBe(true);
      expect(refused({ ...lamp, [field]: [" "] })).toBe(true);
      expect(refused({ ...lamp, [field]: "Synthetic box" })).toBe(true);
    }
  });
});

describe("an order's card", () => {
  const table = {
    currency: "USD",
    items: [{ name: "Synthetic table for 2", quantity: 1, price: "0" }],
    total: "0",
  };

  // The host, never the tool, says which card pays or holds the order, so a tool can't name the
  // site's saved card on a run that fills another.
  it("names the card that pays or holds the order in the host's words, last", () => {
    expect(orderNotice(decoded({ ...table, card: "site_saved" }))).toBe(
      'Order: 1 × "Synthetic table for 2" at 0 USD each. Total: 0 USD. Card: a card saved on your account on this site.',
    );
    expect(orderNotice(decoded({ ...table, card: "host_filled" }))).toBe(
      'Order: 1 × "Synthetic table for 2" at 0 USD each. Total: 0 USD. Card: the payment card you gave for this run.',
    );
    expect(orderNotice(decoded({ ...table, card: "site_saved_code" }))).toBe(
      'Order: 1 × "Synthetic table for 2" at 0 USD each. Total: 0 USD. Card: a card saved on your account on this site, with its security code typed from the payment card you gave for this run.',
    );
    expect(orderNotice(decoded(table))).toBe(
      'Order: 1 × "Synthetic table for 2" at 0 USD each. Total: 0 USD.',
    );
    expect(refused({ ...table, card: "wallet" })).toBe(true);
    expect(refused({ ...table, card: "Visa ending 1002" })).toBe(true);
  });
});

describe("an order's delivery", () => {
  // A changed delivery method or date then reads as another order, so a confirm's earlier yes
  // never answers it.
  it("shows how and when the order arrives, as the checkout shows them", () => {
    const lamp = {
      currency: "USD",
      items: [{ name: "Synthetic lamp", quantity: 1, price: "12.00" }],
    };
    expect(
      orderNotice(
        decoded({
          ...lamp,
          shipping: "5.00",
          delivery: { method: "Standard shipping", date: "Tue, Dec 2" },
          total: "17.00",
        }),
      ),
    ).toBe(
      'Order: 1 × "Synthetic lamp" at 12.00 USD each. Shipping: 5.00 USD. Delivery: "Standard shipping", "Tue, Dec 2". Total: 17.00 USD.',
    );
    expect(orderNotice(decoded({ ...lamp, delivery: { method: "Pickup" }, total: "12.00" }))).toBe(
      'Order: 1 × "Synthetic lamp" at 12.00 USD each. Delivery: "Pickup". Total: 12.00 USD.',
    );
    expect(orderNotice(decoded({ ...lamp, delivery: { date: "Dec 2-4" }, total: "12.00" }))).toBe(
      'Order: 1 × "Synthetic lamp" at 12.00 USD each. Delivery: "Dec 2-4". Total: 12.00 USD.',
    );
  });

  it("takes a method, a date, a city and state or several, each one line of up to 200 characters, never none", () => {
    const order = (delivery: unknown) => ({
      currency: "USD",
      items: [{ name: "Synthetic item", quantity: 1, price: "1.00" }],
      delivery,
      total: "1.00",
    });
    expect(refused(order({}))).toBe(true);
    expect(refused(order({ method: " " }))).toBe(true);
    expect(refused(order({ date: "x".repeat(201) }))).toBe(true);
    expect(refused(order({ method: "Pickup", window: "9-11" }))).toBe(true);
    expect(refused(order({ method: "x".repeat(200) }))).toBe(false);
    expect(refused(order({ method: "Express", date: "Tomorrow" }))).toBe(false);
    expect(refused(order({ to: "Exampleton, CA" }))).toBe(false);
    expect(refused(order({ to: "Exampleton, CA 90001" }))).toBe(true);
  });
});

describe("an order's facts", () => {
  const order = (item: object, more: object = {}) => ({
    currency: "USD",
    items: [{ name: "Synthetic item", ...item }],
    total: "1.00",
    ...more,
  });

  it("take a whole quantity, or one of up to three decimal places with its unit", () => {
    expect(refused(order({ quantity: 1.5, price: "1.00" }))).toBe(true);
    expect(refused(order({ quantity: 0, unit: "kg", price: "1.00" }))).toBe(true);
    expect(refused(order({ quantity: 0.0005, unit: "kg", price: "1.00" }))).toBe(true);
    expect(refused(order({ quantity: 1.2345, unit: "kg", price: "1.00" }))).toBe(true);
    expect(refused(order({ quantity: 100_000, unit: "kg", price: "1.00" }))).toBe(true);
    expect(refused(order({ quantity: 1.5, unit: "bunch", price: "1.00" }))).toBe(true);
    expect(refused(order({ quantity: 0.001, unit: "kg", price: "1.00" }))).toBe(false);
    expect(refused(order({ quantity: 2.345, unit: "fl oz", price: "1.00" }))).toBe(false);
    expect(refused(order({ quantity: 99_999, unit: "yd", price: "1.00" }))).toBe(false);
    expect(refused(order({ quantity: 1.5, unit: "L", price: "1.00" }))).toBe(false);
    expect(refused(order({ quantity: 1.5, unit: "l", price: "1.00" }))).toBe(true);
  });

  it("take a price each, a line total or both, never neither", () => {
    expect(refused(order({ quantity: 1 }))).toBe(true);
    expect(refused(order({ quantity: 1, lineTotal: "1.0000" }))).toBe(true);
    expect(refused(order({ quantity: 1, lineTotal: "1.00" }))).toBe(false);
    expect(refused(order({ quantity: 1, price: "1.00", lineTotal: "1.00" }))).toBe(false);
  });

  it("take up to ten named fees, a discount and a tip, each an amount", () => {
    const fee = { name: "Service fee", amount: "1.00" };
    const line = { quantity: 1, price: "1.00" };
    expect(refused(order(line, { fees: Array.from({ length: 10 }, () => fee) }))).toBe(false);
    expect(refused(order(line, { fees: Array.from({ length: 11 }, () => fee) }))).toBe(true);
    expect(refused(order(line, { fees: [{ ...fee, name: " " }] }))).toBe(true);
    expect(refused(order(line, { fees: [{ ...fee, amount: "-1.00" }] }))).toBe(true);
    expect(refused(order(line, { fees: [{ ...fee, percent: "5" }] }))).toBe(true);
    expect(refused(order(line, { discount: "0.50", tip: "1.50" }))).toBe(false);
    expect(refused(order(line, { tip: "1,50" }))).toBe(true);
  });
});

describe("a script's purchase confirm", () => {
  const declared: ScriptQuestionDeclarations = {
    confirm_order: { type: "confirm", prompt: "Place this order?" },
  };
  const asked = (order: unknown) => {
    const sent: InputRequest[] = [];
    const result = Effect.runSync(
      Effect.either(
        makeScriptInput(declared, (request) =>
          Effect.sync(() => {
            sent.push(request);
            return { confirm_order: { confirmed: true } };
          }),
        ).ask({ confirm_order: { order } } as never),
      ),
    );
    return { result, request: sent[0] };
  };

  // A name read from a page's markup or embedded data can still spell characters as references.
  it("reads character references in each line as their characters before it shortens one", () => {
    const long = `${"x".repeat(190)}cr&egrave;me`;
    const { result, request } = asked({
      currency: "EUR",
      items: [
        { name: "L&#39;eau &amp; Cr&Egrave;ME br&ucirc;l&eacute;e", quantity: 1, price: "4.76" },
        { name: long, quantity: 1, price: "1.00" },
      ],
      fees: [{ name: "Fran&ccedil;ais &oelig;uf fee", amount: "0.50" }],
      total: "6.26",
    });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    if (request === undefined) throw new Error("the order was not asked");
    expect(request.order?.items.map((item) => item.name)).toEqual([
      "L'eau & CrÈME brûlée",
      `${"x".repeat(190)}crème`,
    ]);
    expect(request.order?.fees?.[0]?.name).toBe("Français œuf fee");
    expect(request.notice).toContain(`1 × "L'eau & CrÈME brûlée" at 4.76 EUR each`);
    expect(asksAsDeclared(request, declared)).toBe(true);
  });

  it("puts each fee's name on one line and shortens a long one, as it does an item's", () => {
    const { result, request } = asked({
      currency: "USD",
      items: [{ name: "Synthetic\nshake", quantity: 3, price: "4.99", lineTotal: "14.97" }],
      fees: [
        { name: "  Service\n\tfee ", amount: "2.99" },
        { name: "x".repeat(300), amount: "0.00" },
      ],
      tip: "0.00",
      total: "17.96",
    });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    if (request === undefined) throw new Error("the order was not asked");
    const fees = `Fees: "Service fee" 2.99 USD; "${"x".repeat(199)}…" 0.00 USD. Tip: 0.00 USD. Total: 17.96 USD.`;
    expect(request.notice).toBe(`Order: 3 × "Synthetic shake" at 4.99 USD each (line total 14.97 USD). ${fees}`);
    expect(asksAsDeclared(request, declared)).toBe(true);
    // A tool on an earlier core sends its lines' totals unlabeled, which a host still accepts.
    const earlier = `Order: 3 × "Synthetic shake" at 4.99 USD each (14.97 USD). ${fees}`;
    expect(asksAsDeclared({ ...request, notice: earlier }, declared)).toBe(true);
    expect(asksAsDeclared({ ...request, notice: `${earlier} Extra.` }, declared)).toBe(false);
  });

  it("puts a delivery's method, date and city and state on one line and shortens a long one", () => {
    const { result, request } = asked({
      currency: "USD",
      items: [{ name: "Synthetic lamp", quantity: 1, price: "12.00" }],
      delivery: { method: "  Standard\n shipping ", date: "x".repeat(300), to: " Exampleton,\n CA " },
      total: "12.00",
    });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    if (request === undefined) throw new Error("the order was not asked");
    expect(request.order?.delivery).toEqual({
      method: "Standard shipping",
      date: `${"x".repeat(199)}…`,
      to: "Exampleton, CA",
    });
    expect(request.notice).toBe(
      `Order: 1 × "Synthetic lamp" at 12.00 USD each. Delivery: "Standard shipping", "${"x".repeat(199)}…", to "Exampleton, CA". Total: 12.00 USD.`,
    );
    expect(asksAsDeclared(request, declared)).toBe(true);
  });

  // Every shipment's delivery together runs past one line's 200 characters, so each gets its own.
  it("lists each shipment's delivery on its own line", () => {
    const shipments = [1, 2, 3, 4].map((shop) => ({
      method: `Standard shipping from Synthetic shop ${shop}, arrives in 5 to 9 days`,
      date: `Dec ${10 + shop}`,
    }));
    const lamp = {
      currency: "USD",
      items: [{ name: "Synthetic lamp", quantity: 1, price: "12.00" }],
      total: "12.00",
    };
    const { result, request } = asked({ ...lamp, delivery: shipments });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    if (request === undefined) throw new Error("the order was not asked");
    const each = shipments.map(({ method, date }) => `"${method}", "${date}"`).join("; ");
    expect(request.notice).toBe(
      `Order: 1 × "Synthetic lamp" at 12.00 USD each. Delivery: ${each}. Total: 12.00 USD.`,
    );
    expect(asksAsDeclared(request, declared)).toBe(true);
    // One shipment reads, and is sent, as a delivery of the earlier shape.
    const one = asked({ ...lamp, delivery: [shipments[0]] }).request;
    expect(one?.order).toEqual(asked({ ...lamp, delivery: shipments[0] }).request?.order);
    // A refused shipment is named by its place in the list.
    const zip = asked({ ...lamp, delivery: [...shipments, { to: "Exampleton, CA 90001" }] }).result;
    expect(Either.isLeft(zip) && zip.left.message).toContain("order.delivery[4].to must be");
  });

  it("refuses a notice that labels one line's total and leaves another's unlabeled", () => {
    const { request } = asked({
      currency: "USD",
      items: [
        { name: "Synthetic shake", quantity: 3, lineTotal: "14.97" },
        { name: "Synthetic cable", quantity: 1, lineTotal: "4.36" },
      ],
      total: "19.33",
    });
    if (request === undefined) throw new Error("the order was not asked");
    const mixed = 'Order: 3 × "Synthetic shake" (line total 14.97 USD); 1 × "Synthetic cable" (4.36 USD). Total: 19.33 USD.';
    expect(asksAsDeclared({ ...request, notice: mixed }, declared)).toBe(false);
  });

  // A host that predates fees refuses the key, so an order with none leaves it out, as one with
  // `noFinalTotal: false` leaves that out.
  it("leaves out an empty list of fees, so the order keeps the earlier shape", () => {
    const { request } = asked({
      currency: "USD",
      items: [{ name: "Synthetic shake", quantity: 3, price: "4.99" }],
      fees: [],
      total: "14.97",
    });
    if (request?.order === undefined) throw new Error("the order was not asked");
    expect(Object.keys(request.order)).toEqual(["currency", "items", "total"]);
    expect(asked({ ...request.order, noFinalTotal: false }).request?.order).toEqual(request.order);
    // An existing order shown for context is told to the host that publishes the tool, not sent.
    expect(asked({ ...request.order, existing: true }).request).toEqual(
      expect.objectContaining({ order: request.order, notice: request.notice }),
    );
    expect(request.notice).toBe('Order: 3 × "Synthetic shake" at 4.99 USD each. Total: 14.97 USD.');
  });

  it("puts each preselected or unticked label on one line, shortens a long one and leaves out an empty list", () => {
    const lamp = {
      currency: "USD",
      items: [{ name: "Synthetic lamp", quantity: 1, price: "12.00" }],
      total: "12.00",
    };
    const { result, request } = asked({
      ...lamp,
      selected: ["  Synthetic\n one-year plan "],
      unticked: ["x".repeat(300)],
    });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    if (request === undefined) throw new Error("the order was not asked");
    expect(request.order?.selected).toEqual(["Synthetic one-year plan"]);
    expect(request.order?.unticked).toEqual([`${"x".repeat(199)}…`]);
    expect(request.notice).toBe(
      `Order: 1 × "Synthetic lamp" at 12.00 USD each. Selected on the page: "Synthetic one-year plan". Unticked before ordering: "${"x".repeat(199)}…". Total: 12.00 USD.`,
    );
    expect(asksAsDeclared(request, declared)).toBe(true);
    // The notice without them is the script's text, not the host's.
    const without = 'Order: 1 × "Synthetic lamp" at 12.00 USD each. Total: 12.00 USD.';
    expect(asksAsDeclared({ ...request, notice: without }, declared)).toBe(false);
    // A host that predates them refuses the keys, so empty lists are left out.
    const empty = asked({ ...lamp, selected: [], unticked: [] }).request;
    expect(empty?.order && Object.keys(empty.order)).toEqual(["currency", "items", "total"]);
    expect(empty?.notice).toBe(without);
    const blank = asked({ ...lamp, unticked: [" "] }).result;
    expect(Either.isLeft(blank) && blank.left.message).toContain("order.unticked[0]");
  });

  // More preselected options than an order lists never fail the confirm: the first are named.
  it("keeps the first ten preselected or unticked labels of more", () => {
    const lamp = {
      currency: "USD",
      items: [{ name: "Synthetic lamp", quantity: 1, price: "12.00" }],
      total: "12.00",
    };
    const labels = Array.from({ length: 12 }, (_, at) => `Synthetic box ${at}`);
    const { result, request } = asked({ ...lamp, selected: labels, unticked: labels });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    expect(request?.order?.selected).toEqual(labels.slice(0, 10));
    expect(request?.order?.unticked).toEqual(labels.slice(0, 10));
    if (request === undefined) throw new Error("the order was not asked");
    expect(asksAsDeclared(request, declared)).toBe(true);
  });

  // A page that shows each item's price but no final total before the purchase click still asks
  // its confirm, with the goods price plus the charges it shows, never called the total.
  it("asks with the goods price and shown charges when the page shows no final total", () => {
    const { result, request } = asked({
      currency: "USD",
      items: [{ name: "Synthetic lamp", quantity: 2, price: "12.00" }],
      shipping: "5.00",
      total: "29.00",
      noFinalTotal: true,
    });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    if (request === undefined) throw new Error("the order was not asked");
    expect(request.notice).toBe(
      'Order: 2 × "Synthetic lamp" at 12.00 USD each. Shipping: 5.00 USD. No final total is shown before this purchase; the amount below is the goods price plus the charges the site shows. Amount: 29.00 USD.',
    );
    expect(asksAsDeclared(request, declared)).toBe(true);
  });

  it("sends the card the order names, which only the host words", () => {
    const table = {
      currency: "USD",
      items: [{ name: "Synthetic table for 2", quantity: 1, price: "0" }],
      total: "0",
    };
    const { result, request } = asked({ ...table, card: "site_saved" });
    expect(result).toEqual(Either.right({ confirm_order: { confirmed: true } }));
    if (request === undefined) throw new Error("the order was not asked");
    expect(request.order?.card).toBe("site_saved");
    const notice =
      'Order: 1 × "Synthetic table for 2" at 0 USD each. Total: 0 USD. Card: a card saved on your account on this site.';
    expect(request.notice).toBe(notice);
    expect(asksAsDeclared(request, declared)).toBe(true);
    // A notice that words the card its own way, or leaves it out, is the script's text, not the
    // host's.
    const own = notice.replace("a card saved on your account on this site", "your selected saved card");
    expect(asksAsDeclared({ ...request, notice: own }, declared)).toBe(false);
    const without = 'Order: 1 × "Synthetic table for 2" at 0 USD each. Total: 0 USD.';
    expect(asksAsDeclared({ ...request, notice: without }, declared)).toBe(false);
    const other = asked({ ...table, card: "host_filled" }).request;
    if (other === undefined) throw new Error("the order was not asked");
    expect(asksAsDeclared({ ...other, notice }, declared)).toBe(false);
    // Only the listed sources are cards an order names.
    const wallet = asked({ ...table, card: "wallet" }).result;
    expect(Either.isLeft(wallet) && wallet.left.code).toBe("InvalidOptions");
    expect(Either.isLeft(wallet) && wallet.left.message).toContain("order.card");
  });

  it("refuses a measured quantity without its unit", () => {
    const { result, request } = asked({
      currency: "USD",
      items: [{ name: "Synthetic pears", quantity: 1.25, lineTotal: "4.36" }],
      total: "4.36",
    });
    expect(result).toEqual(Either.left(expect.objectContaining({ code: "InvalidOptions" })));
    expect(request).toBeUndefined();
  });
});
