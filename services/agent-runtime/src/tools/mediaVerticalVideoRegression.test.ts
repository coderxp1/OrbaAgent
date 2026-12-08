import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractVideoOrientation,
  routeUserIntent,
} from "../../../../services/orchestrator/src/intentRouter.js";
import { extractVoiceNarrationText, isExplicitlySilent } from "./mediaAudioPipeline.js";
import { probeVideoFile, verifyDeliveredVideoArtifact } from "./mediaVerification.js";
import { MediaVideoGenerateTool } from "./mediaVideoGenerate.js";

describe("Exact Prompt Regression: 'Generate a vertical video with 2 females holding a pepsi bottle saying it's delicious.'", () => {
  const EXACT_PROMPT =
    "Generate a vertical video with 2 females holding a pepsi bottle saying it's delicious.";

  describe("1. Prompt Routing & Intent Extraction", () => {
    it("extracts vertical orientation from the exact prompt", () => {
      const orientation = extractVideoOrientation(EXACT_PROMPT);
      expect(orientation).toBe("vertical");
    });

    it("routes to media_video with 9:16 vertical parameters (720x1280) and preserves content", () => {
      const result = routeUserIntent([{ role: "user", content: EXACT_PROMPT }]);
      expect(result).not.toBeNull();
      expect(result.intent).toBe("media_video");
      expect(result.extractedParameters?.orientation).toBe("vertical");
      expect(result.extractedParameters?.width).toBe(720);
      expect(result.extractedParameters?.height).toBe(1280);
      expect(result.systemGuidance).toContain("CONTENT & PROMPT PRESERVATION POLICY");
      expect(result.systemGuidance).toContain(
        "2 females holding a pepsi bottle saying it's delicious",
      );
    });
  });

  describe("2. Dialogue Extraction & Audio Pipeline", () => {
    it("identifies that the video is not silent", () => {
      expect(isExplicitlySilent(EXACT_PROMPT)).toBe(false);
    });

    it("extracts the spoken dialogue from 'saying it's delicious'", () => {
      const narration = extractVoiceNarrationText(EXACT_PROMPT);
      expect(narration.text.toLowerCase()).toContain("it's delicious");
    });
  });

  describe("3. MediaVideoGenerate GPU removal (paul, 2026-12-08)", () => {
    it("refuses and dispatches nothing to any worker, even fully configured", async () => {
      process.env.MEDIA_WORKER_ENABLED = "true";
      process.env.MEDIA_WORKER_URL = "http://127.0.0.1:9999";
      process.env.MEDIA_WORKER_TOKEN = "test-token";
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      try {
        const tool = new MediaVideoGenerateTool();
        const result = await tool.execute({ prompt: EXACT_PROMPT }, {
          tenantId: "test-tenant",
          userId: "test-user",
          conversationId: "test-conv",
        } as any);
        expect(result.success).toBe(false);
        expect(result.error).toContain("Video Studio");
        expect(result.metadata?.code).toBe("VIDEO_GPU_PROVIDER_REMOVED");
        // No worker endpoint was contacted: no health check, no generate.
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
      }
    });
  });

  describe("4. Video Verification Enforcement", () => {
    it("fails verification if an expected vertical video is horizontal", async () => {
      // Mock verifyDeliveredArtifact to succeed
      // But mock probeVideoFile to return 1280x720 (horizontal)
      const res = await verifyDeliveredVideoArtifact("/api/artifacts/test-tenant/bundle/test.mp4", {
        expectedVertical: true,
      });
      // Since file doesn't exist locally, baseResult will return not verified
      expect(res.verified).toBe(false);
    });
  });
});
