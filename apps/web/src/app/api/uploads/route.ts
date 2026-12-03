import { randomUUID } from "node:crypto";
import {
  UploadBoundaryError,
  boundedFormData,
  safeSegment,
  writeArtifactExclusive,
} from "@/lib/artifact-write";
import { maxArtifactBytes } from "@/lib/media";

import { join } from "node:path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { resolveWithinBase } from "@orbaagent/shared";

function safeJoin(base: string, rel: string) {
  // Containment via path.relative (see @orbaagent/shared). Rejects `../`
  // traversal, absolute escapes, and sibling directories that share a string
  // prefix with the base.
  return resolveWithinBase(base, [rel]);
}

export async function POST(request: Request) {
  try {
    const { identity, mode } = await resolveRequestIdentity(request);
    const unauthenticated = authorize(identity, mode, request);
    if (unauthenticated) return unauthenticated;
    const limit = Math.min(maxArtifactBytes(), 256 * 1024 * 1024);
    const form = await boundedFormData(request, limit + 65536);
    const files = form.getAll("files");
    const relativePaths = form.getAll("relativePaths");
    if (relativePaths.length && relativePaths.length !== files.length) {
      return Response.json({ error: "Invalid attachment paths" }, { status: 400 });
    }
    const paths = files.map((item, index) => {
      if (!(item instanceof File)) throw new UploadBoundaryError(400, "Invalid attachment");
      const relativePath = relativePaths[index] || item.name;
      if (typeof relativePath !== "string") throw new UploadBoundaryError(400, "Invalid attachment path");
      const segments = relativePath.split("/");
      if (segments.at(-1) !== item.name ||
          segments.some((segment) => !segment || segment === "." || segment === ".." ||
            /[%\\:\0]/.test(segment))) {
        throw new UploadBoundaryError(400, "Invalid attachment path");
      }
      return { item, relativePath };
    });
    const note = form.get("note") as string | null;
    const figmaUrl = form.get("figmaUrl") as string | null;
    const bundle = form.get("bundle") || randomUUID();
    if (!safeSegment(bundle) || !safeSegment(identity.tenantId))
      return Response.json({ error: "Invalid bundle or workspace" }, { status: 400 });
    if (files.length > 32) return Response.json({ error: "Too many files" }, { status: 413 });

    // turbopackIgnore prevents the bundler from tracing the whole project into the
    // server output when it cannot statically scope this filesystem path.
    const baseDir =
      process.env.ORBA_UPLOAD_DIR || join(/* turbopackIgnore: true */ process.cwd(), ".uploads");
    // Tenant comes from the server-resolved caller identity only; it is never
    // taken from client input (see @orbaagent/shared and ADR-004).
    const workspace = identity.tenantId;
    const uploadRoot = join(/* turbopackIgnore: true */ baseDir, workspace, bundle);

    const artifacts: Array<{
      id: string; // artifactId
      name: string;
      size: number;
      type: string;
      relPath: string;
      url: string;
    }> = [];

    for (const { item, relativePath: relPath } of paths) {
      const buf = Buffer.from(await item.arrayBuffer());
      if (buf.length > limit) throw new UploadBoundaryError(413, "Artifact too large");
      await writeArtifactExclusive(baseDir, workspace, bundle, relPath, buf);

      const url = `/api/artifacts/${encodeURIComponent(workspace)}/${encodeURIComponent(
        bundle,
      )}/${relPath.split("/").map(encodeURIComponent).join("/")}`;
      const artifactId = Buffer.from(
        JSON.stringify({ w: workspace, b: bundle, p: relPath }),
      ).toString("base64url");
      artifacts.push({
        id: artifactId,
        name: item.name,
        size: item.size,
        type: item.type || "",
        relPath,
        url,
      });
    }

    // Persist text note as an artifact file if present
    if (note && note.trim().length > 0) {
      const id = randomUUID();
      const relPath = `note-${Date.now()}.txt`;
      safeJoin(uploadRoot, relPath);
      await writeArtifactExclusive(baseDir, workspace, bundle, relPath, Buffer.from(note, "utf8"));
      const url = `/api/artifacts/${encodeURIComponent(workspace)}/${encodeURIComponent(
        bundle,
      )}/${encodeURIComponent(relPath)}`;
      const artifactId = Buffer.from(
        JSON.stringify({ w: workspace, b: bundle, p: relPath }),
      ).toString("base64url");
      artifacts.push({
        id: artifactId,
        name: relPath,
        size: Buffer.byteLength(note),
        type: "text/plain",
        relPath,
        url,
      });
    }

    // Persist figma link as a reference text file for now
    if (figmaUrl && /^https?:\/\/([\w.-]+\.)?figma\.com\//i.test(figmaUrl)) {
      const id = randomUUID();
      const relPath = `figma-link-${Date.now()}.url.txt`;
      safeJoin(uploadRoot, relPath);
      await writeArtifactExclusive(
        baseDir,
        workspace,
        bundle,
        relPath,
        Buffer.from(figmaUrl, "utf8"),
      );
      const url = `/api/artifacts/${encodeURIComponent(workspace)}/${encodeURIComponent(
        bundle,
      )}/${encodeURIComponent(relPath)}`;
      const artifactId = Buffer.from(
        JSON.stringify({ w: workspace, b: bundle, p: relPath }),
      ).toString("base64url");
      artifacts.push({
        id: artifactId,
        name: relPath,
        size: Buffer.byteLength(figmaUrl),
        type: "text/uri-list",
        relPath,
        url,
      });
    }

    return Response.json(
      {
        bundle,
        workspace,
        artifacts,
      },
      { status: 200 },
    );
  } catch (err: unknown) {
    if (err instanceof UploadBoundaryError)
      return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Upload rejected" }, { status: 400 });
  }
}
