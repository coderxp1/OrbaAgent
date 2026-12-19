import {expect,it} from "vitest";
import {ProjectSkillWorkflow} from "./projectSkillWorkflow.js";
import {frontendCapabilityInstructions} from "./frontendCapabilities.js";
import type {ToolExecutionResult} from "@orbaagent/shared";

function start() {
  const flow = new ProjectSkillWorkflow({existingProject:false,reviewEnabled:true});
  const observe=(name:string,success=true,metadata?:ToolExecutionResult["metadata"])=>
    flow.observe(name,{name,toolCallId:"tool",success,output:"",metadata});
  observe("project_write_file");
  return {flow,observe};
}

it("publishes the verified build before asking for review and preserves delivery if review fails",()=>{
  const {flow,observe}=start();
  expect(flow.allows("project_publish")).toBe(false);
  observe("project_generate_image",false);
  expect(flow.allows("project_generate_image")).toBe(true);
  observe("project_generate_image",false);
  expect(flow.allows("project_generate_image")).toBe(false);
  expect(flow.allows("project_write_file")).toBe(true);
  expect(flow.allows("project_validate")).toBe(true);
  observe("project_validate",true,{dispatchId:"build-1"});
  expect(flow.nextEvidenceTool).toBe("project_publish");
  observe("project_publish");
  expect(flow.hasDelivered).toBe(true);
  expect(flow.nextEvidenceTool).toBe("project_visual_review");
  observe("project_visual_review",false);
  expect(flow.complete).toBe(true);
  expect(flow.hasDelivered).toBe(true);
});

it("requires a real source change after adverse findings and republishes only after fresh validation",()=>{
  const {flow,observe}=start();
  observe("project_validate",true,{dispatchId:"build-1"});
  observe("project_publish");
  observe("project_visual_review",false,{decision:"revise",dispatchId:"build-1"});
  expect(flow.hasDelivered).toBe(true);
  expect(flow.allows("project_validate")).toBe(false);
  expect(flow.allows("project_write_file")).toBe(true);
  observe("project_write_file");
  expect(flow.allows("project_publish")).toBe(false);
  observe("project_validate",true,{dispatchId:"build-2"});
  expect(flow.nextEvidenceTool).toBe("project_publish");
});

const reviewEvidence = (dispatchId: string, technicalFindings: string[]) => ({
  decision: technicalFindings.length ? "revise" : "accepted",
  dispatchId,
  upstreamModel: "mistralai/Mistral-Small-24B-Instruct",
  viewportWidths: [390, 768, 1440],
  technicalFindings,
});

it("revises a technically failing build inside the same run and completes after a clean re-review",()=>{
  const {flow,observe}=start();
  observe("project_validate",true,{dispatchId:"build-1"});
  expect(flow.nextEvidenceTool).toBe("project_publish");
  observe("project_publish");
  expect(flow.nextEvidenceTool).toBe("project_visual_review");
  observe("project_visual_review",false,reviewEvidence("build-1",
    ["JavaScript page errors at 390px: ReferenceError: startCheckout is not defined"]));
  // The technical failure reopens authoring inside this run: no new user
  // message is needed, and nothing else may proceed until a real change.
  expect(flow.complete).toBe(false);
  expect(flow.allows("project_write_file")).toBe(true);
  expect(flow.allows("project_validate")).toBe(false);
  expect(flow.allows("project_publish")).toBe(false);
  observe("project_write_file");
  observe("project_validate",true,{dispatchId:"build-2"});
  expect(flow.nextEvidenceTool).toBe("project_publish");
  observe("project_publish");
  observe("project_visual_review",true,reviewEvidence("build-2",[]));
  expect(flow.complete).toBe(true);
  expect(flow.hasDelivered).toBe(true);
});

