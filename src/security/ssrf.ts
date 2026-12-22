import dns from "node:dns";
import net from "node:net";
import ipaddr from "ipaddr.js";

export class BlockedDestinationError extends Error {
  readonly code = "BLOCKED_DESTINATION";
}

export interface SsrfPolicy {
  allowedHosts: ReadonlySet<string>;
}

export function createSsrfPolicy(allowedHosts: Iterable<string> = []): SsrfPolicy {
  return { allowedHosts: new Set([...allowedHosts].map((h) => h.trim().toLowerCase()).filter(Boolean)) };
}

export function isAllowListed(policy: SsrfPolicy, hostname: string, port: string): boolean {
  const h = stripBrackets(hostname.toLowerCase());
  return policy.allowedHosts.has(h) || policy.allowedHosts.has(`${h}:${port}`);
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function blockedAddressReason(address: string): string | null {
  if (!ipaddr.isValid(address)) return `"${address}" is not a valid IP address`;
  let ip = ipaddr.parse(address);

  if (ip.kind() === "ipv6") {
    const v6 = ip as ipaddr.IPv6;
    // ::ffff:127.0.0.1 and friends must be judged as the IPv4 address they carry.
    if (v6.isIPv4MappedAddress()) ip = v6.toIPv4Address();
  }

  const range = ip.range();
  // only "unicast" is globally routable; private, link-local, ULA, 6to4 etc. are blocked
  if (range !== "unicast") return `address ${address} is in a non-public range (${range})`;
  return null;
}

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

// Runs at connect time to stop DNS rebinding. Fails if any resolved address is blocked.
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
