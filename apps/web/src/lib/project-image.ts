import {createHash, randomUUID} from "node:crypto";
import {MediaImageGenerateTool, resolveSourceImage} from "@orbaagent/agent-runtime";
import {hasFeature, type CallerIdentity} from "@orbaagent/shared";
import sharp from "sharp";
import {forwardImport, type ImportOwner} from "./project-worker-import";

export function projectImageEnabled(identity: CallerIdentity) {
  return process.env.ORBA_PROJECT_IMAGE_ENABLED === "true" &&
    hasFeature(identity.entitlements,"media.image.generate");
}

export async function generateProjectImage(
  prompt: string, context: Parameters<MediaImageGenerateTool["execute"]>[1],
  scope: ImportOwner, current: {project:string;id:string}, signal: AbortSignal, sshConfig?:string,
) {
  const result = await new MediaImageGenerateTool().execute({prompt,mode:"generate",width:1344,height:768},context);
  if (!result.success) throw new Error("Image generation could not deliver a verified asset");
  const metadata = result.metadata;
  const artifact: unknown = JSON.parse(String(result.output)).artifactUrl;
  if (typeof artifact !== "string" || !artifact.startsWith("/api/artifacts/") ||
      typeof metadata?.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(metadata.sha256))
    throw new Error("Image provenance unavailable");
  const asset = await resolveSourceImage(artifact,scope.tenant);
  const original = Buffer.from(asset.image_data ?? "", "base64");
  if (createHash("sha256").update(original).digest("hex") !== metadata.sha256)
    throw new Error("Image integrity check failed");
  const installed = await installProjectImageBytes(original,scope,current,signal,sshConfig);
  return {...installed, model:typeof metadata.model==="string"?metadata.model:undefined};
}

/**
 * The one verified asset-install path for project photography, shared by
 * Orba-generated images and by Langdock specialist assets: decode the source
 * bytes with sharp (failOn error, pixel cap), re-encode to a bounded WebP,
 * digest it, transfer it through the signed worker import as an "asset",
 * and accept it only when the worker receipt proves the canonical
 * assets/orba-image-<sha256>.webp path with a matching digest and length.
 */
export async function installProjectImageBytes(
  original: Buffer, scope: ImportOwner, current: {project:string;id:string}, signal: AbortSignal, sshConfig?:string,
) {
  signal.throwIfAborted();
  const encoded = await sharp(original,{limitInputPixels:24_000_000,failOn:"error"})
    .rotate().resize({width:1600,height:1200,fit:"inside",withoutEnlargement:true})
    .webp({quality:82}).toBuffer({resolveWithObject:true});
  // Provenance starts here: only a genuine WebP produced by this re-encode
  // may enter the assets contract under a digest-bound generated name.
  if (encoded.info.format!=="webp") throw new Error("Image provenance unavailable");
  if (encoded.data.length>1024*1024) throw new Error("Optimized project image exceeds its transfer limit");
  const digest = createHash("sha256").update(encoded.data).digest("hex");
  const transferId = randomUUID();
  const receipt = await forwardImport(scope,{id:transferId,project:current.project,total:encoded.data.length,digest},
    "asset",0,encoded.data,signal,current.id,sshConfig);
  if (!receipt.complete || receipt.offset !== encoded.data.length || receipt.sha256 !== digest ||
      receipt.path !== "assets/orba-image-" + digest + ".webp") throw new Error("Project image receipt mismatch");
  // The worker rotated its checkpoint to this transfer id; callers
  // record it as the current dispatch so the next install chains.
  return {path:receipt.path,sha256:digest,width:encoded.info.width,height:encoded.info.height,checkpoint:transferId};
}
