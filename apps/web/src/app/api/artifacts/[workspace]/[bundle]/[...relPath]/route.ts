import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { UnsafeArtifactPath, containedArtifactPath } from "@/lib/artifact-path";
import { authorize, authorizeTenant, resolveRequestIdentity } from "@/lib/auth/guard";
import { inferContentType, resolveByteRange, uploadBaseDir } from "@/lib/media";
import { artifactStorageKey, openImageJournal } from "@/lib/projects/image-journal";
import { PathContainmentError } from "@orbaagent/shared";

/**
 * Workspace identity used by the existing upload/artifact model.
 *
 * `POST /api/uploads` writes artifacts under `<ORBA_UPLOAD_DIR>/<workspace>/<bundle>/...`
 * where `workspace` is the tenant the caller's identity resolved to. This route
 * resolves the SAME identity for the request and refuses any workspace that is
 * not the caller's tenant, before touching the filesystem.
 */

export async function GET(
  req: Request,
  ctx: { params: Promise<{ workspace: string; bundle: string; relPath: string[] }> },
) {
  // Next.js 16 passes route params as a Promise.
  const { workspace, bundle, relPath } = await ctx.params;

  // Authentication: the deployment policy decides whether an anonymous caller
  // is acceptable at all.
  const { identity, mode } = await resolveRequestIdentity(req);
  const unauthenticated = authorize(identity, mode, req);
  if (unauthenticated) return unauthenticated;

  // Authorization: an artifact may only be read from the tenant this request
  // resolved to. Attempts to read another tenant's artifacts are rejected
  // before any filesystem access, which prevents cross-tenant disclosure.
  const crossTenant = authorizeTenant(identity, workspace);
  if (crossTenant) return crossTenant;

  let expectedDigest: string | undefined;
  if (process.env.ORBA_PROJECT_PERSISTENCE_ENABLED === "true") {
    if (!identity.authenticated) return new Response("Unauthorized", { status: 401 });
    let journal: ReturnType<typeof openImageJournal>;
    try {
      journal = openImageJournal({ tenantId: identity.tenantId, userId: identity.userId });
      const artifact = await journal?.findVerifiedArtifact(
        { tenantId: identity.tenantId, userId: identity.userId },
        artifactStorageKey(workspace, bundle, relPath),
      );
      if (!artifact || artifact.kind !== "artifact")
        return new Response("Not Found", { status: 404 });
      expectedDigest = artifact.sha256;
    } catch {
      return new Response("Artifact persistence unavailable", { status: 503 });
    } finally {
      journal?.close();
    }
  }
  const baseDir = uploadBaseDir();
  // Containment is checked against the TENANT directory, not merely against
  // the upload root. Resolving against the upload root alone would let
  // `../../other-tenant/...` escape into another tenant's artifacts even
  // though the URL segment named this caller's own tenant.
  const segments = [bundle, ...(Array.isArray(relPath) ? relPath : [])];

  let filePath: string;
  try {
    filePath = await containedArtifactPath(baseDir, workspace, segments);
  } catch (err: unknown) {
    if (err instanceof PathContainmentError || err instanceof UnsafeArtifactPath) {
      // Traversal, absolute escape, or sibling-prefix escape.
      return new Response("Forbidden", { status: 403 });
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return new Response("Not Found", { status: 404 });
    return new Response("Bad Request", { status: 400 });
  }

  try {
    const file = await open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let data: Buffer;
    try {
      const st = await file.stat();
      if (!st.isFile()) return new Response("Not Found", { status: 404 });
      data = await file.readFile();
    } finally {
      await file.close();
    }
    if (expectedDigest && createHash("sha256").update(data).digest("hex") !== expectedDigest)
      return new Response("Artifact integrity mismatch", { status: 409 });
    const filename = segments[segments.length - 1] || "file";

    // Range support (desktop video seeking): authentication, tenant
    // authorization, containment and the integrity check have all passed
    // above; a Range header only ever slices bytes the caller may read.
    const range = resolveByteRange(req.headers.get("range"), data.length);
    if (range.kind === "unsatisfiable") {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          "Content-Range": `bytes */${data.length}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, no-store",
        },
      });
    }
    const body = range.kind === "range" ? data.subarray(range.start, range.end + 1) : data;

    return new Response(new Uint8Array(body), {
      status: range.kind === "range" ? 206 : 200,
      headers: {
        "Content-Type": inferContentType(filename),
        "Content-Length": String(body.length),
        "Accept-Ranges": "bytes",
        ...(range.kind === "range"
          ? { "Content-Range": `bytes ${range.start}-${range.end}/${data.length}` }
          : {}),
        "Cache-Control": "private, no-store",
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
      },
    });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") return new Response("Forbidden", { status: 403 });
    if (code === "ENOENT" || code === "ENOTDIR") {
      return new Response("Not Found", { status: 404 });
    }
    return new Response("Internal Server Error", { status: 500 });
  }
}
