import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "services/*/src/**/*.test.ts",
      // Route-handler tests for the web app. These exercise the real handler
      // functions via the standard Request/Response API rather than a running
      // Next.js server.
      "apps/web/src/**/*.test.ts",
    ],
    exclude: ["node_modules/**", "dist/**", ".kilo/**"],
    testTimeout: 30000,
  },
  resolve: {
    alias: {
      "@orbaagent/shared/project-worker-protocol": path.resolve(
        __dirname,
        "packages/shared/src/lib/project-worker-protocol.ts",
      ),
      "@orbaagent/shared/durable-transactions": path.resolve(
        __dirname,
        "packages/shared/src/lib/durable-transactions.ts",
      ),
      "@orbaagent/shared/durable-contracts": path.resolve(
        __dirname,
        "packages/shared/src/lib/durable-contracts.ts",
      ),
      "@orbaagent/shared/admin-auth": path.resolve(
        __dirname,
        "packages/shared/src/lib/admin-auth.ts",
      ),
      "@orbaagent/shared": path.resolve(__dirname, "packages/shared/src/index.ts"),
      "@orbaagent/model-gateway": path.resolve(__dirname, "services/model-gateway/src/index.ts"),
      "@orbaagent/orchestrator": path.resolve(__dirname, "services/orchestrator/src/index.ts"),
      "@orbaagent/agent-runtime/durable-testing": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/testing/fakeMoneyPrinter.ts",
      ),
      "@orbaagent/agent-runtime/durable-video": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/videoWorkflow.ts",
      ),
      "@orbaagent/agent-runtime/durable-voice": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/voiceWorkflow.ts",
      ),
      "@orbaagent/agent-runtime/durable-narrated": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/narratedVideoWorkflow.ts",
      ),
      "@orbaagent/agent-runtime/durable-voice-testing": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/testing/fakeOrbaVoice.ts",
      ),
      "@orbaagent/agent-runtime/durable-media-jobs": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/mediaJobStore.ts",
      ),
      "@orbaagent/agent-runtime/durable-task-plans": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/taskPlanStore.ts",
      ),
      "@orbaagent/agent-runtime/durable-jobs": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/jobStore.ts",
      ),
      "@orbaagent/agent-runtime/durable-scheduler": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/scheduler.ts",
      ),
      "@orbaagent/agent-runtime/media-video-finalize": path.resolve(
        __dirname,
        "services/agent-runtime/src/tools/mediaVideoFinalize.ts",
      ),
      "@orbaagent/agent-runtime/durable-store": path.resolve(
        __dirname,
        "services/agent-runtime/src/durable/sqliteStore.ts",
      ),
      "@orbaagent/agent-runtime": path.resolve(__dirname, "services/agent-runtime/src/index.ts"),
      "@": path.resolve(__dirname, "apps/web/src"),
    },
  },
});
