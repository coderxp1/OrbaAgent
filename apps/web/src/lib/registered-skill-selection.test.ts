import { expect, it } from "vitest";
import { selectRegisteredSkills, type SkillMetadata } from "./registered-skill-selection";
const fashion: SkillMetadata = {id:"1",name:"premium-fashion-design",description:"Editorial fashion art direction for apparel, with expressive typography",version:1,ownership:"personal"};
it("selects fashion by task, respects explicit requests and cannot select a missing skill", () => {
  const request = "Build a website for a fashion brand.";
  expect(selectRegisteredSkills(request,[fashion])).toEqual([fashion]);
  expect(selectRegisteredSkills(request,[])).toEqual([]);
  expect(selectRegisteredSkills("Build a pet website.",[fashion])).toEqual([]);
  expect(selectRegisteredSkills("Apply $premium-fashion-design to this site.",[fashion])).toEqual([fashion]);
  expect(selectRegisteredSkills("Use $other-skill for this fashion website.",[fashion])).toEqual([]);
});
