import { readFile } from "node:fs/promises";
import * as path from "node:path";
import {
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolMetadata,
  resolveWithinBase,
} from "@orbaagent/shared";
import type { ITool, ToolExecutionContext } from "./base.js";
import { verifyDeliveredArtifact } from "./mediaVerification.js";
import {
  FIRST_REQUEST_TIMEOUT_MS,
  type GpuWorkerHealth,
  getMediaWorkerConfig,
  isLazyLoadAllowed,
  unavailableMediaResult,
} from "./mediaWorkerConfig.js";

export type ImageMode = "generate" | "edit" | "upscale4k";

/** One entry of the image service version history (root first, current last). */
export interface ImageLineageEntry {
  version_id: string;
  version_no: number;
  operation: string;
  prompt?: string | null;
}

/** Fields the GPU media worker returns in addition to the artifact contract. */
interface WorkerImageResult {
  status?: string;
  delivered?: boolean;
  ingest_note?: string;
  artifactUrl?: string;
  artifact_url?: string;
  artifactPath?: string;
  artifact_path?: string;
  artifactId?: string;
  artifact_id?: string;
  sha256?: string;
  model?: string;
  mode?: ImageMode;
  orba_version_id?: string;
  orba_asset_id?: string;
  orba_version_no?: number;
  parent_version_id?: string | null;
  orba_project_id?: string;
  width?: number;
  height?: number;
  lineage?: ImageLineageEntry[];
}

const ARTIFACT_PREFIX = "/api/artifacts/";
const MAX_SOURCE_BYTES = 40 * 1024 * 1024;

/**
 * Resolve the `image_url` argument into something the worker can consume.
 * - A production artifact URL (`/api/artifacts/<tenant>/<bundle>/<file>`) is read
 *   from ORBA_UPLOAD_DIR (tenant-checked) and sent as base64 so the worker never
 *   needs a public route into production.
 * - An http(s) URL is forwarded; the worker fetches it.
 * Anything else is rejected.
 */
