import { readFile } from "node:fs/promises";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";
import { acceptanceInstallationToken } from "./github-acceptance-installation";

const repo = "/repos/coderxp1/orba-agent-acceptance";
type Operation =
  | { action: "inspect" }
  | { action: "initialize"; content: string }
  | { action: "branch"; branch: string }
  | { action: "commit"; branch: string; filename: string; content: string }
  | { action: "read"; branch: string; filename: string };

function isSourcePath(filename: string): boolean {
  const segments = filename.split("/");
  if (filename.length > 240 || segments.length > 8 ||
      !segments.every((part) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/.test(part) &&
        !part.endsWith(".") && !/^(?:env|secrets?|credentials?)(?:\.|$)/i.test(part))) return false;
  const leaf = segments.at(-1)!;
  return leaf === "Dockerfile" || /\.(?:txt|md|html|css|js|jsx|mjs|cjs|ts|tsx|py|json|ya?ml|toml|sql|lock)$/i.test(leaf);
}

export function parseAcceptanceOperation(raw: Record<string, unknown>): Operation | undefined {
  const { action, branch, filename, content } = raw;
  const keys = Object.keys(raw).length;
  const validContent = typeof content === "string" && content.length > 0 && content.length <= 8192;
  if (action === "inspect" && keys === 1) return { action };
  if (action === "initialize" && keys === 2 && validContent) return { action, content };
  if (typeof branch !== "string" || !/^acceptance-[a-z0-9-]{1,48}$/.test(branch)) return;
  if (action === "branch" && keys === 2) return { action, branch };
  if (typeof filename !== "string" || !isSourcePath(filename)) return;
  if (action === "commit" && keys === 4 && validContent) return { action, branch, filename, content };
  if (action === "read" && keys === 3) return { action, branch, filename };
}

export function acceptanceGitHubTools(identity: Pick<CallerIdentity, "authenticated" | "tenantId" | "userId">): ITool[] {
  const { ORBA_ACCEPTANCE_GITHUB_KEY_FILE: keyFile, ORBA_ACCEPTANCE_GITHUB_APP_ID: appId,
    ORBA_ACCEPTANCE_GITHUB_INSTALLATION_ID: installationId } = process.env;
  const { tenantId, userId } = identity;
  if (!identity.authenticated || !keyFile?.startsWith("/") || !appId || !installationId ||
    tenantId !== process.env.ORBA_PRIVATE_WORKSPACE_TENANT ||
    userId !== process.env.ORBA_PRIVATE_WORKSPACE_USER) return [];

  return [false, true].map((write) => {
    const name = write ? "github_acceptance_write" : "github_acceptance_read";
    const description = write
      ? "Write only to coderxp1/orba-agent-acceptance. Initialize an empty repository with README.md on main, create an acceptance-* branch from main, or commit a new source file on that branch."
      : "Inspect coderxp1/orba-agent-acceptance or read a committed source file on an acceptance-* branch.";
    const parameters = {
      type: "object",
      properties: {
        action: { type: "string", enum: write ? ["initialize", "branch", "commit"] : ["inspect", "read"] },
        branch: { type: "string", pattern: "^acceptance-[a-z0-9-]{1,48}$" },
        filename: { type: "string" },
        ...(write ? { content: { type: "string", maxLength: 8192 } } : {}),
      },
      required: ["action"], additionalProperties: false,
    };
    return {
      definition: { name, description, parameters },
      metadata: { name, description, parameters, category: "git", provider: "native",
        riskTier: write ? "TIER_1_WRITE" : "TIER_0_READ", keywords: ["github", "acceptance", "repository"] },
      async execute(args, context) {
        const { _toolCallId, ...raw } = args;
        const base = { name, toolCallId: String(_toolCallId ?? "") };
        const reject = (error: string) => ({ ...base, success: false, output: "", error });
        if (context.tenantId !== tenantId || context.userId !== userId) return reject("GitHub acceptance access denied.");
        const operation = parseAcceptanceOperation(raw);
        if (!operation) return reject("Invalid GitHub acceptance operation. Only the configured repository and acceptance branches are allowed.");
        if (write === ["inspect", "read"].includes(operation.action)) return reject("Operation does not match the authorized tool.");
        let token: string | undefined;
        try {
          token = await acceptanceInstallationToken({ appId, installationId, privateKey: await readFile(keyFile, "utf8") });
          async function call(path: string, method = "GET", body?: object) {
            const response = await fetch("https://api.github.com" + path, {
              method, redirect: "error", signal: AbortSignal.timeout(10000),
              headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
              body: body && JSON.stringify(body),
            });
            if (!response.ok) throw new Error("GitHub HTTP " + response.status);
            return response.status === 204 ? undefined : await response.json();
          }
          const sourcePath = "filename" in operation
            ? operation.filename.split("/").map(encodeURIComponent).join("/")
            : undefined;
          let result: unknown;
          switch (operation.action) {
            case "inspect": {
              const data = await call(repo);
              const refs = await call(repo + "/branches?per_page=1");
              result = { repository: data.full_name, private: data.private, empty: refs.length === 0, defaultBranch: data.default_branch };
              break;
            }
            case "initialize":
            case "commit": {
              const initialize = operation.action === "initialize";
              if (initialize && (await call(repo + "/branches?per_page=1")).length !== 0)
                return reject("Repository is already initialized.");
              const data = await call(repo + "/contents/" + (initialize ? "README.md" : sourcePath), "PUT", {
                message: initialize ? "Initialize Orba acceptance repository" : "Add Orba acceptance test file",
                content: Buffer.from(operation.content).toString("base64"),
                ...(initialize ? {} : { branch: operation.branch }),
              });
              result = { sha: data.commit.sha, url: data.commit.html_url };
              break;
            }
            case "branch": {
              const ref = await call(repo + "/git/ref/heads/main");
              const data = await call(repo + "/git/refs", "POST", { ref: "refs/heads/" + operation.branch, sha: ref.object.sha });
              result = { ref: data.ref, sha: data.object.sha };
              break;
            }
            case "read": {
              const ref = await call(repo + "/git/ref/heads/" + operation.branch);
              const sha = ref.object.sha;
              if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return reject("Invalid GitHub commit reference.");
              const data = await call(repo + "/contents/" + sourcePath + "?ref=" + sha);
              if (data.type !== "file" || data.encoding !== "base64" || data.size > 32768) return reject("Unsupported GitHub file.");
              result = { sha, url: "https://github.com" + repo.replace("/repos", "") + "/commit/" + sha,
                content: Buffer.from(data.content, "base64").toString("utf8") };
              break;
            }
          }
          return { ...base, success: true, output: JSON.stringify(result) };
        } catch {
          return reject("GitHub operation could not be confirmed. Inspect repository state before repeating any write.");
        } finally {
          if (token) await fetch("https://api.github.com/installation/token", {
            method: "DELETE", redirect: "error", signal: AbortSignal.timeout(3000),
            headers: { Authorization: "Bearer " + token },
          }).catch(() => undefined);
        }
      },
    };
  });
}

