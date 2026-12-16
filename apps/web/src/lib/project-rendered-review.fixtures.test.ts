import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { createPlaywrightDriver, runRenderedReview } from "./project-rendered-review";

/**
 * WS13 regression fixtures against the real battery artifacts.
 * These are the two rendered verdicts the static gates could not
 * reach on their own:
 *
 * - The Munich dental build (attempt 15 build 2, Part A) MUST
 *   fail the rendered review on its mobile navigation: its fixed
 *   nav collapses inside the backdrop-filtered header, so the
 *   menu's items are clipped and untappable at phone width. Every
 *   static gate either passed it or refused it for other reasons;
 *   only the rendered behavior is the defect.
 * - The Costa Azul build (attempt 15 build 1, Part A) MUST pass:
 *   the same coordinator-verified artifact whose menu opens
 *   full-screen with working items and whose images all render.
 *
 * The tests skip when the artifacts or a launchable Chromium are
 * absent from the environment (the artifacts live in the
 * coordinator's download store, not in the repository).
 */

const MUNICH_DIR = "/tmp/a15b2a";
const MUNICH_ZIP = join(
  homedir(),
  "workspace/browser_downloads/node-session-ffdb8b92-627e-47f3-ba10-e8e9b5f9c3d0/browser-download-20261215T221019.664519006Z-0-orba-project.zip",
);
const COSTA_ZIP = join(
  homedir(),
  "workspace/browser_downloads/node-session-12728408-6f80-42e5-81eb-51a03c96fa38/browser-download-20261215T204223.749387865Z-1-orba-project.zip",
);

function discoverChromium(): string | undefined {
  const fromEnv = process.env.ORBA_RENDERED_REVIEW_CHROMIUM_PATH;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const cache = join(homedir(), ".cache", "puppeteer", "chrome");
  if (existsSync(cache)) {
    for (const build of readdirSync(cache).sort().reverse()) {
      const candidate = join(cache, build, "chrome-linux64", "chrome");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function readDirectoryFiles(root: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      if (statSync(path).isDirectory()) walk(path, relative);
      else files.set(relative, readFileSync(path));
    }
  };
  walk(root, "");
  return files;
}

function readZipFiles(path: string): Map<string, Uint8Array> {
  const unzipped = unzipSync(readFileSync(path));
  return new Map(Object.entries(unzipped).map(([name, data]) => [name, data as Uint8Array]));
}

function munichFiles(): Map<string, Uint8Array> | undefined {
  if (existsSync(join(MUNICH_DIR, "index.html"))) return readDirectoryFiles(MUNICH_DIR);
  if (existsSync(MUNICH_ZIP)) return readZipFiles(MUNICH_ZIP);
  return undefined;
}

function costaFiles(): Map<string, Uint8Array> | undefined {
  if (existsSync(COSTA_ZIP)) return readZipFiles(COSTA_ZIP);
  return undefined;
}

describe("rendered review regression fixtures (real battery artifacts)", () => {
  const executablePath = discoverChromium();
  let browserAvailable = false;

  beforeAll(async () => {
    if (!executablePath) return;
    try {
      const driver = createPlaywrightDriver({ executablePath });
      const session = await driver.launch();
      await session.close();
      browserAvailable = true;
    } catch {
      browserAvailable = false;
    }
  }, 120_000);

  it(
    "the Munich dental artifact fails on its mobile navigation",
    { timeout: 300_000 },
    async (ctx) => {
      const files = munichFiles();
      if (!files || !browserAvailable) return ctx.skip();
      const result = await runRenderedReview(files, {
        driver: createPlaywrightDriver({ executablePath: executablePath! }),
        budgetMs: 180_000,
      });
      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        const details = result.problems.map((problem) => problem.detail).join("\n");
        expect(details).toMatch(/mobile menu|navigation/);
      }
      const phone = result.evidence.find((item) => item.viewport === "phone");
      expect(phone?.nav.menuButtonFound).toBe(true);
      // The rendered shape the coordinator found by hand: the menu
      // opens and its first item even works, but most items are
      // clipped inside the header and cannot be tapped.
      const unusable = phone?.nav.items.filter((item) => !(item.visible && item.clickable)) ?? [];
      expect(unusable.length).toBeGreaterThan(0);
    },
  );

  it("the Costa Azul build-1 artifact passes", { timeout: 300_000 }, async (ctx) => {
    const files = costaFiles();
    if (!files || !browserAvailable) return ctx.skip();
    const result = await runRenderedReview(files, {
      driver: createPlaywrightDriver({ executablePath: executablePath! }),
      budgetMs: 180_000,
    });
    if (result.status !== "passed") {
      const summary =
        result.status === "failed"
          ? result.problems.map((problem) => problem.detail).join("\n")
          : result.reason;
      throw new Error(
        `Costa Azul artifact must pass the rendered review; got ${result.status}:\n${summary}`,
      );
    }
    expect(result.evidence).toHaveLength(2);
    for (const viewport of result.evidence) {
      expect(viewport.images.every((image) => image.loaded)).toBe(true);
      expect(viewport.pageErrors).toEqual([]);
      expect(viewport.failedLocalRequests).toEqual([]);
    }
  });
});
