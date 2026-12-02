import { expect, it } from "vitest";
import { resolveAccess } from "./access";

it("expires a seven-day trial at the exact boundary and recognizes a paid period", () => {
  const started = "2026-12-01T10:00:00Z";
  const boundary = Date.parse("2026-12-08T10:00:00Z");
  expect(resolveAccess(started, null, boundary - 1)).toMatchObject({
    allowed: true,
    state: "trial",
  });
  expect(resolveAccess(started, null, boundary)).toMatchObject({
    allowed: false,
    state: "expired",
  });
  const paid = "2027-01-08T10:00:00Z";
  expect(resolveAccess(started, paid, boundary)).toMatchObject({ allowed: true, state: "paid" });
  expect(resolveAccess(started, paid, Date.parse(paid))).toMatchObject({
    allowed: false,
    state: "expired",
  });
});
