import {expect, it} from "vitest";
import {applicationIdentity,identityTurn,inferOnceWithRecovery,InterruptedInference,models,orbaIdentity} from "./orba-operator";
import {inspectRenderedSite} from "./orba-inspection";
it.each(Object.values(models))("binds identity to %s",model=>{
  expect(orbaIdentity(model)).toContain(model);
  expect(applicationIdentity(identityTurn("Hi"),model)).toBe("Hi, I’m Orba.");
  expect(applicationIdentity(identityTurn("Who are you and which provider and exact model ID are serving this reply?"),model)).toContain(model);
});
it("does not suppress ordinary questions or fabricate model names",()=>{
  expect(identityTurn("Hi, can you compare Muse Code with other products?")).toBeUndefined();
  expect(identityTurn("Which model works for editing?")).toBeUndefined();
  expect(()=>orbaIdentity("unknown")).toThrow();
});
it("recovers before dispatch exactly once and only on an interruption",async()=>{
  let attempts=0, calls=0;
  const signal=new AbortController().signal;
  await inferOnceWithRecovery(signal,async()=>{
    if(!attempts++) throw new InterruptedInference();
    return "ready";
  },0).then(()=>calls++);
  expect([attempts,calls]).toEqual([2,1]);
  for(const error of [new Error("policy"),new InterruptedInference()]){
    let count=0;
    await expect(inferOnceWithRecovery(signal,async()=>{ count++;throw error; },0)).rejects.toBe(error);
    expect(count).toBe(error instanceof InterruptedInference?2:1);
  }
});
it("never retries cancellation",async()=>{
  let attempts=0;
  const c=new AbortController();
  await expect(inferOnceWithRecovery(c.signal,async()=>{attempts++;c.abort();throw new InterruptedInference()},0)).rejects.toThrow();
  expect(attempts).toBe(1);
});
it("rejects incomplete or unauthentic browser evidence",()=>{
  expect(()=>inspectRenderedSite([])).toThrow();
  expect(()=>inspectRenderedSite([1440,768,390].map(width=>({width,base64:"aaaa",sha256:"bogus"})))).toThrow();
});
import {classifyFailure} from "./orba-operator";
it("retries known transport interruptions only, with provider boundaries taking precedence",()=>{
  expect(classifyFailure("ECONNRESET")).toBe("interrupted");
  expect(classifyFailure("ECONNRESET usage limit")).toBe("usage-or-capacity");
  expect(classifyFailure("approval denied: network error")).toBe("policy-or-auth");
  expect(classifyFailure("unclassified failure")).toBe("cli-exit");
});
