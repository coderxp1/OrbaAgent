import {describe,it,expect} from "vitest";
import {BlobWriter,BlobReader,ZipWriter} from "@zip.js/zip.js";
import {prepareImport,inspectZip} from "./project-import-client";

describe("project import files",()=>{
  it("reviews real ZIP contents, strips secrets and produces a reproducible resumable archive",async()=>{
    const zip=new ZipWriter(new BlobWriter(),{useWebWorkers:false});
    for(const [path,value] of [["src/page.ts","export default 1"],[".env","SECRET=test"],["src/example.txt","-----BEGIN PRIVATE KEY-----"]]){
      await zip.add(path!,new BlobReader(new Blob([value!])));
    }
    const input=new File([await zip.close()],"project.zip");
    const signal=new AbortController().signal;
    const run=async()=>prepareImport(await inspectZip(input,1e6,signal),1e6,signal);
    const a=await run(), b=await run();
    expect(b.digest).toBe(a.digest);
    expect(a.ends).toEqual([a.archive.size]);
    expect(a.excluded.map(e=>e.path).sort()).toEqual([".env","src/example.txt"]);
  });
});
