import { expect, it } from "vitest";
import { snapshotDigest } from "./project-worker-snapshot";

it("binds review to the entire source tree independently of worker enumeration order", () => {
  const page=Buffer.from("<h1>Review me</h1>");
  const css=Buffer.from("h1 {color: navy}");
  const first=new Map([["index.html", page],["styles.css",css]]);
  expect(snapshotDigest(first)).toBe(snapshotDigest(new Map([["styles.css",css],["index.html",page]])));
  expect(snapshotDigest(first)).not.toBe(snapshotDigest(new Map([["index.html",page],["styles.css",Buffer.from("h1 {color: red}")]])));
  expect(snapshotDigest(first)).not.toBe(snapshotDigest(new Map([["index.html",page],["other.css",css]])));
});
