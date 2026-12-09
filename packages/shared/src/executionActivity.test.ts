import {expect,it} from "vitest";
import {executionActivity,normalizeToolName,ToolCallSchema} from "./index.js";

it("normalizes provider-namespaced tool names to the canonical tool",()=>{
  expect(normalizeToolName("project_run_command")).toBe("project_run_command");
  expect(normalizeToolName("orba-execution-engine__project_read_file")).toBe("project_read_file");
  expect(normalizeToolName("tools/project_list_files")).toBe("project_list_files");
  expect(normalizeToolName("some_unknown_tool")).toBe("some_unknown_tool");
  expect(executionActivity({id:"5",name:"orba-execution-engine__project_read_file",arguments:{path:"countdown.py"}})).toEqual({category:"read"});
});

it("carries trusted activity metadata without exposing command text or paths in the label",()=>{
  const write={id:"1",name:"project_write_file",arguments:{path:"private/nested/index.html",content:"private source"}};
  const activity=executionActivity(write,undefined,true);
  expect(activity).toEqual({category:"edit",subject:"website"});
  expect(ToolCallSchema.parse({...write,activity}).activity).toEqual(activity);
  expect(executionActivity({id:"2",name:"project_run_command",arguments:{argv:["/usr/bin/orba-node","-e","private"]}})).toEqual({category:"operations"});
  expect(executionActivity({id:"3",name:"project_run_command",arguments:{argv:["pnpm","run","build"]}})).toEqual({category:"build"});
  expect(executionActivity({id:"4",name:"media_image_generate",arguments:{}})).toEqual({category:"image"});
});
