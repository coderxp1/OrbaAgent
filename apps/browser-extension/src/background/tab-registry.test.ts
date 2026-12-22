import { describe, expect, it } from "vitest";
import { TabRegistry } from "./tab-registry";

const A = "https://shop.example";
const B = "https://bank.example";

describe("TabRegistry (default-deny)", () => {
  it("authorizes nothing before any approval", () => {
    const r = new TabRegistry();
    expect(r.isAuthorized(1, A)).toBe(false);
    expect(r.listAuthorized()).toEqual([]);
  });

  it("session grant covers the approved tab+origin only", () => {
    const r = new TabRegistry();
    r.approve(1, A, "session");
    expect(r.isAuthorized(1, A)).toBe(true);
    expect(r.isAuthorized(1, B)).toBe(false);
    expect(r.isAuthorized(2, A)).toBe(false);
  });

  it("origin grant covers any tab showing that origin, and only that origin", () => {
    const r = new TabRegistry();
    r.approve(1, A, "origin");
    expect(r.isAuthorized(2, A)).toBe(true);
    expect(r.isAuthorized(2, B)).toBe(false);
  });

  it("once grant is consumed by a single use", () => {
    const r = new TabRegistry();
    r.approve(1, A, "once");
    expect(r.isAuthorized(1, A)).toBe(true);
    expect(r.consumeOnce(1, A)).toBe(true);
    expect(r.isAuthorized(1, A)).toBe(false);
    expect(r.consumeOnce(1, A)).toBe(false);
  });

  it("navigation to a different origin drops tab-scoped grants", () => {
    const r = new TabRegistry();
    r.approve(1, A, "session");
    r.approve(2, A, "once");
    r.onTabNavigated(1, B);
    r.onTabNavigated(2, B);
    expect(r.isAuthorized(1, A)).toBe(false);
    expect(r.isAuthorized(2, A)).toBe(false);
    // Origin grants are origin-keyed and unaffected by tab navigation.
    r.approve(3, A, "origin");
    r.onTabNavigated(3, B);
    expect(r.isAuthorized(9, A)).toBe(true);
  });

  it("tab close and volatile clear revoke as designed", () => {
    const r = new TabRegistry();
    r.approve(1, A, "session");
    r.approve(2, A, "origin");
    r.onTabClosed(1);
    expect(r.isAuthorized(1, A)).toBe(true); // origin grant still covers it
    r.clearVolatile();
    r.revokeOrigin(A);
    expect(r.isAuthorized(1, A)).toBe(false);
    expect(r.listAuthorized()).toEqual([]);
  });

  it("revoking an origin also drops tab grants bound to it", () => {
    const r = new TabRegistry();
    r.approve(1, A, "session");
    r.approve(1, A, "origin");
    r.revokeOrigin(A);
    expect(r.isAuthorized(1, A)).toBe(false);
  });
});
