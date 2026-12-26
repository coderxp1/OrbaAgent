import {it,expect} from "vitest";
import {museBuildFiles} from "./muse-build";
const bytes = (s:string) => new TextEncoder().encode(s);
it("keeps source private and preserves the snapshot for revalidation",()=>{
  const files = new Map([["package.json",bytes('{"devDependencies":{"vite":"5"}}')],["index.html",bytes("source")],["dist/index.html",bytes("built")],["dist/assets/a.js",bytes("bundle")]]);
  expect(museBuildFiles(files,false)).toBe(files);
  expect([...museBuildFiles(files,true).keys()]).toEqual(["index.html","assets/a.js"]);
  expect(files.size).toBe(4);
  files.set("dist/../secret",bytes("no"));
  expect(()=>museBuildFiles(files,true)).toThrow("Unsafe");
  files.delete("dist/index.html");
  expect(()=>museBuildFiles(files,true)).toThrow("Missing");
});
