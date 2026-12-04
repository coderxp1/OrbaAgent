import { expect, it } from "vitest";
import { parseAcceptanceOperation } from "./github-acceptance-tools";

it("allows only scoped acceptance operations", () => {
  const valid = { action: "commit", branch: "acceptance-chat", filename: "hello.txt", content: "hello" };
  expect(parseAcceptanceOperation(valid)).toEqual(valid);
  expect(parseAcceptanceOperation({ ...valid, repo: "coderxp1/OrbaAgent" })).toBeUndefined();
  expect(parseAcceptanceOperation({ ...valid, branch: "main" })).toBeUndefined();
  expect(parseAcceptanceOperation({ ...valid, filename: "../hello.txt" })).toBeUndefined();
});

it("accepts nested application sources and blocks special paths", () => {
  const base = { action: "commit", branch: "acceptance-app", content: "fixture" };
  for (const filename of ["src/app.tsx", "api/server.py", "Dockerfile", "package.json"]) {
    expect(parseAcceptanceOperation({ ...base, filename })).toMatchObject({ filename });
  }
  for (const filename of [".github/workflows/build.yml", "src/../main.ts",
    "/src/main.ts", "src%2Fmain.ts", "src\\main.ts", "config/secrets.json", ".env"]) {
    expect(parseAcceptanceOperation({ ...base, filename })).toBeUndefined();
  }
});
