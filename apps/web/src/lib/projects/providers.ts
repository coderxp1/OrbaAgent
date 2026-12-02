import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { authorize, resolveRequestIdentity } from "@/lib/auth/guard";
import { uploadBaseDir } from "@/lib/media";
import {
  type NarratedWorkflowEnv,
  NarratedWorkflowError,
} from "@orbaagent/agent-runtime/durable-narrated";
import { SqliteProjectStore } from "@orbaagent/agent-runtime/durable-store";
import { VideoWorkflowError, parseRightsManifest } from "@orbaagent/agent-runtime/durable-video";
import {
  OrbaVoiceClient,
  VOICE_TOOL_ID,
  type VoiceWorkflowEnv,
  VoiceWorkflowError,
} from "@orbaagent/agent-runtime/durable-voice";
import type { PrincipalScope } from "@orbaagent/shared/durable-contracts";
import { videoWorkflowEnv } from "./video";

const VIDEO_TOOL = "moneyprinterturbo";
const noStore = { "Cache-Control": "no-store" };

/** Server-side Orba Voice configuration. The API key is read from a file at request time and
 * lives only inside the client object; it is never placed in env-derived JSON, logs or records.
 * The voices come from the same rights manifest as footage/narration so one document governs
 * every provider's provenance. */
export async function voiceWorkflowEnv(): Promise<VoiceWorkflowEnv | Response> {
  const baseUrl = process.env.ORBA_VOICE_BASE_URL;
  const keyFile = process.env.ORBA_VOICE_API_KEY_FILE;
  const rightsRoot = process.env.ORBA_MPT_RIGHTS_ROOT;
  if (!baseUrl || !keyFile || !rightsRoot)
    return Response.json(
      { error: "Orba Voice is not enabled", code: "VOICE_UNAVAILABLE" },
      { status: 503, headers: noStore },
    );
  try {
    const [apiKey, manifestText] = await Promise.all([
      readFile(keyFile, "utf8"),
      readFile(join(rightsRoot, "RIGHTS.json"), "utf8"),
    ]);
    const manifest = parseRightsManifest(manifestText);
    if (manifest.voices.length === 0)
      return Response.json(
        { error: "No rights-cleared voices are configured", code: "VOICE_UNAVAILABLE" },
        { status: 503, headers: noStore },
      );
    return {
      client: new OrbaVoiceClient({ baseUrl, apiKey: apiKey.trim(), timeoutMs: 15000 }),
      manifest,
      uploadRoot: uploadBaseDir(),
      requestRoot: process.env.ORBA_VOICE_REQUEST_DIR || join(uploadBaseDir(), ".voice-requests"),
      workerId: "web",
      // Kokoro on CPU renders a sentence in ~1 s after warm-up; the first line after a cold
      // start can take longer, so the per-line wait is generous but still bounded.
      pollMs: 400,
      maxWaitMs: 180_000,
    };
  } catch {
    return Response.json(
      { error: "Orba Voice is misconfigured", code: "VOICE_MISCONFIGURED" },
      { status: 503, headers: noStore },
    );
  }
}

/** Narrated video = both providers + a local ffmpeg. `ORBA_FFMPEG_BIN` must point at an absolute,
 * existing binary (the static build shipped with the MoneyPrinterTurbo venv is what the live host
 * uses); fonts default to `<rightsRoot>/fonts`, where the rights generator copies OFL fonts. */
export async function narratedWorkflowEnv(
  voice: Promise<VoiceWorkflowEnv | Response>,
  video: ReturnType<typeof videoWorkflowEnv>,
): Promise<NarratedWorkflowEnv | Response> {
  const ffmpegBin = process.env.ORBA_FFMPEG_BIN;
  if (!ffmpegBin || !isAbsolute(ffmpegBin))
    return Response.json(
      { error: "Narrated video is not enabled", code: "NARRATED_UNAVAILABLE" },
      { status: 503, headers: noStore },
    );
  const [voiceEnv, videoEnv] = await Promise.all([voice, video]);
  if (voiceEnv instanceof Response) return voiceEnv;
  if (videoEnv instanceof Response) return videoEnv;
  const binOk = await stat(ffmpegBin).then(
    (s) => s.isFile(),
    () => false,
  );
  if (!binOk)
    return Response.json(
      { error: "Narrated video is misconfigured", code: "NARRATED_MISCONFIGURED" },
      { status: 503, headers: noStore },
    );
  return {
    voice: voiceEnv,
    video: videoEnv,
    compose: {
      manifest: videoEnv.manifest,
      rightsRoot: videoEnv.rightsRoot,
      uploadRoot: videoEnv.uploadRoot,
      ffmpegBin,
      fontsDir: process.env.ORBA_FONTS_DIR || join(videoEnv.rightsRoot, "fonts"),
      timeoutMs: 10 * 60 * 1000,
    },
  };
}

