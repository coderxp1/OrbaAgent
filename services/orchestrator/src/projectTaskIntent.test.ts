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

it("treats a website brief that asks for a generated video as project work, not a standalone render", () => {
  // Staging, 2026-12-08: this exact shape of brief was hijacked by
  // the chat route's one-render video pilot and refused outright.
  // The route's pilot gate now defers to projectTaskIntent, so this
  // classification is the contract that keeps website builds on the
  // project path.
  const brief: ChatMessage[] = [{role: "user", content: "Create a new project: a premium one-page website for a surf school called Northbreak. The hero must be led by a short original generated VIDEO of surfers riding ocean waves at golden hour — generate it with the project video tool and use it as the hero background video."}];
  expect(projectTaskIntent(brief, true)).toBe("execute");
  expect(projectTaskIntent(brief, false)).toBe("execute");
  // A plain video request is not project work.
  expect(projectTaskIntent([{role: "user", content: "Generate a video of a cat surfing."}], true)).toBeUndefined();
  expect(projectTaskIntent([{role: "user", content: "Make a video about our product launch."}], true)).toBeUndefined();
});
