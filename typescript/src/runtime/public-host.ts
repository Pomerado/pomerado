import { BlockList, isIP } from "node:net";
import { publicSuffixListed } from "./same-site.js";

/** IPv4 ranges no public site is served from; `BlockList` matches their IPv4-mapped IPv6 form too. */
const nonPublic = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  nonPublic.addSubnet(network, prefix, "ipv4");

/** The IPv6 range public addresses come from, and the documentation range inside it. */
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const documentationIpv6 = new BlockList();
documentationIpv6.addSubnet("2001:db8::", 32, "ipv6");

/**
 * Whether a `URL.hostname` is written as a public one: a name under a listed public suffix, or an
 * IP address outside the loopback, private, link-local, shared and reserved ranges. A single
 * label, `localhost`, and a name under an unlisted suffix such as `.internal` or `.local`, or under
 * `home.arpa`, is not. It reads the name only: a public name can still resolve to a private address.
 */
export const publicHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  const version = isIP(host);
  if (version === 4) return !nonPublic.check(host, "ipv4");
  if (version === 6)
    return globalIpv6.check(host, "ipv6") && !documentationIpv6.check(host, "ipv6");
  return publicSuffixListed(host) && !/(?:^|\.)home\.arpa$/u.test(host);
};
