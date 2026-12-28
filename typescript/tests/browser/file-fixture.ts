import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

/** The statement the fixture's download link serves. */
export const statement = "date,amount\n2026-01-02,12.50\n2026-01-03,8.00\n";
export const statementSha256 = createHash("sha256").update(statement).digest("hex");
/** The statement for one month, which `/statement.csv?month=<month>` serves. */
export const monthStatement = (month: string) => `${statement}month,${month}\n`;

/** A synthetic one-page PDF, which `/report.pdf` shows inline, as a browser's viewer opens. */
export const report =
  "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";

/**
 * A site with a file input that uploads the chosen file and shows what the server received (its
 * name, size and sha256), a link that downloads a statement and one for each of two months'
 * statements, and documents served inline: `/report.pdf` a PDF, `/expired.pdf` a sign-in
 * page in its place, `/mislabelled.pdf` that page sent as a PDF, `/public.pdf` the PDF that any
 * site may read without cookies, `/moved?to=<address>` a redirect there and `/missing.pdf` a 404,
 * `/forbidden.pdf` a 403 and `/unauthorized.pdf` a 401, which any site may read,
 * `/stalled.pdf` a PDF whose bytes stop coming, `/cut.pdf` one whose connection closes partway
 * and `/large.pdf` 8 KiB that never ends. `received` lists each upload,
 * and `requested` the path of every request the site answered. Its `/drop` page uploads a file the moment its input holds one; with `frame`, the main page
 * embeds that address in an iframe. `/shadow-drop` does the same with its input inside an open
 * shadow root. `/chip` takes the file its input holds on change into a chip, then clears the input.
 */
