import {DatabaseSync} from "node:sqlite";
import {expect,it} from "vitest";
import {previewState} from "./preview-state";
it("confines preview writes to the authenticated version and rejects stale writes",()=>{
  const db=new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE worker_projects(id,tenant,owner,conversation);
    CREATE TABLE worker_artifacts(id TEXT PRIMARY KEY,project);
    INSERT INTO worker_projects VALUES ('p','t','o','c');
    INSERT INTO worker_artifacts VALUES ('v','p'),('other','p');`);
  const s={tenant:"t",owner:"o",conversation:"c",version:"v"};
  expect(previewState(db,s,{revision:0,value:"saved"}).revision).toBe(1);
  for(const field of Object.keys(s)) expect(previewState(db,{...s,[field]:"foreign"}).status).toBe(404);
  expect(previewState(db,{...s,version:"other"}).value).toBeNull();
  expect(previewState(db,s,{revision:0,value:"stale"}).status).toBe(409);
  expect(previewState(db,s,{revision:1,value:"é".repeat(9000)}).status).toBe(413);
  expect(previewState(db,s).value).toBe("saved");
  db.close();
});
