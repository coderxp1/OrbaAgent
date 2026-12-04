import { expect, it } from "vitest";
import { parseAcceptanceOperation } from "./github-acceptance-tools";

it("allows only scoped acceptance operations", () => {
  const valid = { action: "commit", branch: "acceptance-chat", filename: "hello.txt", content: "hello" };
  expect(parseAcceptanceOperation(valid)).toEqual(valid);
  expect(parseAcceptanceOperation({ ...valid, repo: "coderxp1/OrbaAgent" })).toBeUndefined();
  expect(parseAcceptanceOperation({ ...valid, branch: "main" })).toBeUndefined();
  expect(parseAcceptanceOperation({ ...valid, filename: "../hello.txt" })).toBeUndefined();
});
