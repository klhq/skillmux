import { buildProxyMatcher, forwardedClient, normalizeAddress, type ProxyMatcher, type TrustProxySetting } from "./trusted-proxies";

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

// SMX-93: bounds memory even when an attacker (behind a trust_proxy-honored
// reverse proxy) mints unbounded distinct X-Forwarded-For values, or a
// long-running deployment simply accumulates many distinct legitimate
// clients over time. Past this many entries, the least-recently-used
// bucket is evicted to make room — active clients are never evicted ahead
// of idle ones.
const DEFAULT_MAX_BUCKETS = 10_000;

export interface RateLimitSettings {
  enabled: boolean;
  requests_per_minute: number;
  trust_proxy?: TrustProxySetting;
}

export interface RateLimitCheckInput {
  nowMs: number;
  req: Request;
  server: {
    requestIP(request: Request): { address: string } | null;
  };
  /**
   * The token the request carried, once the server has checked it. Null for no token or a
   * token that matched neither, so an unverified string never picks a bucket.
   */
  verified_token: "server" | "admin" | null;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds?: number;
  headers: Record<string, string>;
}

export class RateLimiter {
  private settings: () => RateLimitSettings;
  private max_buckets: number;
  private buckets = new Map<string, Bucket>();
  private matcherFor: TrustProxySetting | undefined;
  private matcher: ProxyMatcher = buildProxyMatcher(undefined);

  /**
   * Pass a function to follow a hot reload: the limiter reads the settings on every check.
   */
  constructor(settings: RateLimitSettings | (() => RateLimitSettings), options?: { max_buckets?: number }) {
    this.settings = typeof settings === "function" ? settings : () => settings;
    this.max_buckets = options?.max_buckets ?? DEFAULT_MAX_BUCKETS;
  }

  private proxyMatcher(setting: TrustProxySetting | undefined): ProxyMatcher {
    if (setting !== this.matcherFor) {
      this.matcher = buildProxyMatcher(setting);
      this.matcherFor = setting;
    }
    return this.matcher;
  }

  /**
   * Which client a request counts against. Behind a trusted proxy, the address the proxy
   * forwarded. Otherwise the verified token, so agents sharing one address keep separate
   * limits. Otherwise the peer address. A gateway that forwards no address is one client.
   */
  clientKey(input: Omit<RateLimitCheckInput, "nowMs">, trustProxy: TrustProxySetting | undefined): string {
    const raw = input.server.requestIP(input.req)?.address;
    const peer = raw ? normalizeAddress(raw) : null;
    const matcher = this.proxyMatcher(trustProxy);
    // A listener that cannot name the peer, such as a unix socket, is trusted only by `true`.
    if (peer ? matcher.trusts(peer) : trustProxy === true) {
      const client = forwardedClient(input.req.headers.get("x-forwarded-for"), matcher);
      if (client) return `addr:${client}`;
    }
    if (input.verified_token) return `token:${input.verified_token}`;
    return `addr:${peer ?? "unknown"}`;
  }

  check(input: RateLimitCheckInput): RateLimitCheckResult {
    const settings = this.settings();
    if (!settings.enabled) {
      return { allowed: true, headers: {} };
    }
    const requests_per_minute = settings.requests_per_minute;

    // 1. Resolve identifier
    const id = this.clientKey(input, settings.trust_proxy);

    // 2. Retrieve or initialize bucket
    let bucket = this.buckets.get(id);
    if (bucket) {
      // Map iteration order is insertion order, so re-inserting on touch
      // marks this entry as most-recently-used and moves it out of the
      // eviction path below.
      this.buckets.delete(id);
      this.buckets.set(id, bucket);
    } else {
      if (this.buckets.size >= this.max_buckets) {
        const oldestId = this.buckets.keys().next().value;
        if (oldestId !== undefined) {
          this.buckets.delete(oldestId);
        }
      }
      bucket = {
        tokens: requests_per_minute,
        lastRefillMs: input.nowMs,
      };
      this.buckets.set(id, bucket);
    }

    // 3. Refill tokens
    const elapsedMs = input.nowMs - bucket.lastRefillMs;
    if (elapsedMs > 0) {
      const refillRatePerMs = requests_per_minute / (60 * 1000);
      const refilled = elapsedMs * refillRatePerMs;
      bucket.tokens = Math.min(requests_per_minute, bucket.tokens + refilled);
      bucket.lastRefillMs = input.nowMs;
    }
    // A reload can lower the limit below what a bucket holds.
    bucket.tokens = Math.min(requests_per_minute, bucket.tokens);

    // 4. Determine allowed status
    let allowed = false;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      allowed = true;
    }

    // Calculate headers
    const headers: Record<string, string> = {
      "X-RateLimit-Limit": requests_per_minute.toString(),
      "X-RateLimit-Remaining": Math.floor(bucket.tokens).toString(),
    };

    const refillRatePerSec = requests_per_minute / 60;
    const missingTokens = requests_per_minute - bucket.tokens;
    const resetTimeSeconds = Math.ceil(input.nowMs / 1000 + (missingTokens / refillRatePerSec));
    headers["X-RateLimit-Reset"] = resetTimeSeconds.toString();

    if (allowed) {
      return { allowed, headers };
    } else {
      const neededTokens = 1 - bucket.tokens;
      const retryAfterSeconds = Math.ceil(neededTokens / refillRatePerSec);
      headers["Retry-After"] = retryAfterSeconds.toString();
      return {
        allowed,
        retryAfterSeconds,
        headers,
      };
    }
  }
}
