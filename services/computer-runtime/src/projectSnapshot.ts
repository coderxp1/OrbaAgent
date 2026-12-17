import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  projectSnapshotMaxBytes,
  type ProjectSnapshotErrorBody,
} from "@orbaagent/shared/project-worker-protocol";

/**
 * A snapshot refusal with its concrete reason, carried to the web
 * tier as a structured error body (see the protocol module). Before
 * cycle 111 every refusal escaped as the worker's catch-all 503
 * "worker_execution_unavailable" and the web tier collapsed it into
 * "Snapshot unavailable for this dispatch" — a completed website
 * modification (battery build 4, 2026-12-09) was lost behind that
 * string because nobody, including the agent sent back to repair
 * it, was ever told the workspace had outgrown the size budget.
 */
export class ProjectSnapshotError extends Error {
  readonly status: number;
  readonly body: ProjectSnapshotErrorBody;
  constructor(status: number, body: ProjectSnapshotErrorBody) {
    super(body.error);
    this.name = "ProjectSnapshotError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Throwaway file names the agent leaves at the workspace root while
 * checking its own work: single-purpose Python checkers it runs
 * against the site (check.py, chk.py, chk2.py, test.py, t.py, g.py —
 * every one observed shipping inside published website downloads
 * across the 2026-12-10 stability battery, none of them referenced
 * by the sites) and the JSON dump such a script writes (out.json).
 * The match is anchored to the whole stem, so real files that
 * merely contain one of these words (checkout.py, contest.py,
 * data.json) are never caught, and only the top level is in scope:
 * a nested tools/check.py or assets/out.json is the site's own
 * business. Worst case, a site that somehow references an excluded
 * name fails publication closed with a named unresolved-reference
 * refusal — the same property the `qa/` exclusion below has — so
 * the repair loop can rename the file; nothing is silently lost.
 */
const rootScratchFile =
  /^(?:(?:check|chk|test|tmp|scratch)\d*|[a-z])\.py$|^out\d*\.json$/i;

/**
 * Top-level workspace entries that are working material, never part
 * of the deliverable, and therefore neither snapshotted nor priced
 * against the size budget: the agent's `qa/` scratch (test scripts
 * and the screenshots it takes to check its own work — the agents
 * themselves describe it as deletable before publishing) and the
 * `.orba-*` transfer-staging paths (font transfers and friends,
 * already pruned web-side when a snapshot is verified). In the
 * build-4 incident these two classes were 89% of the workspace
 * weight and vetoed delivery of an 8.8 MB site. Root-level scratch
 * files (rootScratchFile above) are the same class in miniature:
 * working material the agent never meant to publish.
 */
function isSnapshotScratch(topLevelName: string, isDirectory: boolean): boolean {
  if (topLevelName.startsWith(".orba-")) return true;
  // Top-level backup trees are the same class as qa/: a pre-edit
  // copy the agent makes before changing the site (observed as
  // backups/site-before-booking-<time>/ in the Munich re-proof
  // on cycle 142, 2026-12-17, where the copy entered the
  // snapshot, won entry-page selection over the edited site and
  // was published in its place). Only the conventional top-level
  // names are excluded; a nested backups/ directory that is part
  // of the site is kept, exactly like nested qa/. Worst case, a
  // site that somehow references its own top-level backups/ tree
  // fails publication closed with a named unresolved-reference
  // refusal, as with qa/ above.
  // Scratch/temporary trees (tmp/, temp/, scratch/) are the same
  // class again (v2 scenario coverage, ChatGPT reply #8,
  // 2026-12-17): a full-site copy parked under one of these names
  // is working material, never the deliverable, and before this
  // exclusion it entered the snapshot and could win entry
  // selection over a smaller working site. Same rule: top-level
  // conventional names only, nested trees kept.
  if (isDirectory)
    return (
      topLevelName === "qa" ||
      topLevelName === "backups" || topLevelName === "backup" ||
      topLevelName === "tmp" || topLevelName === "temp" || topLevelName === "scratch"
    );
  return rootScratchFile.test(topLevelName);
}

interface SnapshotEntry {
  path: string;
  size: number;
  dev: number;
  ino: number;
}

export async function readProjectSnapshot(workspace: string, signal: AbortSignal) {
  if (await realpath(workspace) !== workspace) throw new Error("Invalid workspace");
  // Phase 1: walk and stat the included tree, so a size refusal can
  // report the workspace's true total and its largest files instead
  // of dying partway through the read with nothing to report.
  const included: SnapshotEntry[] = [];
  let entries = 0;
  async function walk(prefix: string, depth: number) {
    if (depth > 24)
      throw new ProjectSnapshotError(422, { error: "snapshot_tree_too_deep" });
    for await (const entry of await opendir(join(workspace, prefix))) {
      signal.throwIfAborted();
      if (!prefix && isSnapshotScratch(entry.name, entry.isDirectory())) continue;
      if (++entries > 1024 || /[\\:\x00-\x1f]/.test(entry.name) || entry.name === "." || entry.name === "..")
        throw new ProjectSnapshotError(422, { error: "snapshot_invalid_tree" });
      const path = prefix ? prefix + "/" + entry.name : entry.name;
      const full = join(workspace, path);
      if (entry.isDirectory()) {
        if (await realpath(full) !== full)
          throw new ProjectSnapshotError(422, { error: "snapshot_invalid_tree" });
        await walk(path, depth + 1);
      } else {
        if (!entry.isFile())
          throw new ProjectSnapshotError(422, { error: "snapshot_invalid_file" });
        if (included.length >= 256)
          throw new ProjectSnapshotError(413, { error: "snapshot_too_many_files" });
        const stat = await lstat(full);
        if (!stat.isFile() || stat.nlink !== 1)
          throw new ProjectSnapshotError(422, { error: "snapshot_invalid_file" });
        included.push({ path, size: stat.size, dev: stat.dev, ino: stat.ino });
      }
    }
  }
  await walk("", 0);
  const total = included.reduce((sum, file) => sum + file.size, 0);
  if (total > projectSnapshotMaxBytes) {
    const largest = [...included]
      .sort((a, b) => b.size - a.size)
      .slice(0, 5)
      .map((file) => ({ path: file.path, bytes: file.size }));
    throw new ProjectSnapshotError(413, {
      error: "snapshot_too_large",
      bytes: total,
      budget: projectSnapshotMaxBytes,
      largest,
    });
  }
  // Phase 2: read each file, verifying it is still the file phase 1
  // statted (same inode, device, link count and size).
  const files: Array<{ path: string; base64: string; sha256: string }> = [];
  for (const entry of included) {
    signal.throwIfAborted();
    const file = await open(
      join(workspace, entry.path),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const verified = await file.stat();
      if (!verified.isFile() || verified.ino !== entry.ino || verified.dev !== entry.dev ||
          verified.nlink !== 1 || verified.size !== entry.size)
        throw new ProjectSnapshotError(422, { error: "snapshot_changed_during_read" });
      const data = Buffer.alloc(entry.size);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead)
          throw new ProjectSnapshotError(422, { error: "snapshot_changed_during_read" });
        offset += bytesRead;
      }
      files.push({ path: entry.path, base64: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex") });
    } finally {
      await file.close();
    }
  }
  return files;
}
