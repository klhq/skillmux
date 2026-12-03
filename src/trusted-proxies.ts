import { BlockList, isIP } from "node:net";

/**
 * `server.rate_limit.trust_proxy`: `false` trusts no proxy, `true` trusts whatever peer
 * connects (one proxy in front, and nothing else can reach the port), and a list names the
 * proxy addresses or CIDR ranges to trust.
 */
export type TrustProxySetting = boolean | string[];

/** Strips the IPv4-mapped IPv6 prefix a dual-stack listener reports, so 10.0.0.1 matches either way. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim().replace(/^\[|\]$/g, "");
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(trimmed) ? trimmed.slice(7) : trimmed;
}

/** Why a trust_proxy entry is not an IP address or CIDR range, or null when it is one. */
export function trustProxyEntryError(entry: string): string | null {
  const [address, prefix, extra] = entry.trim().split("/");
  const family = isIP(address ?? "");
  if (extra !== undefined || family === 0) return `"${entry}" is not an IP address or CIDR range`;
  if (prefix === undefined) return null;
  const bits = Number(prefix);
  const max = family === 4 ? 32 : 128;
  if (!/^\d+$/.test(prefix) || bits > max) return `"${entry}" has a prefix length outside 0-${max}`;
  return null;
}

/**
 * Reads trust_proxy from a variable or `config set`: "true", "false", or a comma-separated
 * list of addresses and CIDR ranges. Validation happens with the rest of the config.
 */
export function parseTrustProxyValue(value: string): TrustProxySetting {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return trimmed.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

export interface ProxyMatcher {
  /** Whether a request from this peer may set the client address through X-Forwarded-For. */
  trusts(address: string): boolean;
  /** Whether the list names this address, so a hop it appended can be skipped. Always false for `true`. */
  listed(address: string): boolean;
}

export function buildProxyMatcher(setting: TrustProxySetting | undefined): ProxyMatcher {
  if (setting === true) return { trusts: () => true, listed: () => false };
  if (!setting || setting.length === 0) return { trusts: () => false, listed: () => false };
  const list = new BlockList();
  for (const entry of setting) {
    const [address, prefix] = entry.trim().split("/");
    const family = isIP(address!) === 6 ? "ipv6" : "ipv4";
    if (prefix === undefined) list.addAddress(address!, family);
    else list.addSubnet(address!, Number(prefix), family);
  }
  const listed = (raw: string) => {
    const address = normalizeAddress(raw);
    const family = isIP(address);
    return family !== 0 && list.check(address, family === 6 ? "ipv6" : "ipv4");
  };
  return { trusts: listed, listed };
}

/**
 * The client address from X-Forwarded-For. Each proxy appends the address it saw, so the
 * right-most entry is the one the trusted peer wrote, and entries to its left are whatever the
 * client sent. With a list, hops that are themselves listed proxies are skipped from the right.
 * Returns null when the header is absent, or when the walk meets an entry that is not an IP
 * address: skipping it would hand the choice to an entry the client wrote.
 */
export function forwardedClient(header: string | null, matcher: ProxyMatcher): string | null {
  if (!header) return null;
  const hops = header.split(",").map(normalizeAddress);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    if (isIP(hop) === 0) return null;
    if (!matcher.listed(hop)) return hop;
  }
  // Every hop is a listed proxy: the request started on one of them.
  return hops[0] ?? null;
}
