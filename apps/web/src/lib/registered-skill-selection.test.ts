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

it("keeps relevant system skills stable when a personal skill is enabled", () => {
  const unrelated = {...fashion,id:"2",name:"backend-engineering",description:"Backend engineering for API contracts, database migrations, service reliability and integration.",ownership:"system" as const};
  const relevant = {...unrelated,id:"3",name:"professional-frontend",description:"Frontend landing pages, responsive websites, component design and accessibility."};
  const prompt = "Build a responsive website for an independent fashion label and use accessible navigation.";
  const automatic = selectRegisteredSkills(prompt,[unrelated,relevant]);
  expect(automatic).toEqual([]);
  const browser = {...unrelated,id:"4",name:"browser-testing",description:"Browser testing and responsive regression on desktop and mobile."};
  const devicePrompt = prompt+" Test on desktop and mobile.";
  expect(selectRegisteredSkills(devicePrompt,[unrelated,relevant,browser])).toEqual([browser]);
  expect(selectRegisteredSkills(devicePrompt,[unrelated,relevant,browser,fashion])).toEqual([fashion,browser]);
});
