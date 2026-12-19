import { expect, it, vi } from "vitest";
import { commitAcceptanceTree, parseAcceptanceOperation } from "./github-acceptance-tools";

it("allows only scoped acceptance operations", () => {
  const valid = { action: "commit", branch: "acceptance-chat", filename: "hello.txt", content: "hello" };
  expect(parseAcceptanceOperation(valid)).toEqual(valid);
  const head = { action: "head", branch: valid.branch };
  expect(parseAcceptanceOperation(head)).toEqual(head);
  expect(parseAcceptanceOperation({ ...head, branch: "main" })).toBeUndefined();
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

const sourceCommit = {
  action: "commit_tree",
  branch: "acceptance-app",
  expectedHead: "a".repeat(40),
  files: [
    { path: "src/app.tsx", content: "export const title = '✓';" },
    { path: "api/server.py", content: "print('api')" },
  ],
} as const;
const sourceOperation = { ...sourceCommit, files: [...sourceCommit.files] };
const sha = "b".repeat(40);
const gitCommit = {
  data: { createCommitOnBranch: { commit: {
    oid: sha,
    parents: { nodes: [{ oid: sourceCommit.expectedHead }] },
  } } },
};

it("rejects malformed or out-of-scope atomic source changes before GitHub", async () => {
  const first = sourceOperation.files[0];
  const oversized = "é".repeat(20_000);
  for (const raw of [
    { ...sourceOperation, branch: "main" },
    { ...sourceOperation, repository: "coderxp1/OrbaAgent" },
    { ...sourceOperation, expectedHead: "HEAD" },
    { ...sourceOperation, files: [] },
    { ...sourceOperation, files: [first, { ...first, path: "SRC/app.tsx" }] },
    { ...sourceOperation, files: [first, { ...first, path: "SRC/other.tsx" }] },
    { ...sourceOperation, files: [first, { ...first, path: "src/app.tsx/index.ts" }] },
    { ...sourceOperation, files: [first, { ...first, path: ".github/workflows/check.yml" }] },
    { ...sourceOperation, files: [{ ...first, content: oversized }] },
    { ...sourceOperation, files: Array.from({ length: 10 }, (_, index) =>
      ({ path: `file-${index}.ts`, content: "a".repeat(30_000) })) },
  ]) {
    expect(parseAcceptanceOperation(raw)).toBeUndefined();
  }
  const call = vi.fn();
  await expect(commitAcceptanceTree({ ...sourceOperation, branch: "main" }, call)).rejects.toThrow("Invalid acceptance");
  expect(call).not.toHaveBeenCalled();
});

it("writes one atomic commit against the expected head and reads every file at its verified SHA", async () => {
  const call = vi.fn().mockResolvedValueOnce(gitCommit);
  for (const entry of sourceOperation.files) {
    call.mockResolvedValueOnce({
      type: "file",
      encoding: "base64",
      size: Buffer.byteLength(entry.content),
      content: Buffer.from(entry.content).toString("base64"),
    });
  }
  expect(await commitAcceptanceTree(sourceOperation, call)).toEqual({
    sha,
    url: `https://github.com/coderxp1/orba-agent-acceptance/commit/${sha}`,
    paths: ["src/app.tsx", "api/server.py"],
  });
  const additions = sourceOperation.files.map(({ path, content }) => ({
    path, contents: Buffer.from(content).toString("base64"),
  }));
  expect(call).toHaveBeenNthCalledWith(1, "/graphql", "POST", {
    query: expect.stringContaining("createCommitOnBranch"),
    variables: { input: {
      branch: { repositoryNameWithOwner: "coderxp1/orba-agent-acceptance", branchName: "acceptance-app" },
      expectedHeadOid: sourceOperation.expectedHead,
      message: { headline: "Commit Orba acceptance application sources" },
      fileChanges: { additions },
    } },
  });
  expect(call).toHaveBeenNthCalledWith(2, `/repos/coderxp1/orba-agent-acceptance/contents/src/app.tsx?ref=${sha}`);
  expect(call).toHaveBeenNthCalledWith(3, `/repos/coderxp1/orba-agent-acceptance/contents/api/server.py?ref=${sha}`);
  expect(call).toHaveBeenCalledTimes(3);
});

it("does not retry or report success for a stale head or mismatched file contents", async () => {
  const stale = vi.fn().mockResolvedValueOnce({ errors: [{ message: "Expected branch head changed" }] });
  await expect(commitAcceptanceTree(sourceOperation, stale)).rejects.toThrow("could not be confirmed");
  expect(stale).toHaveBeenCalledTimes(1);

  const mismatch = vi.fn().mockResolvedValueOnce(gitCommit).mockResolvedValue({
    type: "file", encoding: "base64", size: 1, content: "eA==",
  });
  await expect(commitAcceptanceTree(sourceOperation, mismatch)).rejects.toThrow("readback did not match");
  expect(mismatch.mock.calls.filter(([url]) => url === "/graphql")).toHaveLength(1);
});
