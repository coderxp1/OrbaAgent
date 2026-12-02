import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { uploadBaseDir } from "@/lib/media";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import {
  MoneyPrinterClient,
  type VideoWorkflowEnv,
  VideoWorkflowError,
  parseRightsManifest,
} from "@orbaagent/agent-runtime/durable-video";
import type { PrincipalScope } from "@orbaagent/shared/durable-contracts";

const VIDEO_TOOL = "moneyprinterturbo";
const noStore = { "Cache-Control": "no-store" };

/** Server-side video configuration. The API key is read from a file at request time and lives
 * only inside the client object; it is never placed in env-derived JSON, logs or records. */
export async function videoWorkflowEnv(): Promise<VideoWorkflowEnv | Response> {
  const baseUrl = process.env.ORBA_MPT_BASE_URL;
  const keyFile = process.env.ORBA_MPT_API_KEY_FILE;
  const rightsRoot = process.env.ORBA_MPT_RIGHTS_ROOT;
  if (!baseUrl || !keyFile || !rightsRoot)
    return Response.json(
      { error: "Video generation is not enabled", code: "VIDEO_UNAVAILABLE" },
      { status: 503, headers: noStore },
    );
  try {
    const [apiKey, manifestText] = await Promise.all([
      readFile(keyFile, "utf8"),
      readFile(join(rightsRoot, "RIGHTS.json"), "utf8"),
    ]);
    return {
      client: new MoneyPrinterClient({
        baseUrl,
        apiKey: apiKey.trim(),
        timeoutMs: 10000,
        downloadTimeoutMs: 120000,
      }),
      manifest: parseRightsManifest(manifestText),
      rightsRoot,
      uploadRoot: uploadBaseDir(),
      requestRoot: process.env.ORBA_VIDEO_REQUEST_DIR || join(uploadBaseDir(), ".video-requests"),
      workerId: "web",
    };
  } catch {
    return Response.json(
      { error: "Video generation is misconfigured", code: "VIDEO_MISCONFIGURED" },
      { status: 503, headers: noStore },
    );
  }
}

/** Authenticated, origin-checked, owner-scoped store for state-changing video operations.
 * Policy: only the video provider's bindings may be decided/consumed/dispatched/reconciled. */
export async function withVideoMutate(
  request: Request,
  run: (
    store: SqliteProjectStore,
    scope: PrincipalScope,
    env: VideoWorkflowEnv,
  ) => Promise<Response>,
): Promise<Response> {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (identity.billingAccess === "allowed")
    return Response.json({ code: "MEDIA_ADD_ON_UNAVAILABLE" }, { status: 403 });
  if (!identity.authenticated)
    return Response.json({ error: "Authentication required" }, { status: 401 });
  if (process.env.ORBA_PROJECT_PERSISTENCE_ENABLED !== "true" || !process.env.ORBA_PROJECT_DB_FILE)
    return Response.json(
      { error: "Durable Projects are not enabled", code: "PROJECTS_UNAVAILABLE" },
      { status: 503, headers: noStore },
    );
  const env = await videoWorkflowEnv();
  if (env instanceof Response) return env;
  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  let store: SqliteProjectStore | undefined;
  try {
    store = SqliteProjectStore.openExisting(process.env.ORBA_PROJECT_DB_FILE, {
      scope,
      // Binding-less dispatch/reconcile calls are owner-scoped housekeeping (expired-claim sweep,
      // empty claim). Anything that names a binding must name the video provider.
      authorize: (r) => r.binding === undefined || r.binding.tool === VIDEO_TOOL,
    });
    return await run(store, scope, env);
  } catch (error) {
    if (error instanceof VideoWorkflowError)
      return Response.json(
        { error: error.code, code: error.code },
        { status: error.status, headers: noStore },
      );
    // Contract violations carry stable upper-case codes (no secrets); surface those as 409 so
    // the UI can explain stale versions / illegal transitions. Anything else stays opaque.
    const code =
      error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message) ? error.message : null;
    if (code) return Response.json({ error: code, code }, { status: 409, headers: noStore });
    return Response.json(
      { error: "Video request could not be processed" },
      { status: 503, headers: noStore },
    );
  } finally {
    store?.close();
  }
}

export async function readJsonBody(request: Request, maxBytes = 16384): Promise<unknown> {
  const text = await request.text();
  if (text.length > maxBytes) throw new VideoWorkflowError("BODY_TOO_LARGE");
  try {
    return JSON.parse(text);
  } catch {
    throw new VideoWorkflowError("INVALID_JSON");
  }
}
