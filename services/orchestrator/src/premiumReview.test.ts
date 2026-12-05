import {expect,it} from "vitest";
import {explicitlyRequiresPremiumReview} from "./projectTaskIntent.js";

it("keeps the premium requirement across edits and applies it only to user website briefs",()=>{
  expect(explicitlyRequiresPremiumReview([
    {role:"user",content:"Build a premium website for a design studio."},
    {role:"assistant",content:"What should it be called?"},
    {role:"user",content:"Stillwater Field Studio."},
  ])).toBe(true);
  expect(explicitlyRequiresPremiumReview([{role:"user",content:"Build a website."}])).toBe(false);
  expect(explicitlyRequiresPremiumReview([{role:"assistant",content:"A premium website."}])).toBe(false);
});
