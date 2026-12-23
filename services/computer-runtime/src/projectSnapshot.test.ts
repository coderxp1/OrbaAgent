import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectSnapshotMaxBytes } from "@orbaagent/shared/project-worker-protocol";
import { describe, expect, it } from "vitest";
import { ProjectSnapshotError, readProjectSnapshot } from "./projectSnapshot.js";

const MiB = 1024 * 1024;

async function workspaceWith(run: (workspace: string) => Promise<void>) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "orba-snapshot-")));
  try {
    await run(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

describe("readProjectSnapshot scratch exclusion (cycle 111)", () => {
  it(
    "excludes the top-level qa/ scratch tree and does not price it against the budget",
    { timeout: 60_000 },
    async () => {
      await workspaceWith(async (workspace) => {
        await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
        await mkdir(join(workspace, "qa"));
        // 140 MiB of QA screenshots/scripts: over the whole budget
        // on its own. Counted, this workspace could never snapshot
        // (the build-4 failure); excluded, it snapshots trivially.
        await writeFile(join(workspace, "qa", "desktop-full.png"), Buffer.alloc(140 * MiB));
        await writeFile(join(workspace, "qa", "test.py"), "print('qa')\n");
        const files = await readProjectSnapshot(workspace, new AbortController().signal);
        expect(files.map((file) => file.path)).toEqual(["index.html"]);
      });
    },
  );

  it(
    "excludes the top-level backups/ pre-edit copy tree (Munich re-proof, cycle 142)",
    { timeout: 60_000 },
    async () => {
      await workspaceWith(async (workspace) => {
        // The incident shape: the site lives under site/, and the
        // run copied it whole into backups/site-before-booking-*/
        // before editing. Counted, the copy entered the snapshot,
        // won entry-page selection over the edited site and was
        // published in its place; excluded, only the working
        // site snapshots.
        await mkdir(join(workspace, "site"), { recursive: true });
        await writeFile(join(workspace, "site", "index.html"), "<h1>Edited site</h1>");
        const backup = join(workspace, "backups", "site-before-booking-091856");
        await mkdir(backup, { recursive: true });
        await writeFile(join(backup, "index.html"), "<h1>Pre-edit copy</h1>");
        const files = await readProjectSnapshot(workspace, new AbortController().signal);
        expect(files.map((file) => file.path)).toEqual(["site/index.html"]);
      });
    },
  );

  it("keeps a nested backups/ directory that is part of the site", { timeout: 60_000 }, async () => {
    await workspaceWith(async (workspace) => {
      await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
      await mkdir(join(workspace, "docs", "backups"), { recursive: true });
      await writeFile(join(workspace, "docs", "backups", "notes.txt"), "real content");
      const files = await readProjectSnapshot(workspace, new AbortController().signal);
      expect(files.map((file) => file.path).sort()).toEqual(["docs/backups/notes.txt", "index.html"]);
    });
  });

  it(
    "excludes top-level tmp/ and scratch/ full-site copies (v2 scenario 5, ChatGPT reply #8)",
    { timeout: 60_000 },
    async () => {
      await workspaceWith(async (workspace) => {
        // A full-site copy parked in a scratch tree is working
        // material, never the deliverable; before this exclusion
        // it entered the snapshot and could win entry selection
        // over a smaller working site.
        await mkdir(join(workspace, "site"), { recursive: true });
        await writeFile(join(workspace, "site", "index.html"), "<h1>Edited site</h1>");
        await mkdir(join(workspace, "tmp"), { recursive: true });
        await writeFile(join(workspace, "tmp", "index.html"), "<h1>Tmp copy</h1>");
        await mkdir(join(workspace, "scratch"), { recursive: true });
        await writeFile(join(workspace, "scratch", "index.html"), "<h1>Scratch copy</h1>");
        const files = await readProjectSnapshot(workspace, new AbortController().signal);
        expect(files.map((file) => file.path)).toEqual(["site/index.html"]);
      });
    },
  );

  it("keeps a nested scratch/ directory that is part of the site", { timeout: 60_000 }, async () => {
    await workspaceWith(async (workspace) => {
      await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
      await mkdir(join(workspace, "docs", "scratch"), { recursive: true });
      await writeFile(join(workspace, "docs", "scratch", "notes.txt"), "real content");
      const files = await readProjectSnapshot(workspace, new AbortController().signal);
      expect(files.map((file) => file.path).sort()).toEqual(["docs/scratch/notes.txt", "index.html"]);
    });
  });

  it(
    "refuses a symlink file that escapes the workspace (v2 scenario 10, ChatGPT reply #8)",
    { timeout: 60_000 },
    async () => {
      await workspaceWith(async (workspace) => {
        await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
        await symlink("/etc/hostname", join(workspace, "leak.txt"));
        await expect(
          readProjectSnapshot(workspace, new AbortController().signal),
        ).rejects.toThrowError(/snapshot_invalid_file/);
      });
    },
  );

  it(
    "refuses a symlink directory that escapes the workspace (v2 scenario 10, ChatGPT reply #8)",
    { timeout: 60_000 },
    async () => {
      await workspaceWith(async (workspace) => {
        await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
        await symlink("/etc", join(workspace, "linked"));
        await expect(
          readProjectSnapshot(workspace, new AbortController().signal),
        ).rejects.toThrowError(/snapshot_invalid_file/);
      });
    },
  );

  it("excludes .orba-* transfer-staging paths", { timeout: 60_000 }, async () => {
    await workspaceWith(async (workspace) => {
      await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
      const staging = join(workspace, ".orba-font-transfer-123e4567-e89b-12d3-a456-426614174000");
      await mkdir(staging);
      await writeFile(join(staging, "latin.woff2"), Buffer.alloc(1024));
      const files = await readProjectSnapshot(workspace, new AbortController().signal);
      expect(files.map((file) => file.path)).toEqual(["index.html"]);
    });
  });

  it("keeps a nested qa/ directory that is part of the site", { timeout: 60_000 }, async () => {
    await workspaceWith(async (workspace) => {
      await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
      await mkdir(join(workspace, "docs", "qa"), { recursive: true });
      await writeFile(join(workspace, "docs", "qa", "notes.txt"), "real content");
      const files = await readProjectSnapshot(workspace, new AbortController().signal);
      expect(files.map((file) => file.path).sort()).toEqual(["docs/qa/notes.txt", "index.html"]);
    });
  });

  it("excludes the agent's root-level scratch scripts and dumps", { timeout: 60_000 }, async () => {
    await workspaceWith(async (workspace) => {
      await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
      // Every name observed shipping inside published website
      // downloads during the 2026-12-10 stability battery.
      for (const name of ["check.py", "chk.py", "chk2.py", "test.py", "t.py", "g.py", "out.json"])
        await writeFile(join(workspace, name), "scratch\n");
      const files = await readProjectSnapshot(workspace, new AbortController().signal);
      expect(files.map((file) => file.path)).toEqual(["index.html"]);
    });
  });

  it(
    "does not price excluded root scratch against the budget",
    { timeout: 60_000 },
    async () => {
      await workspaceWith(async (workspace) => {
        await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
        await writeFile(join(workspace, "check.py"), Buffer.alloc(140 * MiB));
        const files = await readProjectSnapshot(workspace, new AbortController().signal);
        expect(files.map((file) => file.path)).toEqual(["index.html"]);
      });
    },
  );

  it("keeps root files whose names merely resemble scratch names", { timeout: 60_000 }, async () => {
    await workspaceWith(async (workspace) => {
      await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
      // Anchored-stem matching: a real script or data file whose
      // name contains a scratch word is a deliverable, not scratch.
      for (const name of ["main.py", "server.py", "checkout.py", "contest.py", "checklist.py", "data.json"])
        await writeFile(join(workspace, name), "real content\n");
      const files = await readProjectSnapshot(workspace, new AbortController().signal);
      expect(files.map((file) => file.path).sort()).toEqual(
        ["checklist.py", "checkout.py", "contest.py", "data.json", "index.html", "main.py", "server.py"],
      );
    });
  });

  it("keeps scratch-named files below the top level", { timeout: 60_000 }, async () => {
    await workspaceWith(async (workspace) => {
      await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
      await mkdir(join(workspace, "tools"));
      await writeFile(join(workspace, "tools", "check.py"), "the site's own checker\n");
      await mkdir(join(workspace, "assets"));
      await writeFile(join(workspace, "assets", "out.json"), "{\"real\": \"data\"}\n");
      const files = await readProjectSnapshot(workspace, new AbortController().signal);
      expect(files.map((file) => file.path).sort()).toEqual(
        ["assets/out.json", "index.html", "tools/check.py"],
      );
    });
  });
});

describe("readProjectSnapshot structured size refusal (cycle 111)", () => {
  it(
    "throws a snapshot_too_large error carrying the total, the budget and the largest files",
    { timeout: 60_000 },
    async () => {
      await workspaceWith(async (workspace) => {
        await writeFile(join(workspace, "index.html"), "<h1>Site</h1>");
        await writeFile(join(workspace, "hero.png"), Buffer.alloc(80 * MiB));
        await writeFile(join(workspace, "gallery.png"), Buffer.alloc(70 * MiB));
        const failure = await readProjectSnapshot(workspace, new AbortController().signal).catch(
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ProjectSnapshotError);
        const snapshotError = failure as ProjectSnapshotError;
        expect(snapshotError.status).toBe(413);
        expect(snapshotError.body.error).toBe("snapshot_too_large");
        expect(snapshotError.body.budget).toBe(projectSnapshotMaxBytes);
        expect(snapshotError.body.bytes).toBe(150 * MiB + "<h1>Site</h1>".length);
        expect(snapshotError.body.largest?.[0]).toEqual({ path: "hero.png", bytes: 80 * MiB });
        expect(snapshotError.body.largest?.[1]).toEqual({ path: "gallery.png", bytes: 70 * MiB });
      });
    },
  );
});
