import { readFile } from "node:fs/promises";
import type { ITool } from "@orbaagent/agent-runtime";
import type { CallerIdentity } from "@orbaagent/shared";
import { z } from "zod";
import { acceptanceInstallationToken } from "./github-acceptance-installation";

const repo = "/repos/coderxp1/orba-agent-acceptance";
const branch = z.string().regex(/^acceptance-[a-z0-9-]{1,48}$/);
const filename = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}\.txt$/);
const contents = z.string().min(1).max(8192);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("inspect") }).strict(),
  z.object({ action: z.literal("initialize"), content: contents }).strict(),
  z.object({ action: z.literal("branch"), branch }).strict(),
  z.object({ action: z.literal("commit"), branch, filename, content: contents }).strict(),
  z.object({ action: z.literal("read"), branch, filename }).strict(),
]);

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
      ? "Write only to coderxp1/orba-agent-acceptance. Initialize an empty repository with README.md on main, create an acceptance-* branch from main, or commit a new text file on that branch."
      : "Inspect coderxp1/orba-agent-acceptance or read a committed text file on an acceptance-* branch.";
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
        const parsed = input.safeParse(raw);
        if (!parsed.success) return reject("Invalid GitHub acceptance operation. Only the configured repository and acceptance branches are allowed.");
        const operation = parsed.data;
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
              const data = await call(repo + "/contents/" + (initialize ? "README.md" : operation.filename), "PUT", {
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
              const data = await call(repo + "/contents/" + operation.filename + "?ref=" + sha);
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