export const startFileSite = async (options: { readonly frame?: string } = {}) => {
  const received: { readonly name: string; readonly size: number; readonly sha256: string }[] = [];
  const requested: string[] = [];
  const server = createServer((request, response) => {
    requested.push(new URL(request.url ?? "/", "http://fixture").pathname);
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://fixture");
      if (request.method === "POST" && url.pathname === "/upload") {
        const body = Buffer.concat(chunks);
        const upload = {
          name: url.searchParams.get("name") ?? "",
          size: body.byteLength,
          sha256: createHash("sha256").update(body).digest("hex"),
        };
        received.push(upload);
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify(upload));
        return;
      }
      if (url.pathname === "/statement.csv") {
        const month = url.searchParams.get("month");
        response.setHeader("Content-Type", "text/csv");
        response.setHeader(
          "Content-Disposition",
          `attachment; filename="${month === null ? "statement" : `statement-${month}`}.csv"`,
        );
        response.end(month === null ? statement : monthStatement(month));
        return;
      }
      const signIn = "<!doctype html><title>Sign in</title><form><input name=user></form>";
      if (["/report.pdf", "/mislabelled.pdf", "/public.pdf"].includes(url.pathname)) {
        response.setHeader("Content-Type", "application/pdf");
        response.setHeader("Content-Disposition", "inline");
        if (url.pathname === "/public.pdf") response.setHeader("Access-Control-Allow-Origin", "*");
        response.end(url.pathname === "/mislabelled.pdf" ? signIn : report);
        return;
      }
      if (["/stalled.pdf", "/cut.pdf", "/large.pdf"].includes(url.pathname)) {
        response.setHeader("Content-Type", "application/pdf");
        if (url.pathname === "/cut.pdf") {
          response.setHeader("Content-Length", String(report.length));
          response.write(report.slice(0, 10), () => response.destroy());
        } else
          response.write(url.pathname === "/large.pdf" ? "%".repeat(8192) : report.slice(0, 10));
        return;
      }
      if (url.pathname === "/moved") {
        response.statusCode = 302;
        response.setHeader("Location", url.searchParams.get("to") ?? "/");
        response.end();
        return;
      }
      if (["/forbidden.pdf", "/unauthorized.pdf"].includes(url.pathname)) {
        response.statusCode = url.pathname === "/forbidden.pdf" ? 403 : 401;
        response.setHeader("Content-Type", "text/plain");
        response.setHeader("Access-Control-Allow-Origin", "*");
        response.end("Forbidden");
        return;
      }
      if (url.pathname === "/missing.pdf") {
        response.statusCode = 404;
        response.end("Not found");
        return;
      }
      response.setHeader("Content-Type", "text/html");
      if (url.pathname === "/expired.pdf") {
        response.end(signIn);
        return;
      }
      if (url.pathname === "/drop") {
        response.end(`<title>Drop</title>
<label>Drop <input type="file"></label>
<script>
document.querySelector("input").addEventListener("change", (event) => {
  const file = event.target.files[0];
  fetch("/upload?name=" + encodeURIComponent(file.name), { method: "POST", body: file });
});
</script>`);
        return;
      }
      if (url.pathname === "/chip") {
        response.end(`<title>Chip</title>
<label>Attach <input type="file"></label>
<span id="chip"></span>
<script>
document.querySelector("input").addEventListener("change", (event) => {
  document.getElementById("chip").textContent = event.target.files[0].name;
  event.target.value = "";
});
</script>`);
        return;
      }
      if (url.pathname === "/shadow-drop") {
        response.end(`<title>Shadow drop</title>
<div id="host"></div>
<script>
const root = document.getElementById("host").attachShadow({ mode: "open" });
root.innerHTML = '<label>Scan <input type="file"></label>';
root.querySelector("input").addEventListener("change", (event) => {
  const file = event.target.files[0];
  fetch("/upload?name=" + encodeURIComponent(file.name), { method: "POST", body: file });
});
</script>`);
        return;
      }
      response.end(`<title>Documents</title>
<label>Receipt <input type="file" accept=".pdf,.txt,text/plain"></label>
<button type="button" id="upload">Upload</button>
<output id="received"></output>
<label>Notes <input type="text"></label>
<a href="/statement.csv">Download statement</a>
<a href="/statement.csv?month=1">January statement</a>
<a href="/statement.csv?month=2">February statement</a>
${options.frame === undefined ? "" : `<iframe src="${options.frame}"></iframe>`}
<script>
document.getElementById("upload").addEventListener("click", async () => {
  const file = document.querySelector("input[type=file]").files[0];
  const answer = await fetch("/upload?name=" + encodeURIComponent(file.name), { method: "POST", body: file });
  const upload = await answer.json();
  document.getElementById("received").textContent = upload.name + " " + upload.size + " " + upload.sha256;
});
</script>`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No fixture address");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    received,
    requested,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
};

/**
 * A write tool that downloads the statement, then uploads its receipt and reads back what the site
 * received, returning both. `field` names the input it places the receipt into.
 */
export const receiptTool = (field: unknown = { label: "Receipt" }) => `import { Schema } from "effect";
import { defineOperation, FileInput, FileOutput } from "../runtime/index.js";
export default defineOperation({name:"send_receipt",input:Schema.Struct({receipt:FileInput}),output:Schema.Struct({received:Schema.String,statement:FileOutput}),write:{confirmation:"readback",commits:["upload"]}},
async ({kernel,sessionId,input,files,enteringCommit,verified,errors}) => {
  const statement = await files.collect(() => kernel.browsers.playwright.execute(sessionId,{code:"await page.getByRole('link', { name: 'Download statement' }).click(); return true;",timeout_sec:10}));
  const placed = await files.place(input.receipt, { field: ${JSON.stringify(field)} });
  enteringCommit("upload");
  const sent = await kernel.browsers.playwright.execute(sessionId,{code:"await page.locator('#upload').click(); await page.waitForFunction(() => document.getElementById('received').textContent !== '', null, { timeout: 5000 }); return await page.locator('#received').textContent();",timeout_sec:10});
  if(!sent.success) throw new errors.OperationFailure(String(sent.error), { stderr: sent.stderr });
  if(!String(sent.result).startsWith(placed.name + " " + placed.size + " ")) throw new errors.OperationFailure("The upload did not read back");
  verified();
  return {received:String(sent.result),statement};
});`;
