import { describe, expect, test } from "bun:test";
import { RateLimiter } from "../src/rate-limiter";

describe("RateLimiter", () => {
  test("allows up to requests_per_minute requests immediately from a single client bucket", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 3 });
    const nowMs = 1_700_000_000_000;

    const first = limiter.check({
      nowMs,
      verified_token: null,
      req: new Request("http://localhost/"),
      server: { requestIP: () => ({ address: "203.0.113.10" }) },
    });
    const second = limiter.check({
      nowMs,
      verified_token: null,
      req: new Request("http://localhost/"),
      server: { requestIP: () => ({ address: "203.0.113.10" }) },
    });
    const third = limiter.check({
      nowMs,
      verified_token: null,
      req: new Request("http://localhost/"),
      server: { requestIP: () => ({ address: "203.0.113.10" }) },
    });

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(third.allowed).toBe(true);
  });

  test("rejects the request after bucket capacity is exhausted and rounds Retry-After up to whole seconds", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 3 });
    const nowMs = 1_700_000_000_000;
    const request = new Request("http://localhost/");
    const server = { requestIP: () => ({ address: "203.0.113.10" }) };

    limiter.check({ nowMs, verified_token: null, req: request, server });
    limiter.check({ nowMs, verified_token: null, req: request, server });
    limiter.check({ nowMs, verified_token: null, req: request, server });
    const rejected = limiter.check({ nowMs, verified_token: null, req: request, server });

    expect(rejected.allowed).toBe(false);
    expect(rejected.retryAfterSeconds).toBe(20);
    expect(rejected.headers["Retry-After"]).toBe("20");
  });

  test("refills tokens continuously at requests_per_minute / 60 tokens per second", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 60 });
    const request = new Request("http://localhost/");
    const server = { requestIP: () => ({ address: "203.0.113.10" }) };
    const startMs = 1_700_000_000_000;

    limiter.check({ nowMs: startMs, verified_token: null, req: request, server });
    const afterHalfSecond = limiter.check({
      nowMs: startMs + 500,
      verified_token: null,
      req: request,
      server,
    });

    expect(afterHalfSecond.allowed).toBe(true);
    expect(afterHalfSecond.headers["X-RateLimit-Remaining"]).toBe("58");
  });

  test("caps refilled tokens at the maximum capacity equal to requests_per_minute", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 2 });
    const request = new Request("http://localhost/");
    const server = { requestIP: () => ({ address: "203.0.113.10" }) };
    const startMs = 1_700_000_000_000;

    limiter.check({ nowMs: startMs, verified_token: null, req: request, server });
    const muchLater = limiter.check({
      nowMs: startMs + 120_000,
      verified_token: null,
      req: request,
      server,
    });

    expect(muchLater.allowed).toBe(true);
    expect(muchLater.headers["X-RateLimit-Limit"]).toBe("2");
    expect(muchLater.headers["X-RateLimit-Remaining"]).toBe("1");
  });

  test("keys a verified token apart from the address, so agents sharing an address keep separate limits", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1 });
    const nowMs = 1_700_000_000_000;
    const sharedIpServer = { requestIP: () => ({ address: "203.0.113.10" }) };
    const req = new Request("http://localhost/");

    expect(limiter.check({ nowMs, req, server: sharedIpServer, verified_token: "server" }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req, server: sharedIpServer, verified_token: "admin" }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req, server: sharedIpServer, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req, server: sharedIpServer, verified_token: "server" }).allowed).toBe(false);
  });

  test("an unverified bearer string does not pick a bucket, so random tokens share the address's limit", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1 });
    const nowMs = 1_700_000_000_000;
    const server = { requestIP: () => ({ address: "203.0.113.10" }) };
    const withToken = (token: string) =>
      new Request("http://localhost/", { headers: { authorization: `Bearer ${token}` } });

    expect(limiter.check({ nowMs, req: withToken("random-1"), server, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: withToken("random-2"), server, verified_token: null }).allowed).toBe(false);
  });

  test("uses the peer address when no token was verified", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1 });
    const nowMs = 1_700_000_000_000;
    const req = new Request("http://localhost/");

    const firstIpA = limiter.check({ nowMs, req, server: { requestIP: () => ({ address: "203.0.113.10" }) }, verified_token: null });
    const firstIpB = limiter.check({ nowMs, req, server: { requestIP: () => ({ address: "203.0.113.11" }) }, verified_token: null });

    expect(firstIpA.allowed).toBe(true);
    expect(firstIpB.allowed).toBe(true);
  });

  test("ignores X-Forwarded-For without trust_proxy, so a spoofed header buys no fresh bucket", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1 });
    const nowMs = 1_700_000_000_000;
    const server = { requestIP: () => ({ address: "203.0.113.10" }) };
    const forwarded = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });

    expect(limiter.check({ nowMs, req: forwarded("198.51.100.42"), server, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.43"), server, verified_token: null }).allowed).toBe(false);
  });

  test("with trust_proxy = true, a real peer address no longer hides the forwarded client", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: true });
    const nowMs = 1_700_000_000_000;
    const gateway = { requestIP: () => ({ address: "10.0.0.5" }) };
    const forwarded = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });

    // Two agents behind one gateway, sharing its token, keep separate buckets.
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.42"), server: gateway, verified_token: "server" }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.43"), server: gateway, verified_token: "server" }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.42"), server: gateway, verified_token: "server" }).allowed).toBe(false);
  });

  test("takes the right-most forwarded hop, which the proxy wrote, not entries the client sent", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: true });
    const nowMs = 1_700_000_000_000;
    const proxy = { requestIP: () => ({ address: "10.0.0.5" }) };
    const forwarded = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });

    expect(limiter.check({ nowMs, req: forwarded("1.1.1.1, 198.51.100.42"), server: proxy, verified_token: null }).allowed).toBe(true);
    // A new spoofed left-hand entry from the same client does not buy a fresh bucket.
    expect(limiter.check({ nowMs, req: forwarded("2.2.2.2, 198.51.100.42"), server: proxy, verified_token: null }).allowed).toBe(false);
  });

  test("a trust_proxy list honors only listed peers and skips listed hops", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: ["10.0.0.0/8"] });
    const nowMs = 1_700_000_000_000;
    const forwarded = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });
    const listedPeer = { requestIP: () => ({ address: "::ffff:10.0.0.5" }) };
    const otherPeer = { requestIP: () => ({ address: "203.0.113.10" }) };

    // Two proxies in a row: the client is the first hop that is not a listed proxy.
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.42, 10.1.1.1"), server: listedPeer, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.42, 10.2.2.2"), server: listedPeer, verified_token: null }).allowed).toBe(false);
    // A peer outside the list cannot choose its bucket through the header.
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.50"), server: otherPeer, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.51"), server: otherPeer, verified_token: null }).allowed).toBe(false);
  });

  test("a malformed right-most hop falls back to the token or the peer instead of a client entry", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: true });
    const nowMs = 1_700_000_000_000;
    const proxy = { requestIP: () => ({ address: "10.0.0.5" }) };
    const forwarded = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });

    expect(limiter.check({ nowMs, req: forwarded("198.51.100.42, unknown"), server: proxy, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.43, unknown"), server: proxy, verified_token: null }).allowed).toBe(false);
  });

  test("drops a port from a forwarded hop, and matches list entries in IPv4-mapped form", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: ["::ffff:10.0.0.5"] });
    const nowMs = 1_700_000_000_000;
    const proxy = { requestIP: () => ({ address: "10.0.0.5" }) };
    const forwarded = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });

    expect(limiter.check({ nowMs, req: forwarded("198.51.100.1:51234"), server: proxy, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req: forwarded("198.51.100.1:40000"), server: proxy, verified_token: null }).allowed).toBe(false);
    expect(limiter.check({ nowMs, req: forwarded("[2001:db8::1]:443"), server: proxy, verified_token: null }).allowed).toBe(true);
  });

  test("an unknown peer reads the header only under trust_proxy = true", () => {
    const nowMs = 1_700_000_000_000;
    const noPeer = { requestIP: () => null };
    const forwarded = (xff: string) => new Request("http://localhost/", { headers: { "x-forwarded-for": xff } });

    const any = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: true });
    expect(any.check({ nowMs, req: forwarded("198.51.100.1"), server: noPeer, verified_token: null }).allowed).toBe(true);
    expect(any.check({ nowMs, req: forwarded("198.51.100.2"), server: noPeer, verified_token: null }).allowed).toBe(true);

    const listed = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: ["10.0.0.5"] });
    expect(listed.check({ nowMs, req: forwarded("198.51.100.1"), server: noPeer, verified_token: null }).allowed).toBe(true);
    expect(listed.check({ nowMs, req: forwarded("198.51.100.2"), server: noPeer, verified_token: null }).allowed).toBe(false);
  });

  test("a gateway that forwards nothing is one client", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1, trust_proxy: true });
    const nowMs = 1_700_000_000_000;
    const gateway = { requestIP: () => ({ address: "10.0.0.5" }) };
    const req = new Request("http://localhost/");

    expect(limiter.check({ nowMs, req, server: gateway, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req, server: gateway, verified_token: null }).allowed).toBe(false);
  });

  test("shares one bucket when neither a peer address nor a token is known", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 1 });
    const nowMs = 1_700_000_000_000;
    const req = new Request("http://localhost/");
    const server = { requestIP: () => null };

    expect(limiter.check({ nowMs, req, server, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req, server, verified_token: null }).allowed).toBe(false);
  });

  test("reads its settings on every check, so a reload applies without a restart", () => {
    let settings = { enabled: false, requests_per_minute: 1 };
    const limiter = new RateLimiter(() => settings);
    const nowMs = 1_700_000_000_000;
    const req = new Request("http://localhost/");
    const server = { requestIP: () => ({ address: "203.0.113.10" }) };

    expect(limiter.check({ nowMs, req, server, verified_token: null }).headers).toEqual({});
    settings = { enabled: true, requests_per_minute: 1 };
    expect(limiter.check({ nowMs, req, server, verified_token: null }).allowed).toBe(true);
    expect(limiter.check({ nowMs, req, server, verified_token: null }).allowed).toBe(false);
  });

  // Eviction is keyed by peer address here, since tokens map to two buckets at most.
  const byAddress = (limiter: RateLimiter, nowMs: number) => (id: string) =>
    limiter.check({ nowMs, req: new Request("http://localhost/"), server: { requestIP: () => ({ address: id }) }, verified_token: null });

  test("caps the bucket map at max_buckets by evicting the oldest entry", () => {
    const check = byAddress(new RateLimiter({ enabled: true, requests_per_minute: 1 }, { max_buckets: 2 }), 1_700_000_000_000);

    expect(check("10.0.0.1").allowed).toBe(true); // bucket a created, exhausted
    expect(check("10.0.0.2").allowed).toBe(true); // bucket b created, exhausted; map at capacity {a, b}
    expect(check("10.0.0.3").allowed).toBe(true); // new id at capacity: evicts oldest (a); map is now {b, c}
    expect(check("10.0.0.1").allowed).toBe(true); // a's bucket was evicted, so it gets a fresh one
  });

  test("touching a bucket protects it from eviction ahead of idler ones (LRU)", () => {
    const check = byAddress(new RateLimiter({ enabled: true, requests_per_minute: 1 }, { max_buckets: 2 }), 1_700_000_000_000);

    expect(check("10.0.0.1").allowed).toBe(true); // bucket a created, exhausted
    expect(check("10.0.0.2").allowed).toBe(true); // bucket b created, exhausted; map at capacity {a, b}
    expect(check("10.0.0.1").allowed).toBe(false); // touch a: still exhausted, but now most-recently-used
    expect(check("10.0.0.3").allowed).toBe(true); // new id at capacity: evicts LRU (b), not a; map is now {a, c}
    expect(check("10.0.0.1").allowed).toBe(false); // a survived eviction: still the same exhausted bucket
    expect(check("10.0.0.2").allowed).toBe(true); // b's bucket was evicted, so it gets a fresh one
  });

  test("does not evict buckets while under max_buckets capacity", () => {
    const check = byAddress(new RateLimiter({ enabled: true, requests_per_minute: 1 }, { max_buckets: 10_000 }), 1_700_000_000_000);

    expect(check("10.0.0.1").allowed).toBe(true);
    for (let i = 0; i < 100; i++) check(`10.1.0.${i}`);
    expect(check("10.0.0.1").allowed).toBe(false); // a's bucket must still be the original exhausted one
  });

  test("returns rate limit headers on allowed responses", () => {
    const limiter = new RateLimiter({ enabled: true, requests_per_minute: 60 });

    const result = limiter.check({
      nowMs: 1_700_000_000_000,
      verified_token: null,
      req: new Request("http://localhost/"),
      server: { requestIP: () => ({ address: "203.0.113.10" }) },
    });

    expect(result.headers["X-RateLimit-Limit"]).toBe("60");
    expect(result.headers["X-RateLimit-Remaining"]).toBe("59");
    expect(result.headers["X-RateLimit-Reset"]).toBe("1700000001");
  });
});
