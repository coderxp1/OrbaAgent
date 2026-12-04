import { createHmac } from "node:crypto";

export interface ProjectCommandRequest {
  tenantId: string;
  taskId: string;
  requestId: string;
  expiresAt: number;
  argv: string[];
}

export const projectCommandEndpoint = "/v1/project-command";

export function projectCommandSignature(key: Buffer, body: Buffer | string) {
  return createHmac("sha256", key)
    .update("POST " + projectCommandEndpoint + "\n")
    .update(body)
    .digest();
}

export function projectCommandRequest(key: Buffer, request: ProjectCommandRequest) {
  if (key.length < 32) throw new Error("Worker signing key requires at least 32 bytes");
  const body = JSON.stringify(request);
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "OrbaWorker " + projectCommandSignature(key, body).toString("hex"),
    },
    body,
  };
}
