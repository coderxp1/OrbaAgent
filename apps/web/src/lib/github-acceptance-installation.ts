import { createSign } from "node:crypto";

const repository = "coderxp1/orba-agent-acceptance";

export async function acceptanceInstallationToken(
  config: { appId: string; installationId: string; privateKey: string },
  request: typeof fetch = fetch,
): Promise<string> {
  const { appId, installationId, privateKey } = config;
  if (!/^\d+$/.test(appId) || !/^\d+$/.test(installationId)) throw new Error("Invalid GitHub App configuration");
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iss: appId, iat: now - 60, exp: now + 480 });
  const jwt = data + "." + createSign("RSA-SHA256").update(data).sign(privateKey, "base64url");
  const response = await request(
    "https://api.github.com/app/installations/" + installationId + "/access_tokens",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + jwt,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        repositories: ["orba-agent-acceptance"],
        permissions: { contents: "write", metadata: "read" },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok) throw new Error("GitHub installation authorization failed");
  const grant = await response.json();
  if (
    typeof grant.token !== "string" || !grant.token || /\s/.test(grant.token) ||
    grant.repository_selection !== "selected" ||
    !Array.isArray(grant.repositories) || grant.repositories.length !== 1 ||
    grant.repositories[0]?.full_name !== repository ||
    grant.permissions?.contents !== "write" || grant.permissions?.metadata !== "read" ||
    Object.keys(grant.permissions).length !== 2
  ) throw new Error("GitHub installation token did not match the acceptance scope");
  return grant.token;
}
