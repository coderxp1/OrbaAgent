import { createHash, randomUUID } from "node:crypto";
import {
  UploadBoundaryError,
  boundedFormData,
  safeSegment,
  writeArtifactExclusive,
} from "@/lib/artifact-write";
import { isAccountWorkspace } from "@/lib/auth/account-workspaces";
import { servedWorkspaces } from "@/lib/auth/workspaces";
import {
  currentWorkspace,
  encodeArtifactId,
  isSafeFilename,
  maxArtifactBytes,
  sniffMediaType,
  uploadBaseDir,
} from "@/lib/media";
import { getMediaJobStore } from "@/lib/media-jobs/store";
import { resolveWithinBase } from "@orbaagent/shared";
import { isValidAdminToken, verifyAdminAuthorization } from "@orbaagent/shared/admin-auth";

/**
 * Internal artifact ingest.
 *
 * The GPU worker runs on a different host with no shared filesystem, so it pushes
 * generated artifacts here. This endpoint is deliberately NOT part of the public
 * upload authorization model:
 *
 *  - a dedicated ingest secret is required (ORBA_INTERNAL_INGEST_TOKEN)
 *  - the endpoint is inert (503) when that secret is not configured
 *  - the client-declared MIME type is never trusted; content is sniffed
 *  - size is capped before anything is written
 *  - the stored filename is generated server-side, so no caller path is used
 *
 * It returns only ids and metadata, never a filesystem path.
 */

const INGEST_TOKEN_ENV = "ORBA_INTERNAL_INGEST_TOKEN";

export async function POST(request: Request) {
  const configured = process.env[INGEST_TOKEN_ENV];

  // Inert until explicitly configured. Never falls back to the public model.
  if (!isValidAdminToken(configured)) {
    return Response.json(
      { error: "Internal artifact ingest is not configured on this deployment" },
      { status: 503 },
    );
  }

  const presented = request.headers.get("authorization");
  if (!presented) {
    return Response.json({ error: "Missing bearer token" }, { status: 401 });
  }
  if (!verifyAdminAuthorization(presented, { ORBA_ADMIN_TOKEN: configured })) {
    return Response.json({ error: "Invalid ingest token" }, { status: 403 });
  }

  let form: FormData;
  try {
    form = await boundedFormData(request, Math.min(maxArtifactBytes(), 256 * 1024 * 1024) + 65536);
  } catch (error) {
    return Response.json(
      { error: "Rejected multipart body" },
      { status: error instanceof UploadBoundaryError ? error.status : 400 },
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json({ error: "Missing 'file' part" }, { status: 400 });
  }

  // Size gate before buffering the whole body.
  const limit = maxArtifactBytes();
  if (file.size <= 0) {
    return Response.json({ error: "Empty artifact rejected" }, { status: 400 });
  }
  if (file.size > limit) {
    return Response.json(
      { error: `Artifact exceeds maximum size of ${limit} bytes` },
      { status: 413 },
    );
  }

  // Workspaces this deployment serves. The deployment's own workspace is
  // always served; additional tenants are declared with ORBA_TENANTS. With no
  // ORBA_TENANTS the served set is exactly {currentWorkspace()}, so the
  // behaviour is unchanged from before.
  const allowedWorkspaces = servedWorkspaces(process.env);

  // The worker must target a workspace this deployment serves.
  const requestedWorkspace = String(form.get("workspace") || "").trim();
  const workspace = requestedWorkspace || currentWorkspace();
  // Account-backed tenants (Supabase user ids) are accepted when the id resolves
  // to an existing auth user; see lib/auth/account-workspaces.ts.
  if (
    !safeSegment(workspace) ||
    (!allowedWorkspaces.has(workspace) && !(await isAccountWorkspace(workspace)))
  ) {
    return Response.json({ error: "Workspace mismatch" }, { status: 403 });
  }

  const rawBundle = String(form.get("bundle") || "").trim();
  const bundle =
    isSafeFilename(rawBundle) && safeSegment(rawBundle) ? rawBundle : `bundle-${randomUUID()}`;

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > limit) {
    return Response.json({ error: "Artifact exceeds maximum size" }, { status: 413 });
  }

  // Content sniffing is authoritative; the declared type is ignored.
  const sniffed = sniffMediaType(bytes.subarray(0, 64));
  if (!sniffed) {
    return Response.json(
      {
        error: "Unsupported artifact content: not a recognized image, video, or binary payload",
      },
      { status: 415 },
    );
  }

  const filename = `${randomUUID()}.${sniffed.extension}`;

  let baseDir: string;
  try {
    baseDir = uploadBaseDir();
    resolveWithinBase(baseDir, [workspace, bundle, filename]);
  } catch {
    return Response.json({ error: "Invalid storage path" }, { status: 400 });
  }

  try {
    await writeArtifactExclusive(baseDir, workspace, bundle, filename, bytes);
  } catch (error) {
    return Response.json(
      { error: "Failed to store artifact" },
      { status: error instanceof UploadBoundaryError ? error.status : 500 },
    );
  }

  const artifactId = encodeArtifactId(workspace, bundle, filename);
  const url = `/api/artifacts/${encodeURIComponent(workspace)}/${encodeURIComponent(
    bundle,
  )}/${encodeURIComponent(filename)}`;

  let metadata: unknown = undefined;
  const rawMetadata = form.get("metadata");
  if (typeof rawMetadata === "string" && rawMetadata.length > 0 && rawMetadata.length < 8192) {
    try {
      metadata = JSON.parse(rawMetadata);
    } catch {
      metadata = undefined;
    }
  }

  // Durable media job linkage. The worker names its ingest bundle after its own
  // job id and executes one job at a time, so this delivery belongs to the
  // oldest open job of the same tenant and media kind. Recording it here (with
  // our own digest of the stored bytes) is what makes a result recoverable
  // after the chat connection, or the web process that owned it, is gone.
  let mediaJobId: string | undefined;
  try {
    const store = getMediaJobStore();
    const kind = sniffed.contentType.startsWith("video/")
      ? "video"
      : sniffed.contentType.startsWith("image/")
        ? "image"
        : undefined;
    if (store && kind) {
      const linked = store.linkDelivered({
        tenantId: workspace,
        kind,
        workerJobId: bundle,
        artifact: {
          url,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.byteLength,
          mediaType: sniffed.contentType,
        },
        model:
          metadata &&
          typeof metadata === "object" &&
          typeof (metadata as { model?: unknown }).model === "string"
            ? String((metadata as { model: string }).model).slice(0, 120)
            : null,
        promptHint:
          metadata && typeof metadata === "object"
            ? String(
                (metadata as { parameters?: { prompt?: unknown } }).parameters?.prompt ?? "",
              ).slice(0, 4000) || null
            : null,
      });
      mediaJobId = linked?.jobId;
    }
  } catch (error) {
    console.warn(
      `[MEDIA INGEST] media job linkage skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return Response.json(
    {
      artifactId,
      url,
      workspace,
      bundle,
      name: filename,
      type: sniffed.contentType,
      size: bytes.byteLength,
      metadata,
      ...(mediaJobId ? { mediaJobId } : {}),
    },
    { status: 201 },
  );
}
