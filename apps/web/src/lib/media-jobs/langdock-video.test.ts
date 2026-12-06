import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MediaJobStore } from "@orbaagent/agent-runtime/durable-media-jobs";
import { serializeMediaJob } from "./recovery";
import { prepareLangdockVideo, reconcileLangdockVideo } from "./langdock-video";

it("recovers an owned fixture by its stored ID without submitting a render", async () => {
  const directory = mkdtempSync(join(tmpdir(),"orba-langdock-video-"));
  const file = join(directory,"jobs.sqlite");
  const owner = {tenantId:"tenant-a",userId:"owner"};
  const other = {...owner,userId:"another-user"};
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  let store = MediaJobStore.open(file,{serverInstance:"first"});
  try {
    const job = prepareLangdockVideo(store,{
      ...owner, traceId:"video-pilot", toolCallId:"fixture", arguments:{prompt:"Vertical video"},
    });
    const pending = vi.fn(async (jobId:string) => ({jobId,state:"running" as const}));
    expect(await reconcileLangdockVideo(store,owner,job.jobId,pending)).toMatchObject({status:"running"});
    expect(pending).not.toHaveBeenCalled();
    expect(store.recordLangdockVideoSession(other,job.jobId,"fixture-session")).toBe(false);
    expect(store.recordLangdockVideoSession(owner,job.jobId,"fixture-session")).toBe(true);
    expect(store.recordLangdockVideoSession(owner,job.jobId,"wrong")).toBe(false);
    store.close();
    store = MediaJobStore.open(file,{serverInstance:"second"});

    const readSession = vi.fn(async (sessionId:string) => ({
      sessionId, state:"video_assigned" as const, videoId:"fixture-job",
    }));
    expect(await reconcileLangdockVideo(store,owner,job.jobId,pending,readSession)).toMatchObject({
      providerSessionId:"fixture-session", workerJobId:"fixture-job",
    });
    expect(readSession).toHaveBeenCalledExactlyOnceWith("fixture-session");
    expect(store.recordLangdockVideoReceipt(other,job.jobId,"fixture-job")).toBe(false);
    expect(store.recordLangdockVideoReceipt(owner,job.jobId,"wrong")).toBe(false);
    expect(pending).not.toHaveBeenCalled();

    expect(await reconcileLangdockVideo(store,other,job.jobId,pending)).toBeUndefined();
    now += 29_999;
    await reconcileLangdockVideo(store,owner,job.jobId,pending);
    expect(pending).not.toHaveBeenCalled();
    now += 1;
    await expect(reconcileLangdockVideo(store,owner,job.jobId,async () => ({
      jobId:"wrong",state:"failed",
    }))).rejects.toThrow("status ID mismatch");
    const delivery = {artifact:{url:"/api/artifacts/tenant-a/synthetic/video.mp4",mediaType:"video/mp4",
      bytes:100,sha256:"a".repeat(64)},verified:true,retained:true,finalized:true};
    now += 30_000;
    await expect(reconcileLangdockVideo(store,owner,job.jobId,async jobId => ({
      jobId,state:"completed",delivery:{...delivery,verified:false},
    }))).rejects.toThrow("no verified owner artifact");
    now += 30_000;
    const completed = await reconcileLangdockVideo(store,owner,job.jobId,async jobId => ({
      jobId,state:"completed",delivery,
    }));
    expect(completed).toMatchObject({status:"completed",workerJobId:"fixture-job",artifact:delivery.artifact});
    expect(serializeMediaJob(completed!)).toMatchObject({
      terminal:true, artifact:{url:delivery.artifact.url, verified:true},
    });
    expect(store.findForOwner(owner,{traceId:"video-pilot"})).toHaveLength(1);
    expect(store.findForOwner(other,{traceId:"video-pilot"})).toEqual([]);
  } finally {
    clock.mockRestore();
    store.close();
    rmSync(directory,{recursive:true,force:true});
  }
});
