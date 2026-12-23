import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_RATE_LIMIT_BUCKETS,
  clientKey,
  rateLimitBucketCount,
  rateLimited,
  trustedProxyHops,
} from "./flows";

function requestWithForwardedFor(xff: string | null): Request {
  const headers = new Headers();
  if (xff !== null) headers.set("x-forwarded-for", xff);
  return new Request("https://orba.test/api/auth/login", { headers });
}

describe("clientKey proxy trust (Register #16)", () => {
  it("ignores forwarding headers entirely when no trusted proxy is configured", () => {
    // Default deployment posture: a caller who can reach the app directly
    // controls these headers, so they must not mint distinct buckets.
    expect(clientKey(requestWithForwardedFor("203.0.113.7"), {})).toBe("unknown");
    expect(clientKey(requestWithForwardedFor("198.51.100.9"), {})).toBe("unknown");
  });

  it("treats invalid ORBA_TRUSTED_PROXY_HOPS values as untrusted", () => {
    for (const value of ["", "0", "-1", "abc"]) {
      expect(trustedProxyHops({ ORBA_TRUSTED_PROXY_HOPS: value })).toBe(0);
      expect(
        clientKey(requestWithForwardedFor("203.0.113.7"), { ORBA_TRUSTED_PROXY_HOPS: value }),
      ).toBe("unknown");
    }
  });

  it("staging chain (2 hops): the client address is the entry Traefik appended, not the first", () => {
    const env = { ORBA_TRUSTED_PROXY_HOPS: "2" };
    // Traefik appends the observed client address; the guest nginx marker
    // appends its own peer last. Everything before Traefik's entry is
    // client-supplied.
    expect(clientKey(requestWithForwardedFor("6.6.6.6, 203.0.113.7, 172.19.0.1"), env)).toBe(
      "203.0.113.7",
    );
  });

  it("rotating the client-supplied prefix does not change the bucket", () => {
    const env = { ORBA_TRUSTED_PROXY_HOPS: "2" };
    const a = clientKey(requestWithForwardedFor("1.1.1.1, 203.0.113.7, 172.19.0.1"), env);
    const b = clientKey(requestWithForwardedFor("2.2.2.2, 3.3.3.3, 203.0.113.7, 172.19.0.1"), env);
    const c = clientKey(requestWithForwardedFor("203.0.113.7, 172.19.0.1"), env);
    expect(a).toBe("203.0.113.7");
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it("production chain (1 hop): the client address is the last entry", () => {
    const env = { ORBA_TRUSTED_PROXY_HOPS: "1" };
    expect(clientKey(requestWithForwardedFor("6.6.6.6, 198.51.100.9"), env)).toBe("198.51.100.9");
    expect(clientKey(requestWithForwardedFor("2001:db8::1"), env)).toBe("2001:db8::1");
  });

  it("falls back to the shared bucket when the trusted position is implausible", () => {
    const env = { ORBA_TRUSTED_PROXY_HOPS: "2" };
    // Chain shorter than the configured hops.
    expect(clientKey(requestWithForwardedFor("203.0.113.7"), env)).toBe("unknown");
    // Trusted position does not hold an IP literal.
    expect(clientKey(requestWithForwardedFor("6.6.6.6, not-an-ip, 172.19.0.1"), env)).toBe(
      "unknown",
    );
    // No header at all.
    expect(clientKey(requestWithForwardedFor(null), env)).toBe("unknown");
  });
});

describe("rateLimited bucket bounds (Register #16)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sweeps expired buckets instead of growing past the cap", () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (let i = 0; i < MAX_RATE_LIMIT_BUCKETS; i += 1) {
      rateLimited(`sweep:${i}`, 5, 1_000);
    }
    expect(rateLimitBucketCount()).toBe(MAX_RATE_LIMIT_BUCKETS);
    now += 2_000; // every filled bucket is now expired
    expect(rateLimited("sweep:fresh", 5, 1_000)).toBe(false);
    expect(rateLimitBucketCount()).toBe(1);
  });

  it("drops the oldest live buckets when a sweep is not enough", () => {
    const now = 5_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const windowMs = 60 * 60_000;
    for (let i = 0; i < MAX_RATE_LIMIT_BUCKETS; i += 1) {
      rateLimited(`cap:${i}`, 5, windowMs);
    }
    expect(rateLimited("cap:new-arrival", 5, windowMs)).toBe(false);
    expect(rateLimitBucketCount()).toBe(MAX_RATE_LIMIT_BUCKETS);
    // The oldest key was evicted: its next hit starts a fresh bucket
    // (count 1, not limited at max 1) instead of continuing at count 2.
    expect(rateLimited("cap:0", 1, windowMs)).toBe(false);
    // A surviving key kept its count: this is its second hit at max 1.
    expect(rateLimited(`cap:${MAX_RATE_LIMIT_BUCKETS - 1}`, 1, windowMs)).toBe(true);
  });

  it("still counts within a window exactly as before", () => {
    expect(rateLimited("plain:counting", 2, 60_000)).toBe(false);
    expect(rateLimited("plain:counting", 2, 60_000)).toBe(false);
    expect(rateLimited("plain:counting", 2, 60_000)).toBe(true);
  });
});
