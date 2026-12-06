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