it("never blocks a technically clean build on a subjective-only review verdict",()=>{
  const {flow,observe}=start();
  observe("project_validate",true,{dispatchId:"build-1"});
  observe("project_publish");
  // The review ran, the page is technically clean, and the subjective
  // criteria failed: the build stands as published and the run completes.
  observe("project_visual_review",true,reviewEvidence("build-1",[]));
  expect(flow.complete).toBe(true);
  expect(flow.hasDelivered).toBe(true);
  expect(flow.allows("project_write_file")).toBe(false);
});

it("treats a revise verdict with an explicitly empty technical list as subjective-only",()=>{
  const {flow,observe}=start();
  observe("project_validate",true,{dispatchId:"build-1"});
  observe("project_publish");
  observe("project_visual_review",false,{decision:"revise",dispatchId:"build-1",technicalFindings:[]});
  expect(flow.complete).toBe(true);
  expect(flow.hasDelivered).toBe(true);
});

it("stops demanding revisions after two automatic technical revision rounds",()=>{
  const {flow,observe}=start();
  const technical = ["Failed requests at 1440px: http://127.0.0.1/assets/hero.webp (HTTP 404)"];
  observe("project_validate",true,{dispatchId:"build-1"});
  observe("project_publish");
  for (const build of ["build-2","build-3"]) {
    const previous = build === "build-2" ? "build-1" : "build-2";
    observe("project_visual_review",false,reviewEvidence(previous,technical));
    expect(flow.complete).toBe(false);
    expect(flow.allows("project_write_file")).toBe(true);
    observe("project_write_file");
    observe("project_validate",true,{dispatchId:build});
    observe("project_publish");
  }
  // Third technical verdict: both rounds are spent, so the run ends with
  // the delivery standing instead of demanding another correction.
  observe("project_visual_review",false,reviewEvidence("build-3",technical));
  expect(flow.complete).toBe(true);
  expect(flow.hasDelivered).toBe(true);
  expect(flow.allows("project_write_file")).toBe(false);
});

it("lets an edit inspect HTML, styles, and scripts before writing",()=>{
  const flow = new ProjectSkillWorkflow({existingProject:true,reviewEnabled:true});
  for (let index=0; index<3; index++) {
    expect(flow.allows("project_read_file")).toBe(true);
    flow.observe("project_read_file",{name:"project_read_file",toolCallId:"read",success:true,output:"source"});
  }
  expect(flow.allows("project_read_file")).toBe(false);
  expect(flow.allows("project_write_file")).toBe(true);
  expect(flow.allows("project_publish")).toBe(false);
});

it("exposes only the frontend capabilities actually available to the project",()=>{
  const brief = frontendCapabilityInstructions(["project_validate","project_generate_image"]);
  expect(brief).toContain("Static HTML, CSS and JavaScript [available]");
  expect(brief).toContain("Orba Image Generation [available]");
  expect(brief).toContain("Next.js [unavailable]");
  expect(brief).toContain("Playwright [unavailable]");
});

it("admits one advisory specialist attempt and publishes an existing validated site without a rewrite", () => {
  const flow = new ProjectSkillWorkflow({existingProject:true,reviewEnabled:false});
  const observe = (name: string, success: boolean) => flow.observe(name,{name,toolCallId:"proposal",success,output:""});
  expect(flow.allows("project_specialist_proposal")).toBe(true);
  observe("project_specialist_proposal",false);
  expect(flow.allows("project_specialist_proposal")).toBe(false);
  expect(flow.allows("project_validate")).toBe(true);
  observe("project_validate",true);
  expect(flow.nextEvidenceTool).toBe("project_publish");
  expect(flow.allows("project_write_file")).toBe(false);
  observe("project_publish",true);
  expect(flow.complete).toBe(true);
});

it("redirects chat video generation to the project video tool", () => {
  const workflow = new ProjectSkillWorkflow({existingProject: false, reviewEnabled: false});
  expect(workflow.allows("media_video_generate")).toBe(false);
  expect(workflow.gateMessage("media_video_generate")).toContain("project_generate_video");
});
