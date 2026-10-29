# Proposal: smallest reversible change to enable the MoneyPrinterTurbo HTTP API (NOT executed)

Status: **Option 1 approved and executed 2026-10-29 16:20 local.** Backup `config.toml.bak` (SHA-256 `28a6e1c4...`), exactly one config line changed, API started as `orba-ai` under setsid/nohup (pid file `/home/orba-ai/orba-phase2/mpt-live/mpt-api.pid`), loopback-only bind and 401/200 behaviour verified, controlled live test passed (see `assessment.json` -> `live_api_activation`, `live_api_controlled_test`). Rollback text: `/home/orba-ai/orba-phase2/mpt-live/ROLLBACK.txt`. Note: the `secrets/` and `runtime/` directories under orba-phase2 are root-owned (mode 000) and inaccessible to the gateway, so the key/pid/log live under `mpt-live/` (0700).

## What would run

```
cd /home/orba-ai/moneyprinterturbo
nohup venv/bin/python main.py > /home/orba-ai/orba-phase2/mpt-api.log 2>&1 &
echo $! > /home/orba-ai/orba-phase2/mpt-api.pid
```

- Runs as user `orba-ai`, foreground process under nohup. No systemd unit, no Compose, no
  firewall or proxy change, no port exposure.
- `main.py` starts uvicorn with the already-configured bind `127.0.0.1:8080` (`[app] listen_host`
  / `listen_port` in `config.toml`). Only loopback can reach it. The WebUI (8501) stays down.
- Health check after start: `curl -fsS http://127.0.0.1:8080/docs >/dev/null` and
  `curl -fsS 'http://127.0.0.1:8080/api/v1/tasks?page=1&page_size=1'`.

## Authentication

The installed `config.toml` has `app.api_key = ""`, so the API would be **unauthenticated on
loopback**. Two options, pick one:

1. (Preferred) Add one line to `config.toml` before starting: `api_key = "<generated 32+ byte
   secret>"` under `[app]`. The adapter sends it as `x-api-key`. This is a one-line, reversible
   config edit of the installation (file is gitignored; a `.bak` copy is taken first).
2. Start without a key and run the adapter with `allowUnauthenticatedLoopback: true`, which it
   permits only for `127.0.0.1`/`localhost`/`::1` base URLs. Any process on the host could then
   submit renders; acceptable only for a short verification window.

The secret is stored on the Orba side via the normal credential path, never in URLs or logs
(`MoneyPrinterClient` strips it from serialization and never puts it in query strings).

## Rollback

```
kill "$(cat /home/orba-ai/orba-phase2/mpt-api.pid)"; rm -f /home/orba-ai/orba-phase2/mpt-api.pid
# if option 1 was used:
cp /home/orba-ai/moneyprinterturbo/config.toml.bak /home/orba-ai/moneyprinterturbo/config.toml
```

Returns the host to exactly the current state (API down, config as today).

## What stays unchanged

No model/binary downloads, no GPU allocation (MPT renders are CPU ffmpeg in this configuration),
no Redis (task state remains in-memory and is lost on API restart; the adapter already handles
this by exact-identity recovery via `script.json` and otherwise keeps the execution `unknown`),
no publishing (Upload-Post auto-upload verified disabled), SDXL/MCP bridge/PR #10 held files untouched.

## After approval, the first live steps would be

1. Start as above; confirm loopback-only via `ss -ltnp | grep 8080` (expect `127.0.0.1:8080`).
2. Run the adapter integration against the real server with the rights manifest from
   `rights/` and a manifest-listed voice (currently none is cleared, so the first live API
   render would be a verification-only render, not customer-facing).
3. Verify: one `POST /api/v1/videos`, receipt persisted before any poll, restart-safe reconcile,
   bounded download, SHA-256 + `ftyp` check, owner-only retrieval via `/api/artifacts`.
