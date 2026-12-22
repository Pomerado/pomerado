import { publicHost } from "../runtime/public-host.js";
import { sameSite } from "../runtime/same-site.js";
import type { PendingExecution } from "./review.js";

/**
 * Each https origin off the allowed sites that the owner's own words name: where the owner says
 * the requested work lives, such as their own tenant or instance of a product on another
 * registrable domain than its marketing or login site. Guardian reviews work there like work on
 * the site (`trusted_authority.ownerNamedOrigins`). An http address counts only where the requested
 * intent itself names it and its host is a public one (`publicHost`), and on the site's own domain
 * not where the host reports a signed-in session, whose cookies it could send unencrypted. Guardian allows personal details sent to one only after the owner's yes
 * to a question that names it as unencrypted.
 *
 * The owner's words count: `requestedIntent` (the intent as the owner submitted it) and every
 * answer in `answeredQuestions`, its text, the option labels the owner picked, their own option
 * and their note. An option the minting model wrote, once the owner picks it or types it back, is
 * the owner's confirmation of what it says, so a link in it names where their work lives. A
 * question prompt or option the owner did not pick never names one, and neither does website
 * content. Each entry is a
 * `URL.origin` (`https://host` or `https://host:port`, or the same with `http:`, punycode for an
 * IDN), once, in the order first named; empty when none. Pure and derived from screened text, so
 * every caller computes the same list from the same pending review.
 */
export const ownerNamedOrigins = (
  pending: Pick<
    PendingExecution,
    "requestedIntent" | "answeredQuestions" | "allowedOrigins" | "mintContext"
  >,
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
  for (const [index, text] of [requestedIntent, ...answered].entries())
    for (const [match] of text.matchAll(/https?:\/\/[^\s"'`<>()[\]{}]+/giu)) {
      // Sentence punctuation after a URL is not part of it.
      const url = URL.parse(match.replace(/[.,;:!?]+$/u, ""));
      if (
        url !== null &&
        (url.protocol === "https:" ||
          (index === 0 && publicHost(url.hostname) && !(signedIn && onSiteDomain(url)))) &&
        !allowedOrigins.some((origin) => origin === url.origin || sameSite(origin, url))
      )
        named.add(url.origin);
    }
  return [...named];
};
