import {
  LANGDOCK_VIDEO_PROVIDER,
  type CompleteMediaJobInput,
  type CreateMediaJobInput,
  type MediaJobScope,
  type MediaJobStore,
} from "@orbaagent/agent-runtime/durable-media-jobs";

const recoveryLeaseMs = 2 * 60_000;
const heyGenStatusIntervalMs = 30_000;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;

export function prepareLangdockVideo(store: MediaJobStore, input: Omit<CreateMediaJobInput, "provider" | "toolName">) {
  return store.create({...input, provider:LANGDOCK_VIDEO_PROVIDER, toolName:"media_video_generate"});
}

type VerifiedStatus =
  | { jobId:string; state:"queued" | "running" | "failed" }
  | { jobId:string; state:"completed"; delivery:CompleteMediaJobInput };

export async function reconcileLangdockVideo(
  store:MediaJobStore,
  owner:MediaJobScope,
  jobId:string,
  readOnlyStatus:(providerJobId:string) => Promise<VerifiedStatus>,
) {
  const [job] = store.findForOwner(owner,{jobId});
  if (!job || job.provider!==LANGDOCK_VIDEO_PROVIDER) return undefined;
  if (!job.workerJobId || !idPattern.test(job.workerJobId) ||
      !["running","interrupted"].includes(job.status)) return job;
  if (!store.claimRecovery(job.jobId,recoveryLeaseMs,heyGenStatusIntervalMs)) return job;

  try {
    const status = await readOnlyStatus(job.workerJobId);
    if (status.jobId!==job.workerJobId) throw new Error("Langdock video status ID mismatch");
    if (status.state==="failed")
      return store.fail(job.jobId,{code:"PROVIDER_VIDEO_FAILED",message:"The video provider reported a failed render."});
    if (status.state!=="completed") return store.get(job.jobId) ?? job;
    const delivery = status.delivery;
    if (!delivery.verified || !delivery.retained || delivery.finalized!==true ||
        delivery.artifact.mediaType!=="video/mp4" ||
        !delivery.artifact.url.startsWith("/api/artifacts/"+encodeURIComponent(owner.tenantId)+"/") ||
        !/^[a-f0-9]{64}$/.test(delivery.artifact.sha256 ?? "") ||
        !delivery.artifact.bytes || delivery.artifact.bytes<1)
      throw new Error("Langdock video has no verified owner artifact");
    return store.complete(job.jobId,{
      ...delivery, provider:LANGDOCK_VIDEO_PROVIDER, workerJobId:job.workerJobId,
      result:{
        toolCallId:job.toolCallId, name:job.toolName, success:true,
        output:JSON.stringify({artifactUrl:delivery.artifact.url,mediaType:"video/mp4"}),
        metadata:{artifactUrl:delivery.artifact.url,mediaType:"video/mp4",
          status:"COMPLETED",verified:true,sha256:delivery.artifact.sha256},
      },
    });
  } finally { store.releaseRecoveryClaim(job.jobId); }
}
