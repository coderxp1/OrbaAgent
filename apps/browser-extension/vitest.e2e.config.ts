import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * End-to-end harness config (workstream 05 local proof).
 *
 * Separate from vitest.config.ts on purpose: the default suite stays
 * exactly as it was (85 tests, no web-app imports), while this config
 * adds the module resolution the cross-package harness needs — the
 * web app's `@/` alias and the workspace aliases, mirroring the
 * repo-root vitest config — and includes only e2e/**.
 *
 * Run with: npm run test:e2e
 */
const repoRoot = path.resolve(__dirname, "../..");

export default defineConfig({
  resolve: {
    alias: [
      // The web app's own alias (apps/web/src), regex-scoped so it
      // cannot swallow @orbaagent/* or other scoped packages.
      { find: /^@\/(.*)$/, replacement: path.join(repoRoot, "apps/web/src/$1") },
      {
        find: "@orbaagent/shared/project-worker-protocol",
        replacement: path.join(repoRoot, "packages/shared/src/lib/project-worker-protocol.ts"),
      },
      {
        find: "@orbaagent/shared/durable-transactions",
        replacement: path.join(repoRoot, "packages/shared/src/lib/durable-transactions.ts"),
      },
      {
        find: "@orbaagent/shared/durable-contracts",
        replacement: path.join(repoRoot, "packages/shared/src/lib/durable-contracts.ts"),
      },
      {
        find: "@orbaagent/shared/admin-auth",
        replacement: path.join(repoRoot, "packages/shared/src/lib/admin-auth.ts"),
      },
      {
        find: "@orbaagent/shared",
        replacement: path.join(repoRoot, "packages/shared/src/index.ts"),
      },
      {
        find: "@orbaagent/model-gateway",
        replacement: path.join(repoRoot, "services/model-gateway/src/index.ts"),
      },
      {
        find: "@orbaagent/orchestrator",
        replacement: path.join(repoRoot, "services/orchestrator/src/index.ts"),
      },
      {
        find: "@orbaagent/agent-runtime",
        replacement: path.join(repoRoot, "services/agent-runtime/src/index.ts"),
      },
    ],
  },
  test: {
    include: ["e2e/**/*.test.ts"],
    environment: "node",
    // The harness drives real HTTP long-polls and real crypto on a
    // shared VM; per-test budgets are generous for that reason.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
