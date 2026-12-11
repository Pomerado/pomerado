import { Schema } from "effect";
import { defineOperation, OperationFailure } from "../../src/browser/index.js";

export interface LayoutObservation {
  readonly loading: boolean;
  readonly tables: number;
  readonly lists: number;
}

/** Observations come from current structure, never customer values or page hashes. */
export const selectInvoiceLayout = (observed: LayoutObservation): "table" | "cards" => {
  if (observed.tables > 1 || observed.lists > 1)
    throw new OperationFailure("identity_mismatch", { dispatch: "not_sent" });
  if (observed.loading) throw new OperationFailure("loading", { dispatch: "not_sent" });
  if (observed.tables === 1 && observed.lists === 1)
    throw new OperationFailure("ambiguous", { dispatch: "not_sent" });
  if (observed.tables === 1) return "table";
  if (observed.lists === 1) return "cards";
  throw new OperationFailure("unsupported", { dispatch: "not_sent" });
};

// Two observed account layouts, old table and new cards, handled inside one script. The same
// call observes the layout and reads it; the choice is made from that observation.
export default defineOperation(
  {
    name: "read_invoice_ids",
    input: Schema.Struct({}),
    output: Schema.Struct({
      ids: Schema.Array(Schema.NonEmptyTrimmedString).annotations({
        description: "IDs of the account's invoices, in page order",
      }),
    }),
  },
  async ({ kernel, sessionId, errors }) => {
    const answer = await kernel.browsers.playwright.execute(sessionId, {
      timeout_sec: 30,
      code: `
        const table = page.getByRole("table", { name: "Invoices" });
        const cards = page.getByRole("list", { name: "Invoices" });
        const loading = page.getByRole("progressbar");
        // One read observes the layout and reads it: every match of either container, with the
        // ids it holds, and of a loading sign, which a settled page lacks, so it is read here
        // rather than counted on its own.
        const seen = await table.or(cards).or(loading).evaluateAll((nodes) =>
          nodes.map((node) => ({
            kind: node.matches('[role="progressbar"], progress:not([role])') ? "loading"
              : node.matches('[role="table"], table:not([role])') ? "table" : "list",
            ids: [...node.querySelectorAll("[data-invoice-id]")].map((row) => row.getAttribute("data-invoice-id")),
          })),
        );
        const of = (kind) => seen.filter((each) => each.kind === kind);
        return {
          observed: { loading: of("loading").length > 0, tables: of("table").length, lists: of("list").length },
          table: of("table").length === 1 ? of("table")[0].ids : [],
          cards: of("list").length === 1 ? of("list")[0].ids : [],
        };
      `,
    });
    if (!answer.success)
      throw new errors.OperationFailure(String(answer.error), { stderr: answer.stderr });
    const result = Schema.decodeUnknownSync(
      Schema.Struct({
        observed: Schema.Struct({
          loading: Schema.Boolean,
          tables: Schema.Number,
          lists: Schema.Number,
        }),
        table: Schema.Array(Schema.NullOr(Schema.String)),
        cards: Schema.Array(Schema.NullOr(Schema.String)),
      }),
    )(answer.result);
    const ids = result[selectInvoiceLayout(result.observed)];
    return {
      ids: Schema.decodeUnknownSync(Schema.Array(Schema.NonEmptyTrimmedString), { errors: "all" })(ids),
    };
  },
);
