/** Initializer for explicitly new, isolated SQLite files; no automatic migration. */
export const APPLICATION_ID = 0x4f524241;
export const SCHEMA_VERSION = 1;
export const SCHEMA = `
CREATE TABLE projects (
 tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL,
 PRIMARY KEY (tenant_id,user_id,project_id)
) STRICT;
CREATE TABLE records (
 tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL,
 record_id TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
 body TEXT NOT NULL CHECK(json_valid(body)) CHECK(json_extract(body,'$.schemaVersion') IS 1),
 PRIMARY KEY(tenant_id,user_id,record_id),
 FOREIGN KEY(tenant_id,user_id,project_id) REFERENCES projects(tenant_id,user_id,project_id),
 CHECK(json_extract(body,'$.tenantId') IS tenant_id),
 CHECK(json_extract(body,'$.userId') IS user_id),
 CHECK(json_extract(body,'$.id') IS record_id),
 CHECK(json_extract(body,'$.kind') IS kind),
 CHECK(json_extract(body,'$.version') IS version),
 CHECK(CASE kind WHEN 'project' THEN json_extract(body,'$.id')
 WHEN 'approval' THEN json_extract(body,'$.binding.projectId') ELSE json_extract(body,'$.projectId') END IS project_id)
) STRICT;
CREATE INDEX records_project ON records(tenant_id,user_id,project_id);
CREATE UNIQUE INDEX artifact_storage_owner ON records(tenant_id,user_id,json_extract(body,'$.storageKey')) WHERE kind='artifact';
CREATE TABLE receipts (
 tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,project_id TEXT NOT NULL,
 command_key TEXT NOT NULL,request_sha256 TEXT NOT NULL,payload_sha256 TEXT NOT NULL,
 receipt_id TEXT NOT NULL,operation TEXT NOT NULL,outcome TEXT NOT NULL CHECK(json_valid(outcome)),
 PRIMARY KEY(tenant_id,user_id,project_id,command_key),
 FOREIGN KEY(tenant_id,user_id,project_id) REFERENCES projects(tenant_id,user_id,project_id)
) STRICT;
CREATE TABLE audit (
 sequence INTEGER PRIMARY KEY AUTOINCREMENT,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,
 project_id TEXT NOT NULL,operation TEXT NOT NULL,subject_id TEXT NOT NULL,at INTEGER NOT NULL,
 FOREIGN KEY(tenant_id,user_id,project_id) REFERENCES projects(tenant_id,user_id,project_id)
) STRICT;
CREATE TABLE dispatch_intents (
 id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,project_id TEXT NOT NULL,
 execution_id TEXT NOT NULL,binding TEXT NOT NULL CHECK(json_valid(binding)),
 status TEXT NOT NULL CHECK(status IN ('pending','claimed','submitted','unknown')),
 lease_token TEXT,lease_owner TEXT,lease_until INTEGER,provider_job_id TEXT,
 CHECK(json_extract(binding,'$.tenantId') IS tenant_id),
 CHECK(json_extract(binding,'$.userId') IS user_id),
 CHECK(json_extract(binding,'$.projectId') IS project_id),
 CHECK(json_extract(binding,'$.executionId') IS execution_id),
 UNIQUE(tenant_id,user_id,execution_id),
 FOREIGN KEY(tenant_id,user_id,project_id) REFERENCES projects(tenant_id,user_id,project_id),
 FOREIGN KEY(tenant_id,user_id,execution_id) REFERENCES records(tenant_id,user_id,record_id)
) STRICT;
`;
