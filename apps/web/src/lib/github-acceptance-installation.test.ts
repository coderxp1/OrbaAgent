import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { acceptanceInstallationToken } from "./github-acceptance-installation";

it("requests a single-repository grant and rejects a broader response", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const config = { appId: "1", installationId: "2", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
  const grant = {
    token: "fixture",
    repository_selection: "selected",
    repositories: [{ full_name: "coderxp1/orba-agent-acceptance" }],
    permissions: { contents: "write", metadata: "read" },
  };
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(grant))
    .mockResolvedValueOnce(Response.json({ ...grant, repository_selection: "all" }));
  await expect(acceptanceInstallationToken(config, request)).resolves.toBe("fixture");
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
    repositories: ["orba-agent-acceptance"],
    permissions: { contents: "write", metadata: "read" },
  });
  await expect(acceptanceInstallationToken(config, request)).rejects.toThrow("acceptance scope");
});
