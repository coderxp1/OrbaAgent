import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  projectDelivery,
  publishProjectSnapshot,
} from "./project-worker-artifacts";
import { startProjectDispatch } from "./project-worker-state";
import { bridgeProjectState, reviewBridgeArtifact } from "./bridge-project-review";

const owner = {
  tenant: "tenant-a",
  owner: "owner-a",
  conversation: "session_1796700000000",
  run: "run-1",
};

/** Publish an artifact the way the delivery route does for
 * agent-built projects: no visual manifest, hence no review row. */
function publishSite(file: string, files: Map<string, Uint8Array>) {
  const dispatch = startProjectDispatch(file, { ...owner, request: "dispatch-1" });
  const scope = { tenant: owner.tenant, owner: owner.owner, project: dispatch.project };
  dispatch.running();
  dispatch.finish("completed", 0);
  const artifact = publishProjectSnapshot(file, scope, "dispatch-1", files);
  return { scope, artifact };
}

function withDb(run: (file: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "orba-bridge-review-"));
  try {
    run(join(root, "state.sqlite"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const page = (body: string) =>
  Buffer.from(
    `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body>${body}</body></html>`,
  );

describe("reviewBridgeArtifact", () => {
  it("reviews and promotes a complete agent-built website version", () => {
    withDb((file) => {
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", page("<h1>Hello</h1>")],
          ["styles.css", Buffer.from("body { margin: 0; }")],
        ]),
      );
      const before = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(before?.versions[0]?.reviewStatus).toBeNull();
      expect(before?.currentPreview).toBeNull();
      expect(
        bridgeProjectState(file, owner.tenant, owner.owner, owner.conversation),
      ).toEqual({ newestVersionId: artifact.id, publishable: null });

      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("reviewed");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBe("reviewed");
      expect(after?.currentPreview).toBe(artifact.id);
    });
  });

  it("records an incomplete verdict when a referenced script does not parse", () => {
    withDb((file) => {
      const html = Buffer.from(
        `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><h1>Hello</h1><script src="main.js"></script></body></html>`,
      );
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", html],
          ["styles.css", Buffer.from("body { margin: 0; }")],
          // Truncated mid-function, the benchmark run 5 failure:
          // the file exists, so the reference gate alone passes it.
          ["main.js", Buffer.from("function start() {\n  window.addEventListener('scroll', () => {\n")],
        ]),
      );
      const problems: string[] = [];
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
        problems,
      );
      expect(outcome).toBe("incomplete");
      expect(problems.some((problem) => problem.startsWith("main.js:"))).toBe(true);
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBe("incomplete");
      expect(after?.currentPreview).toBeNull();
    });
  });

  it("records an incomplete verdict when a referenced script is only a stub", () => {
    withDb((file) => {
      const html = Buffer.from(
        `<!doctype html>\n<html><head><title>t</title><link rel="stylesheet" href="styles.css"></head><body><h1>Hello</h1><script src="main.js"></script></body></html>`,
      );
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", html],
          ["styles.css", Buffer.from("body { margin: 0; }")],
          // The benchmark run 7 failure: parses cleanly, does nothing.
          ["main.js", Buffer.from("/*END*/\n")],
        ]),
      );
      const problems: string[] = [];
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
        problems,
      );
      expect(outcome).toBe("incomplete");
      expect(problems).toContain("main.js: contains no executable code");
    });
  });

  it("records an incomplete verdict for a page that is not a complete document", () => {
    withDb((file) => {
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["index.html", Buffer.from("<html><body>no doctype</body></html>")],
          ["styles.css", Buffer.from("body { margin: 0; }")],
        ]),
      );
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("incomplete");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBe("incomplete");
      expect(after?.currentPreview).toBeNull();
    });
  });

  it("gates only the deliverable site's folder, not research downloads beside it", () => {
    withDb((file) => {
      const sitePage = Buffer.from(
        `<!doctype html>\n<html><head><title>s</title><link rel="stylesheet" href="style.css"></head><body><h1>Site</h1></body></html>`,
      );
      const refPage = Buffer.from(
        `<!doctype html>\n<html><head><title>r</title><link rel="icon" href="assets/favicon.svg"></head><body>reference copy</body></html>`,
      );
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["portfolio/index.html", sitePage],
          ["portfolio/style.css", Buffer.from("body { margin: 0; }")],
          ["portfolio/shot.png", Buffer.from("png")],
          ["ref/index.html", refPage],
          ["ref/style.css", Buffer.from("body { color: #000; }")],
        ]),
      );
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("reviewed");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.currentPreview).toBe(artifact.id);
    });
  });

  it("publication still refuses a deliverable site whose own references break", () => {
    withDb((file) => {
      const brokenPage = Buffer.from(
        `<!doctype html>\n<html><head><title>s</title><link rel="stylesheet" href="missing.css"></head><body><h1>Site</h1></body></html>`,
      );
      expect(() =>
        publishSite(
          file,
          new Map<string, Uint8Array>([
            ["portfolio/index.html", brokenPage],
            ["portfolio/style.css", Buffer.from("body { margin: 0; }")],
            ["portfolio/app.js", Buffer.from("console.log('ok');")],
            ["ref/index.html", page("<p>clean reference</p>")],
            ["ref/styles.css", Buffer.from("body { margin: 0; }")],
          ]),
        ),
      ).toThrow(/missing\.css/);
    });
  });

  it("leaves non-website workspaces unreviewed and unpromoted", () => {
    withDb((file) => {
      const { scope, artifact } = publishSite(
        file,
        new Map<string, Uint8Array>([
          ["main.py", Buffer.from("print('hello')\n")],
        ]),
      );
      const outcome = reviewBridgeArtifact(
        file,
        scope,
        { id: artifact.id, dispatch: "dispatch-1" },
        "bridge-run-1",
      );
      expect(outcome).toBe("not-a-website");
      const after = projectDelivery(file, owner.tenant, owner.owner, owner.conversation);
      expect(after?.versions[0]?.reviewStatus).toBeNull();
      expect(after?.currentPreview).toBeNull();
    });
  });
});
