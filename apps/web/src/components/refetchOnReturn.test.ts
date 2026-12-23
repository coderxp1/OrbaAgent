import { describe, expect, it } from "vitest";
import {
  REFETCH_ON_RETURN_MIN_INTERVAL_MS,
  shouldRefetchOnReturn,
} from "./refetchOnReturn";

describe("shouldRefetchOnReturn", () => {
  it("makes the first return always due (no refetch has run yet)", () => {
    // lastRefetchAt starts at 0 and `now` is an epoch timestamp,
    // so the first return is always past the interval.
    expect(shouldRefetchOnReturn(0, Date.now())).toBe(true);
    expect(shouldRefetchOnReturn(0, 1_700_000_000_000)).toBe(true);
  });

  it("swallows the duplicate events a single return fires together", () => {
    const t0 = 100_000;
    // focus, pageshow and visibilitychange for one return land
    // within milliseconds of each other; only the first is due.
    expect(shouldRefetchOnReturn(t0, t0 + 1)).toBe(false);
    expect(shouldRefetchOnReturn(t0, t0 + 50)).toBe(false);
    expect(shouldRefetchOnReturn(t0, t0 + REFETCH_ON_RETURN_MIN_INTERVAL_MS - 1)).toBe(false);
  });

  it("makes a later, separate return due again", () => {
    const t0 = 100_000;
    expect(shouldRefetchOnReturn(t0, t0 + REFETCH_ON_RETURN_MIN_INTERVAL_MS)).toBe(true);
    expect(shouldRefetchOnReturn(t0, t0 + 60_000)).toBe(true);
  });
});
