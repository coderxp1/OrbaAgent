import {expect,it} from "vitest";
import {ProjectSkillWorkflow} from "./projectSkillWorkflow.js";
import {frontendCapabilityInstructions} from "./frontendCapabilities.js";
import type {ToolExecutionResult} from "@orbaagent/shared";

it("requires a real image and same-dispatch review, and invalidates review on an attempted write",()=>{
  const workflow = new ProjectSkillWorkflow({existingProject:false,requireVisualReview:true,requirePhotography:true});
  const result = (name:string,metadata?:ToolExecutionResult["metadata"],success=true) =>
    workflow.observe(name,{name,toolCallId:"tool",success,output:"",metadata});
  expect(workflow.allows("project_write_file")).toBe(true);
  result("project_write_file");
  expect(workflow.allows("project_validate")).toBe(false);
  result("project_generate_image");
  expect(workflow.allows("project_validate")).toBe(true);
  result("project_validate",{dispatchId:"build-1"});
  expect(workflow.nextEvidenceTool).toBe("project_visual_review");
  expect(workflow.allows("project_publish")).toBe(false);
  const review = {decision:"accepted",upstreamModel:"verified-model",viewportWidths:[390,768,1440]};
  result("project_visual_review",{...review,dispatchId:"old-build"});
  expect(workflow.allows("project_publish")).toBe(false);
  result("project_visual_review",{...review,dispatchId:"build-1",viewportWidths:[390,1440]});
  expect(workflow.allows("project_publish")).toBe(false);
  result("project_visual_review",{...review,dispatchId:"build-1"});
  expect(workflow.nextEvidenceTool).toBe("project_publish");
  result("project_write_file",undefined,false);
  expect(workflow.allows("project_publish")).toBe(false);
});

it("describes tool availability without granting missing capabilities",()=>{
  const brief = frontendCapabilityInstructions(["project_validate","project_generate_image"]);
  expect(brief).toContain("Static HTML, CSS and JavaScript [available]");
  expect(brief).toContain("Orba Image Generation [available]");
  expect(brief).toContain("Next.js [unavailable]");
  expect(brief).toContain("Playwright [unavailable]");
});

it("requires a file correction after adverse review findings",()=>{
  const workflow = new ProjectSkillWorkflow({existingProject:false,requireVisualReview:true,requirePhotography:false});
  const observe=(name:string,success=true,metadata?:ToolExecutionResult["metadata"])=>
    workflow.observe(name,{name,toolCallId:"tool",success,output:"",metadata});
  observe("project_write_file");
  observe("project_validate",true,{dispatchId:"build-1"});
  expect(workflow.allows("project_write_file")).toBe(false);
  observe("project_visual_review",false,{decision:"revise",dispatchId:"build-1"});
  expect(workflow.allows("project_publish")).toBe(false);
  expect(workflow.allows("project_validate")).toBe(false);
  expect(workflow.allows("project_write_file")).toBe(true);
  observe("project_write_file");
  expect(workflow.allows("project_validate")).toBe(true);
});
