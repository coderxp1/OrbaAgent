# HeyGen MCP Phase 2 - staged, disabled

This is a source snapshot of `/opt/orba-heygen-connector/phase2` on the GPU host.
It is not a production deployment. No HeyGen key or private policy is included.
The server imports the existing Phase 1 credential loader at its installed path;
copying this directory alone is not a complete portable installation.

## Components
- `server.py`: eight strictly scoped stdio MCP tools; version 0.2.0.
- `tools.schemas.json`: published input schemas.
- `test_server.py`: 23 offline unit/security tests with fake provider operations.
- `live_probe.py`: actual MCP child-process, non-billable provider acceptance.
- `run-mcp.sh`: fixed operator entry point, referencing disabled private policy.
- `e2e_authorized.py`: NOT RUN; requires separate exact billable authorization.

Run offline tests on the provisioned host with `python3 -B -m unittest test_server -v`
from this directory. Live acceptance must run in a separate hardened transient
systemd unit with LoadCredential entries for heygen_api_key and heygen_policy,
DynamicUser and a private StateDirectory. Never run a paid test as acceptance.

## Hub integration
`services/agent-runtime/src/mcp/hub/heygen.ts` reuses the native Hub and stdio
transport. `https://api.heygen.com` is a logical provider identity, NOT an HTTP
MCP endpoint. An operator-owned config binds an absolute launcher command to one
personal tenant/user/agent profile; it must not contain the API key. The web
feature flag ORBA_HEYGEN_MCP_ENABLED is off unless exactly true. No flag or
customer connection was enabled. No public listener/production transport was
provisioned. Existing bridge and GPU services must not be restarted for this work.

The Hub additionally rejects generation until the Projects exact-approval binding
exists. The server independently requires a trusted policy grant bound to the
canonical request digest, current user and expiry, and records a unique claim
before a provider POST. Ambiguous submissions are never retried automatically.

## Release gates
Independent human/security review; trusted production launch permissions;
Projects approval consumption and artifact importer; separately authorized paid
end-to-end test; real MP4 retrieval, media validation and visual inspection;
retention/rotation and unknown-job reconciliation procedures. Current retrieval
checks only size, header and hash before quarantine; it does not prove playable
or visually correct media. No operational video-generation claim is made.

## Rollback
Keep the feature flag and private policy disabled. Revert only the Phase 2 commit
when safe; do not reset unrelated working-tree changes. Preserve private audit
state for reconciliation. Do not delete the Phase 1 connector or credential, and
do not restart the existing bridge, broker or six service dependencies.