export async function resolveSourceImage(
  imageUrl: string,
  tenantId: string,
): Promise<{ image_data?: string; image_url?: string; source_title: string }> {
  const value = imageUrl.trim();
  if (value.startsWith(ARTIFACT_PREFIX) || value.includes(ARTIFACT_PREFIX)) {
    const rel = value.slice(value.indexOf(ARTIFACT_PREFIX) + ARTIFACT_PREFIX.length).split("?")[0];
    const segments = rel
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
    if (segments.length < 3) throw new Error("Artifact URL is incomplete");
    if (segments[0] !== tenantId) throw new Error("Artifact belongs to another workspace");
    if (segments.some((s) => s === "." || s === ".." || s.includes("/") || s.includes("\\")))
      throw new Error("Artifact URL contains an invalid path segment");
    const baseDir = process.env.ORBA_UPLOAD_DIR || path.join(process.cwd(), ".uploads");
    // Containment is checked against the tenant directory, not the upload root.
    const localPath = resolveWithinBase(path.join(baseDir, tenantId), segments.slice(1));
    const bytes = await readFile(localPath);
    if (bytes.length > MAX_SOURCE_BYTES) throw new Error("Source image is too large (max 40 MB)");
    return { image_data: bytes.toString("base64"), source_title: segments[segments.length - 1] };
  }
  if (/^https?:\/\//i.test(value)) return { image_url: value, source_title: value.slice(0, 120) };
  throw new Error(
    "image_url must be a production artifact URL (/api/artifacts/...) or an http(s) URL; pass source_version_id to continue an earlier result",
  );
}

export class MediaImageGenerateTool implements ITool {
  public readonly definition: ToolDefinition = {
    name: "media_image_generate",
    description:
      "Generate, edit or upscale an AI image on the Orba GPU image service (Qwen-Image, real diffusion, no mocks). " +
      "mode=generate creates a new image from the prompt. mode=edit applies the prompt as an edit instruction to an existing image: " +
      "pass source_version_id (the orbaVersionId returned by an earlier call - preferred, keeps the version history) or image_url " +
      "(an /api/artifacts/... URL of an image already in the workspace). mode=upscale4k produces a true 4K (3840 px long side) diffusion upscale of an existing version. " +
      "Every result returns artifactUrl, orbaVersionId, parentVersionId and the lineage (version history). " +
      "IMPORTANT: to change or upscale an image that was generated earlier in this conversation, call this tool again with " +
      "mode=edit or mode=upscale4k and source_version_id set to that result's orbaVersionId (or image_url set to its /api/artifacts/... link). " +
      "The GPU service already holds the image bytes - never ask the user to upload, attach or paste an image that was generated here. " +
      "Present the image to the user in markdown: ![Description](artifactUrl) and mention the version number so the user can keep editing.",
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "Detailed description of the image to generate, or for mode=edit the edit instruction (e.g. 'make it night, add rain'). Optional for mode=upscale4k.",
        },
        mode: {
          type: "string",
          enum: ["generate", "edit", "upscale4k"],
          description:
            "generate (default) | edit (needs source_version_id or image_url) | upscale4k (needs source_version_id or image_url).",
        },
        source_version_id: {
          type: "string",
          description:
            "orbaVersionId of an earlier result to edit/upscale. Continuing from the latest version keeps the user's edit history intact.",
        },
        image_url: {
          type: "string",
          description:
            "Alternative to source_version_id: the /api/artifacts/... URL (or http(s) URL) of an image to edit or upscale. It is imported as version 1 of a new history.",
        },
        negative_prompt: {
          type: "string",
          description: "Elements to exclude or suppress in the generation.",
        },
        width: {
          type: "number",
          description:
            "Image width in pixels for mode=generate (multiples of 32, max 2560x1440 area). Defaults: 1024 square, 1344x768 landscape 16:9, 768x1344 portrait 9:16.",
        },
        height: {
          type: "number",
          description: "Image height in pixels for mode=generate (see width).",
        },
        quality: {
          type: "string",
          enum: ["preview", "final"],
          description: "preview = fast 8-step draft; final (default) = full 50-step quality.",
        },
        steps: {
          type: "number",
          description:
            "Sampling steps; values <= 8 select the fast preview path. Default 50 (final).",
        },
        seed: {
          type: "number",
          description: "Seed for deterministic generation.",
        },
        model: {
          type: "string",
          description: "Optional model preset when the configured image worker supports a choice.",
        },
        output_format: {
          type: "string",
          enum: ["png", "jpg", "jpeg", "webp"],
          description: "Target image format. The image service currently produces png; other values are accepted and delivered as png.",
          default: "png",
        },
      },
      required: ["prompt"],
    },
  };

  public readonly metadata: ToolMetadata = {
    name: "media_image_generate",
    description:
      "Generate, edit (version history) and 4K-upscale images on the Orba GPU image service",
    category: "media",
    provider: "native",
    riskTier: "TIER_1_WRITE",
    keywords: [
      "image",
      "generate",
      "edit",
      "upscale",
      "4k",
      "media",
      "diffusion",
      "gpu",
      "render",
      "picture",
      "photo",
      "version",
    ],
    parameters: this.definition.parameters,
    version: "2.0.0",
    isCore: false,
  };

  async execute(
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const toolCallId = (args._toolCallId as string) || `tc_img_${Date.now()}`;
    const name = this.definition.name;
    const fail = (error: string, metadata?: Record<string, unknown>): ToolExecutionResult => ({
      toolCallId,
      name,
      success: false,
      output: "",
      error,
      metadata,
      executionTimeMs: Date.now() - startTime,
    });

    const prompt = String(args.prompt || "").trim();
    const sourceVersionId = args.source_version_id ? String(args.source_version_id).trim() : "";
    const imageUrl = args.image_url ? String(args.image_url).trim() : "";
    const hasSource = Boolean(sourceVersionId || imageUrl);
    const modes: readonly ImageMode[] = ["generate", "edit", "upscale4k"];
    let mode: ImageMode = modes.includes(args.mode as ImageMode)
      ? (args.mode as ImageMode)
      : hasSource
        ? "edit"
        : "generate";
    // Explicit 4K wording on a fresh generation -> generate first, then a real 4K upscale of that version.
    const wantsHighRes = /\b(?:4k|uhd|3840|ultra\s+high\s+res(?:olution)?)\b/i.test(prompt);

    if (!prompt && mode !== "upscale4k") {
      return fail("Prompt is required for image generation");
    }
    if (mode !== "generate" && !hasSource) {
      return fail(
        `mode=${mode} requires source_version_id (orbaVersionId of an earlier result) or image_url`,
      );
    }
    if (mode === "generate" && hasSource) mode = "edit";

    const workerState = getMediaWorkerConfig();
    if (!workerState.config) {
      return unavailableMediaResult(toolCallId, name, startTime);
    }
    const { url: workerUrl, token: workerToken } = workerState.config;
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${workerToken}`,
    };

    try {
      // 1. Worker health: only trust a worker that reports a real image backend.
      const healthRes = await fetch(`${workerUrl}/health`, {
        headers: { Authorization: `Bearer ${workerToken}` },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (!healthRes || !healthRes.ok) {
        const statusDetail = healthRes ? `HTTP ${healthRes.status}` : "network error / timeout";
        const errorMsg = `Image generation failed: Media processing service health check failed (${statusDetail}).`;
        console.error(`[MEDIA GENERATION DIAGNOSTIC] ${errorMsg}`);
        return fail(errorMsg, { status: "UNAVAILABLE" });
      }
      const health = (await healthRes.json().catch(() => null)) as GpuWorkerHealth | null;
      const capabilityReady = health?.capabilities?.image_generation === true;
      const lazyLoadPending = isLazyLoadAllowed(health);
      if (!capabilityReady && !lazyLoadPending) {
        const errorMsg = `Image generation unavailable: Media processing service reports no active image generation backend (backend=${health?.generation_backend ?? "none"}, reason: ${health?.unavailable_reason ?? "model initializing"}).`;
        console.error(`[MEDIA GENERATION DIAGNOSTIC] ${errorMsg}`);
        return fail(errorMsg, { status: "UNAVAILABLE" });
      }
      const localDiffusion = health?.generation_backend === "diffusers";
      if (localDiffusion && mode !== "generate") {
        return fail("The image worker currently supports generating new images.");
      }

      // 2. Resolve the source image for edit / upscale.
      let source: { image_data?: string; image_url?: string; source_title?: string } = {};
      if (mode !== "generate" && !sourceVersionId) {
        try {
          source = await resolveSourceImage(imageUrl, context.tenantId);
        } catch (e: any) {
          return fail(`Cannot use image_url as the source image: ${e.message || String(e)}`);
        }
      }

      // 3. Prompt shaping (generation only): photorealism defaults for people.
      let effectivePrompt = prompt;
      let effectiveNegative = args.negative_prompt ? String(args.negative_prompt) : undefined;
      if (mode === "generate") {
        const isHumanPrompt =
          /\b(?:human|person|woman|man|female|male|girl|guy|model|face|lady|blonde|brunette|portrait|headshot|people)\b/i.test(
            prompt,
          );
        const isCartoon =
          /\b(?:cartoon|anime|manga|3d\s+render|pixar|doodle|sketch|comic|illustration)\b/i.test(
            prompt,
          );
        if (!effectiveNegative && isHumanPrompt && !isCartoon) {
          effectiveNegative =
            "3d render, cartoon, anime, doll, plastic skin, cgi, airbrushed, drawing, painting, avatar, fake, deformed, extra fingers, distorted";
        }
        if (
          isHumanPrompt &&
          !isCartoon &&
          !/\b(?:skin|pores|texture|photo|photograph|hyperrealistic|editorial)\b/i.test(prompt)
        ) {
          effectivePrompt = `${prompt}, photorealistic editorial photography, natural skin texture with subtle pores, lifelike features and natural lighting`;
        }
      }

      const requestedWidth = Number(args.width) || 1024;
      const requestedHeight = Number(args.height) || 1024;
      const targetWidth = requestedWidth <= 512 && requestedHeight <= 512 ? 1024 : requestedWidth;
      const targetHeight = requestedWidth <= 512 && requestedHeight <= 512 ? 1024 : requestedHeight;
      const quality = args.quality === "preview" ? "preview" : "final";
      const steps = Number(args.steps) || (quality === "preview" ? 8 : 50);

      const submit = async (body: Record<string, unknown>) => {
        let res: Response | null = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          res = await fetch(`${workerUrl}/api/generate/image`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(FIRST_REQUEST_TIMEOUT_MS),
          });
          // GPU contention: the worker runs one job at a time and answers 503 BUSY.
          if (res.status === 503 && attempt < 3) {
            console.warn(
              `[MEDIA SELF-REPAIR] GPU worker busy (attempt ${attempt}/3). Waiting before retry...`,
            );
            await new Promise((r) => setTimeout(r, 5000 * attempt));
            continue;
          }
          break;
        }
        return res as Response;
      };

      const baseBody = {
        workspace: context.tenantId,
        mode,
        prompt: effectivePrompt,
        negative_prompt: effectiveNegative,
        width: targetWidth,
        height: targetHeight,
        steps,
        quality,
        seed: args.seed,
        model: localDiffusion ? health.models?.image?.model_id : args.model || "qwen-image-2512",
        output_format: "png",
        source_version_id: sourceVersionId || undefined,
        ...source,
      };

      // 4. Run the job (and, for "4K" generations, a real diffusion upscale of the new version).
      const jobRes = await submit(baseBody);
      if (!jobRes.ok) {
        const errorText = await jobRes.text().catch(() => "Unknown error");
        const errorMsg = `Image ${mode} failed (temporarily unavailable): Media processing service returned HTTP ${jobRes.status}: ${errorText}`;
        console.error(`[MEDIA GENERATION DIAGNOSTIC] ${errorMsg}`);
        return fail(errorMsg, { status: jobRes.status === 503 ? "BUSY" : "FAILED" });
      }
      let result = (await jobRes.json()) as WorkerImageResult;
      let appliedMode: ImageMode = mode;
      if (
        mode === "generate" &&
        wantsHighRes &&
        result.orba_version_id &&
        result.delivered !== false
      ) {
        const up = await submit({
          workspace: context.tenantId,
          mode: "upscale4k",
          prompt: "",
          source_version_id: result.orba_version_id,
        });
        if (up.ok) {
          const upResult = (await up.json()) as WorkerImageResult;
          if (upResult.delivered !== false && (upResult.artifactUrl || upResult.artifact_url)) {
            result = upResult;
            appliedMode = "upscale4k";
          }
        } else {
          console.warn(
            `[MEDIA IMAGE GENERATE] 4K upscale after generation failed (HTTP ${up.status}); returning the native version`,
          );
        }
      }
      const durationMs = Date.now() - startTime;

      // 5. Delivery + verification: the artifact must exist in production with the worker's checksum.
      if (
        result.delivered === false ||
        (typeof result.ingest_note === "string" && result.ingest_note.includes("ingest failed"))
      ) {
        console.error(
          `[MEDIA GENERATION DIAGNOSTIC] GPU image generated successfully but artifact delivery failed: ${result.ingest_note}`,
        );
        return fail(
          `Image generated successfully, but artifact delivery to the web application failed (${result.ingest_note || "Ingest rejected"}). Artifact is not retrievable.`,
          result as Record<string, unknown>,
        );
      }
      const artifactUrl = result.artifactUrl || result.artifact_url || "";
      const verification = await verifyDeliveredArtifact(artifactUrl, "image/png", result.sha256);
      if (!verification.verified) {
        console.error(
          `[MEDIA GENERATION DIAGNOSTIC] Post-generation verification failed: ${verification.error}`,
        );
        return fail(
          `Image generated successfully, but post-generation verification failed (${verification.error || "Artifact unretrievable"}).`,
          { ...result, verification },
        );
      }

      const dimensions =
        verification.width && verification.height
          ? `${verification.width}x${verification.height}`
          : `${result.width ?? targetWidth}x${result.height ?? targetHeight}`;
      const lineage = Array.isArray(result.lineage) ? result.lineage : [];
      const versionNo = result.orba_version_no ?? (lineage.length || 1);
      const label =
        appliedMode === "generate"
          ? `Generated image v${versionNo}`
          : appliedMode === "edit"
            ? `Edited image v${versionNo}`
            : `4K image v${versionNo}`;

      return {
        toolCallId,
        name,
        success: true,
        output: JSON.stringify(
          {
            status: "COMPLETED",
            mode: appliedMode,
            artifactUrl,
            markdown: artifactUrl
              ? `![${label}: ${prompt || "upscaled"}](${artifactUrl})`
              : undefined,
            dimensions,
            delivered: true,
            orbaVersionId: result.orba_version_id,
            parentVersionId: result.parent_version_id ?? null,
            versionNo,
            lineage,
            model: result.model,
            hint: result.orba_version_id
              ? `To continue editing this exact image call media_image_generate with mode=edit and source_version_id=${result.orba_version_id}; for a true 4K master use mode=upscale4k.`
              : undefined,
          },
          null,
          2,
        ),
        metadata: {
          ...result,
          mode: appliedMode,
          verification,
          dimensions,
          orbaVersionId: result.orba_version_id,
          parentVersionId: result.parent_version_id ?? null,
          lineage,
        },
        executionTimeMs: durationMs,
      };
    } catch (err: any) {
      const errorMsg = `Image ${mode} request failed: ${err.message || String(err)}`;
      console.error(`[MEDIA GENERATION DIAGNOSTIC] ${errorMsg}`);
      return fail(errorMsg, { errorDetail: err.message || String(err) });
    }
  }
}
