/**
 * Server-side request forgery (SSRF) policy.
 *
 * ContractPulse fetches URLs supplied by users, so a malicious user could point
 * a monitor at internal services (http://localhost:5432, the cloud metadata
 * endpoint at 169.254.169.254, a Redis on 10.0.0.5, ...). The defence has
 * several layers:
 *
 *   1. URL validation  — only http/https, no embedded credentials.
 *   2. IP policy        — only globally-routable unicast addresses are allowed;
 *                         everything else (loopback, RFC1918, link-local,
 *                         CGNAT, multicast, IPv6 ULA, IPv4-mapped/embedded
 *                         IPv6 forms...) is rejected.
 *   3. Connect-time enforcement — the check runs inside the DNS `lookup` hook
 *                         used by the socket itself, so the address we
 *                         validate is exactly the address we connect to. This
 *                         closes the DNS-rebinding gap where a hostname
 *                         resolves to a public IP during validation and a
 *                         private one during connection.
 *   4. Redirects are followed manually (if at all) and every hop is re-validated.
 *
 * An explicit allow-list (host or host:port) exists for the local demo API and
 * tests. It is empty by default and should stay empty in production.
 */
import dns from "node:dns";
import net from "node:net";
import ipaddr from "ipaddr.js";

export class BlockedDestinationError extends Error {
  readonly code = "BLOCKED_DESTINATION";
}

export interface SsrfPolicy {
  /** Entries like "demo-api", "localhost:4000", "127.0.0.1:4000". Lower-case. */
  allowedHosts: ReadonlySet<string>;
}

export function createSsrfPolicy(allowedHosts: Iterable<string> = []): SsrfPolicy {
  return { allowedHosts: new Set([...allowedHosts].map((h) => h.trim().toLowerCase()).filter(Boolean)) };
}

/** Is this host (optionally with port) explicitly allow-listed? */
export function isAllowListed(policy: SsrfPolicy, hostname: string, port: string): boolean {
  const h = stripBrackets(hostname.toLowerCase());
  return policy.allowedHosts.has(h) || policy.allowedHosts.has(`${h}:${port}`);
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * Returns a reason string when the address must not be contacted, or null when
 * it is a public unicast address.
 */
export function blockedAddressReason(address: string): string | null {
  if (!ipaddr.isValid(address)) return `"${address}" is not a valid IP address`;
  let ip = ipaddr.parse(address);

  if (ip.kind() === "ipv6") {
    const v6 = ip as ipaddr.IPv6;
    // ::ffff:127.0.0.1 and friends must be judged as the IPv4 address they carry.
    if (v6.isIPv4MappedAddress()) ip = v6.toIPv4Address();
  }

  const range = ip.range();
  // ipaddr.js classifies addresses into named ranges; only "unicast" means
  // ordinary, globally routable. This rejects (among others): loopback,
  // private, linkLocal (incl. 169.254.169.254 metadata), carrierGradeNat,
  // multicast, broadcast, unspecified, reserved, uniqueLocal (fc00::/7,
  // incl. AWS fd00:ec2::254), and the IPv4-embedding IPv6 forms rfc6052/
  // rfc6145/6to4/teredo, which could otherwise smuggle a private IPv4.
  if (range !== "unicast") return `address ${address} is in a non-public range (${range})`;
  return null;
}

/** Validate a URL's static properties. Does not resolve DNS. */
export function validateMonitorUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedDestinationError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedDestinationError("Only http and https URLs are allowed");
  }
  if (url.username || url.password) {
    throw new BlockedDestinationError("Credentials in URLs are not allowed; use the monitor's auth settings");
  }
  if (!url.hostname) throw new BlockedDestinationError("URL has no host");
  return url;
}

/** Synchronous pre-check for URLs whose host is an IP literal. */
export function assertUrlAllowed(url: URL, policy: SsrfPolicy): void {
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  if (isAllowListed(policy, url.hostname, port)) return;
  const host = stripBrackets(url.hostname);
  if (net.isIP(host)) {
    const reason = blockedAddressReason(host);
    if (reason) throw new BlockedDestinationError(`Destination not allowed: ${reason}`);
  } else if (host === "localhost" || host.endsWith(".localhost")) {
    throw new BlockedDestinationError("Destination not allowed: localhost");
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;
export type LookupFn = (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => void;

/**
 * A drop-in replacement for dns.lookup that refuses non-public addresses.
 * If *any* address a name resolves to is blocked, the whole lookup fails —
 * a name that resolves to both public and private addresses is suspicious.
 */
export function createSafeLookup(
  policy: SsrfPolicy,
  port: string,
  resolver: typeof dns.lookup = dns.lookup,
): LookupFn {
  return (hostname, options, callback) => {
    const allowListed = isAllowListed(policy, hostname, port);
    resolver(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "");
      const list = addresses as dns.LookupAddress[];
      if (!allowListed) {
        for (const a of list) {
          const reason = blockedAddressReason(a.address);
          if (reason) {
            return callback(new BlockedDestinationError(`Destination not allowed: ${hostname} resolves to ${reason}`), "");
          }
        }
      }
      if (list.length === 0) return callback(Object.assign(new Error(`No addresses for ${hostname}`), { code: "ENOTFOUND" }), "");
      if (options.all) return callback(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  };
}
