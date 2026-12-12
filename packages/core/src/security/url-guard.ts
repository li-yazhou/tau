import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "0.0.0.0",
]);

export interface DnsLookupEntry {
  readonly address: string;
  readonly family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly DnsLookupEntry[]>;

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;

  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) {
    return true;
  }

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const unbracketed =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1).toLowerCase() : host.toLowerCase();
  if (!unbracketed.includes(":")) return false;

  if (unbracketed === "::1" || unbracketed === "::") return true;
  if (unbracketed.startsWith("fe80:") || unbracketed.startsWith("fc") || unbracketed.startsWith("fd")) {
    return true;
  }

  // IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (unbracketed.startsWith("::ffff:")) {
    const tail = unbracketed.slice("::ffff:".length);
    if (isPrivateIpv4(tail)) return true;
    const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexPair && hexPair[1] && hexPair[2]) {
      const hi = Number.parseInt(hexPair[1], 16);
      const lo = Number.parseInt(hexPair[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isPrivateIpv4(dotted)) return true;
    }
  }

  return false;
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to loopback, private, link-local,
 * CGNAT, or unspecified ranges (unsafe for outbound SSRF-protected requests).
 */
export function isPrivateIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (!normalized) return true;
  return isPrivateIpv4(normalized) || isPrivateIpv6(normalized);
}

/**
 * Validates that a URL targets a public HTTP(S) host and blocks SSRF attempts
 * against local files, loopback, link-local metadata endpoints, and private networks.
 */
export function validatePublicHttpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("URL must not be empty");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (only http: and https: are allowed)`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are blocked by security policy");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isPrivateIpv4(host) ||
    isPrivateIpv6(host)
  ) {
    throw new Error(`Blocked non-public or loopback URL host "${parsed.hostname}" (SSRF protection)`);
  }

  return parsed;
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  return dnsLookup(hostname, { all: true, verbatim: true });
};

/**
 * Performs full SSRF validation for direct local HTTP requests:
 * 1) Syntactic & hostname validation via `validatePublicHttpUrl`
 * 2) DNS resolution check rejecting any hostname that resolves to a private/loopback/link-local IP
 *    (blocks DNS rebinding / nip.io style SSRF bypasses).
 */
export async function validatePublicHttpUrlWithDns(
  rawUrl: string,
  options: { readonly lookup?: DnsLookupFn } = {}
): Promise<{ readonly url: URL; readonly addresses: readonly string[] }> {
  const url = validatePublicHttpUrl(rawUrl);
  const rawHost = url.hostname.startsWith("[") && url.hostname.endsWith("]")
    ? url.hostname.slice(1, -1)
    : url.hostname;

  if (isIP(rawHost) !== 0) {
    if (isPrivateIpAddress(rawHost)) {
      throw new Error(`Blocked non-public IP address "${rawHost}" (SSRF protection)`);
    }
    return { url, addresses: [rawHost] };
  }

  const lookup = options.lookup ?? defaultDnsLookup;
  let records: readonly DnsLookupEntry[];
  try {
    records = await lookup(rawHost);
  } catch (err) {
    throw new Error(
      `Failed to resolve DNS for "${rawHost}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${rawHost}"`);
  }

  const addresses: string[] = [];
  for (const record of records) {
    if (isPrivateIpAddress(record.address)) {
      throw new Error(
        `Blocked host "${rawHost}" resolving to non-public IP "${record.address}" (SSRF protection)`
      );
    }
    addresses.push(record.address);
  }

  return { url, addresses };
}
