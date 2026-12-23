import { defineConfig } from "vitest/config";

/**
 * Self-contained test config for the extension scaffold. The repo-root
 * vitest config includes only packages/*, services/* and apps/web test
 * paths, so extension tests run via this config (`npm test` in this
 * folder). Wiring this folder into the root include set is an
 * integration step for the M3 milestone, deliberately not done in the
 * scaffold slice (no shared-config changes).
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
  },
});
