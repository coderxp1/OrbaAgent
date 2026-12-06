import {expect,it} from "vitest";
import type {ChatMessage} from "@orbaagent/shared";
import {projectTaskIntent} from "./projectTaskIntent.js";

it("resumes the original landing page after the name clarification",()=>{
  const history:ChatMessage[]=[
    {role:"user",content:"Build me a landing page about pets."},
    {role:"assistant",content:"What kind of pet business?"},
    {role:"user",content:"Let's name the store HappyFeet."},
  ];
  expect(projectTaskIntent(history.slice(0,1),false)).toBe("clarify");
  expect(projectTaskIntent(history,false)).toBe("execute");
  expect(projectTaskIntent([...history.slice(0,2),{role:"user",content:"How does React work?"}],false)).toBeUndefined();
  expect(projectTaskIntent([...history,{role:"user",content:"Change the accent to blue."}],true)).toBe("execute");
  expect(projectTaskIntent([{role:"user",content:"Build an expense dashboard."}],false)).toBe("execute");
  expect(projectTaskIntent([{role:"user",content:"Write a Python script to summarize a CSV."}],false)).toBe("execute");
  expect(projectTaskIntent([{role:"user",content:"Show the source code."}],true)).toBeUndefined();
  const redesign: ChatMessage[] = [{role:"user",content:"Redesign this same site from the ground up. Change the typography, palette, and photography."}];
  expect(projectTaskIntent(redesign,true)).toBe("execute");
  expect(projectTaskIntent(redesign,false)).toBeUndefined();
});