export interface ProviderEnvs {
  /** Lazily resolved so a request only needs the provider it actually touches. */
  video: () => ReturnType<typeof videoWorkflowEnv>;
  voice: () => Promise<VoiceWorkflowEnv | Response>;
  narrated: () => Promise<NarratedWorkflowEnv | Response>;
  isKnownTool: (tool: string) => boolean;
}

/** Authenticated, origin-checked, owner-scoped store for state-changing operations that may
 * belong to either user-facing provider (video or voice). Policy: only those two providers'
 * bindings may be decided/consumed/dispatched/reconciled through these routes. */
export async function withProviderMutate(
  request: Request,
  run: (store: SqliteProjectStore, scope: PrincipalScope, envs: ProviderEnvs) => Promise<Response>,
): Promise<Response> {
  const { identity, mode } = await resolveRequestIdentity(request);
  const denied = authorize(identity, mode, request);
  if (denied) return denied;
  if (identity.billingAccess === "allowed")
    return Response.json({ code: "MEDIA_ADD_ON_UNAVAILABLE" }, { status: 403 });
  if (!identity.authenticated)
    return Response.json({ error: "Authentication required" }, { status: 401 });
  if (process.env.ORBA_PROJECT_PERSISTENCE_ENABLED !== "true" || !process.env.ORBA_PROJECT_DB_FILE)
    return Response.json(
      { error: "Durable Projects are not enabled", code: "PROJECTS_UNAVAILABLE" },
      { status: 503, headers: noStore },
    );
  const scope = { tenantId: identity.tenantId, userId: identity.userId };
  let videoEnv: ReturnType<typeof videoWorkflowEnv> | undefined;
  let voiceEnv: Promise<VoiceWorkflowEnv | Response> | undefined;
  const envs: ProviderEnvs = {
    video: () => {
      videoEnv ??= videoWorkflowEnv();
      return videoEnv;
    },
    voice: () => {
      voiceEnv ??= voiceWorkflowEnv();
      return voiceEnv;
    },
    narrated: () => narratedWorkflowEnv(envs.voice(), envs.video()),
    isKnownTool: (tool) => tool === VIDEO_TOOL || tool === VOICE_TOOL_ID,
  };
  let store: SqliteProjectStore | undefined;
  try {
    store = SqliteProjectStore.openExisting(process.env.ORBA_PROJECT_DB_FILE, {
      scope,
      authorize: (r) =>
        r.binding === undefined ||
        r.binding.tool === VIDEO_TOOL ||
        r.binding.tool === VOICE_TOOL_ID,
    });
    return await run(store, scope, envs);
  } catch (error) {
    if (
      error instanceof VideoWorkflowError ||
      error instanceof VoiceWorkflowError ||
      error instanceof NarratedWorkflowError
    )
      return Response.json(
        { error: error.code, code: error.code },
        { status: error.status, headers: noStore },
      );
    const code =
      error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message) ? error.message : null;
    if (code) return Response.json({ error: code, code }, { status: 409, headers: noStore });
    return Response.json(
      { error: "Request could not be processed" },
      { status: 503, headers: noStore },
    );
  } finally {
    store?.close();
  }
}

/** Voice-only variant for the dialogue creation route. */
export async function withVoiceMutate(
  request: Request,
  run: (
    store: SqliteProjectStore,
    scope: PrincipalScope,
    env: VoiceWorkflowEnv,
  ) => Promise<Response>,
): Promise<Response> {
  return withProviderMutate(request, async (store, scope, envs) => {
    const env = await envs.voice();
    if (env instanceof Response) return env;
    return run(store, scope, env);
  });
}

/** Narrated-video variant: requires both providers and the local compose tool. */
export async function withNarratedMutate(
  request: Request,
  run: (
    store: SqliteProjectStore,
    scope: PrincipalScope,
    env: NarratedWorkflowEnv,
  ) => Promise<Response>,
): Promise<Response> {
  return withProviderMutate(request, async (store, scope, envs) => {
    const env = await envs.narrated();
    if (env instanceof Response) return env;
    return run(store, scope, env);
  });
}
