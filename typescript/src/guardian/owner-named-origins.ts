import { publicHost } from "../runtime/public-host.js";
import { sameSite } from "../runtime/same-site.js";
import type { AnsweredQuestion } from "./question.js";
import type { PendingExecution } from "./review.js";

/**
 * Text after a host that reads as more of it, as in `login.us–bank.com` or `a.net**:8080**`: an en
 * dash joined to the host, which reads as a hyphen, a dot before a letter or digit, a colon before a
 * digit, or an @. An ideographic full stop before Chinese, Japanese or Korean text ends a sentence
 * instead.
 */
const hostGoesOn =
  /^–|@|[.．｡][\p{L}\p{N}]|。(?![\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}])[\p{L}\p{N}]|[:：]\p{N}/u;

/**
 * Each http or https address written in `text`, in order. It ends where the text around it starts:
 * at a space, bold, a quote, bracket, dash or full-width punctuation, and at Chinese, Japanese or
 * Korean text that follows an ASCII ending or a port directly, as a particle does. An
 * internationalized name keeps its own letters. `asWritten` is whether the host reads as `URL`
 * parsed it: false for one another alphabet spells, for a name before an @, and where the text
 * joined to the host reads as more of it (`hostGoesOn`). A host that checks
 * where a named address leads reads it with this, so it checks each one `ownerNamedOrigins` counts.
 */
export const namedAddresses = (
  text: string,
): readonly { readonly url: URL; readonly asWritten: boolean }[] =>
  [
    ...text.matchAll(/https?:\/\/[^\s"'`<>*\p{Pi}\p{Pf}\p{Ps}\p{Pe}–—…、。，：；！？]+/giu),
  ].flatMap(({ 0: match, index }) => {
    const address = match
      .replace(
        /^(https?:\/\/[^/?#@]{0,255}(?:\.[a-z]{2,}|:\d+))[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}][^.@]*$/iu,
        "$1",
      )
      // Sentence punctuation after a URL is not part of it. Tried once a run, so a long one is quick.
      .replace(/(?<![.,;:!?])[.,;:!?]+$/u, "");
    const url = URL.parse(address);
    if (url === null) return [];
    const host = /^https?:\/\/([^:/?#\\@]*)(?=[:/?#]|$)/iu.exec(address)?.[1]?.toLowerCase();
    // The text joined to a bare host, up to a space or slash, when the address ended there.
    const joined = /^https?:\/\/[^/?#]*$/iu.test(address)
      ? (/^[^\s/]*/u.exec(text.slice(index + address.length))?.[0] ?? "")
      : "";
    return [{ url, asWritten: host === url.hostname && !hostGoesOn.test(joined) }];
  });

/**
 * The http address of each confirm question the owner answered yes, when its prompt holds that one
 * origin, its host as written, and no other address, so the yes can't stand for a second place. A
 * later no takes back the yes to each http address its prompt holds. Whether the prompt also warned
 * that others could read what is sent is Guardian's to judge: a prompt may be in any language.
 */
const confirmedHttpAddresses = (answered: readonly AnsweredQuestion[]): readonly URL[] => {
  const confirmed = new Map<string, URL>();
  for (const { question, answer } of answered) {
    if (typeof answer !== "object" || !("confirmed" in answer)) continue;
    const addresses = namedAddresses(question);
    const [first] = addresses;
    if (!answer.confirmed) for (const { url } of addresses) confirmed.delete(url.origin);
    else if (
      first?.url.protocol === "http:" &&
      addresses.every(({ url, asWritten }) => asWritten && url.origin === first.url.origin)
    )
      confirmed.set(first.url.origin, first.url);
  }
  return [...confirmed.values()];
};

/**
 * Each https origin off the allowed sites that the owner's own words name: where the owner says
 * the requested work lives, such as their own tenant or instance of a product on another
 * registrable domain than its marketing or login site. Guardian reviews work there like work on
 * the site (`trusted_authority.ownerNamedOrigins`). An http address counts only where the requested
 * intent itself names it, or the owner answered yes to a confirm question whose prompt holds that
 * one address (`confirmedHttpAddresses`), and its host is a public one (`publicHost`), and on the
 * site's own domain not where the host reports a signed-in session, whose cookies it could send
 * unencrypted. Guardian allows personal details sent to one only after the owner's yes to a
 * question that names it as unencrypted.
 *
 * The owner's words count: `requestedIntent` (the intent as the owner submitted it) and every
 * answer in `answeredQuestions`, its text, the option labels the owner picked, their own option
 * and their note. An option the minting model wrote, once the owner picks it or types it back, is
 * the owner's confirmation of what it says, so a link in it names where their work lives. Any other
 * question prompt, or an option the owner did not pick, never names one, and neither does website
 * content. Each entry is a
 * `URL.origin` (`https://host` or `https://host:port`, or the same with `http:`, punycode for an
 * IDN), once, in the order first named; empty when none. Pure and derived from screened text, so
 * every caller computes the same list from the same pending review.
 */
export const ownerNamedOrigins = (
  pending: Pick<PendingExecution, "requestedIntent" | "answeredQuestions" | "allowedOrigins"> & {
    readonly mintContext?: Pick<NonNullable<PendingExecution["mintContext"]>, "session">;
  },
): readonly string[] => {
  const { requestedIntent = "", answeredQuestions = [], allowedOrigins } = pending;
  const answered = answeredQuestions.flatMap(({ answer, other, note }): readonly string[] => [
    ...(typeof answer === "string"
      ? [answer]
      : Array.isArray(answer)
        ? answer
        : "confirmed" in answer && answer.confirmed && answer.text !== undefined
          ? [answer.text]
          : []),
    ...(other === undefined ? [] : [other]),
    ...(note === undefined ? [] : [note]),
  ]);
  const signedIn = pending.mintContext?.session === "signed_in";
  const onSiteDomain = (url: URL) => {
    const secure = new URL(url.href.replace(/^http:/u, "https:"));
    return allowedOrigins.some((origin) => sameSite(origin, secure));
  };
  const named = new Set<string>();
  for (const url of [
    ...namedAddresses(requestedIntent).map(({ url }) => url),
    ...answered
      .flatMap(namedAddresses)
      .flatMap(({ url }) => (url.protocol === "https:" ? [url] : [])),
    ...confirmedHttpAddresses(answeredQuestions),
  ])
    if (
      (url.protocol === "https:" ||
        (publicHost(url.hostname) && !(signedIn && onSiteDomain(url)))) &&
      !allowedOrigins.some((origin) => origin === url.origin || sameSite(origin, url))
    )
      named.add(url.origin);
  return [...named];
};
