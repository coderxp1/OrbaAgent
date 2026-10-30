# MoneyPrinterTurbo API: process-supervision proposal

Status: **APPROVED IN PRINCIPLE (2026-10-29) - AWAITING ROOT EXECUTION.** The unit file and an
operator install/verify script are staged at `/home/orba-ai/orba-phase2/mpt-live/systemd/`
(`orba-mpt-api.service`, `install-and-verify.sh`; unit passes `systemd-analyze verify`). The agent
sandbox cannot install it (`/etc` read-only, sudo blocked, polkit needs interactive auth), so the
nohup instance remains the running process until the operator runs the script as root.

Date: 2026-10-29. Author: Orba agent. Scope: the already-approved MPT API (Option 1 of
`SERVICE-CHANGE-PROPOSAL.md`, executed 2026-10-29 16:20).

## 1. Problem

The MPT API currently runs as `orba-ai` via `setsid nohup venv/bin/python main.py`
(pid file `/home/orba-ai/orba-phase2/mpt-live/mpt-api.pid`, log `mpt-live/mpt-api.log`).
It is bound to `127.0.0.1:8080` only and protected by the 64-char `api_key`. It has **no
supervisor**: a crash, an OOM kill, or a host reboot leaves it down until someone notices.
The user-facing video workflow degrades safely in that case (requests still persist, `sync`
returns 503 `VIDEO_UNAVAILABLE`/provider errors, nothing is lost or resubmitted), but no video
can be rendered until the process is restarted by hand.

## 2. Constraints observed from the development sandbox

- `systemctl --user` is unavailable to `orba-ai` (no user bus, no lingering), and `sudo` is
  blocked (`no new privileges`). Therefore a **user unit is not an option**; only a **system
  unit installed by root** is viable. The agent cannot and will not do this itself.
- Existing house style exists: `/etc/systemd/system/orba-ollama.service` (Type=exec, User/Group
  `orba-ai`, `Restart=on-failure`, `RestartSec=5`, `UMask=0077`). The proposal mirrors it.
- `orba-phase2/secrets` and `orba-phase2/runtime` are root-owned mode 000 from the sandbox's
  perspective; the live key therefore stays at
  `/home/orba-ai/orba-phase2/mpt-live/secrets/mpt-api-key` (0600, `orba-ai`). The unit does
  **not** need the key at all: MPT reads it from `config.toml` line 9.

## 3. Proposed change (minimal)

One new file, no edits to anything else:

`/etc/systemd/system/orba-mpt-api.service`

```ini
[Unit]
Description=Orba MoneyPrinterTurbo API (loopback only)
After=network-online.target
Wants=network-online.target
# Refuse to start without the activated config (presence check only; it does not
# validate content - the bind address and key live in config.toml, see section 3 notes).
ConditionPathExists=/home/orba-ai/moneyprinterturbo/config.toml
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=exec
User=orba-ai
Group=orba-ai
WorkingDirectory=/home/orba-ai/moneyprinterturbo
Environment=HOME=/home/orba-ai
ExecStart=/home/orba-ai/moneyprinterturbo/venv/bin/python main.py
Restart=on-failure
RestartSec=5
TimeoutStopSec=30
UMask=0077
# Hardening (same user as today; these only remove capabilities the process never needed)
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full
ProtectHome=read-only
ReadWritePaths=/home/orba-ai/moneyprinterturbo/storage /home/orba-ai/orba-phase2/mpt-live
# Journald instead of the ad-hoc nohup log
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

Notes on the choices:
- **Bind address is not set by the unit.** It stays whatever `config.toml` says (currently
  loopback). The unit cannot widen exposure.
- **No secret in the unit.** `systemctl show` and `journalctl` never see the key.
- `ProtectHome=read-only` + `ReadWritePaths` keeps writes to MPT's own `storage/` (tasks,
  uploaded rights-cleared materials, music) and to `mpt-live/`. Evidence: since activation
  (16:15) the only paths MPT has written are `storage/{tasks,bgm,local_videos}`; the only
  other modified file is `config.toml` (the approved line-9 edit). If MPT needs another
  writable path at runtime, the first start will fail loudly in the journal and the path can
  be added - that is preferable to guessing.
- `StartLimitBurst=5` in 300 s prevents a crash loop from spinning the GPU/CPU.
- `Restart=on-failure` (not `always`): a clean `systemctl stop` or exit 0 stays stopped.

## 4. Execution plan (for the operator, after approval)

1. Stop the nohup instance: `kill "$(cat /home/orba-ai/orba-phase2/mpt-live/mpt-api.pid)"`;
   confirm 8080 refuses.
2. Install the unit file above (root), `systemctl daemon-reload`.
3. `systemctl start orba-mpt-api.service`; verify:
   - `systemctl status orba-mpt-api` active, `User=orba-ai`;
   - `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/api/v1/tasks` -> **401**;
   - with the key file -> **200**;
   - public IPv4 and `[::1]` on 8080 -> connection refused (unchanged from today);
   - journal shows no permission errors (otherwise extend `ReadWritePaths`, not `ProtectHome`).
4. Only if 3 is green: `systemctl enable orba-mpt-api.service` (survives reboot).
5. Re-run the env-gated live test from the checkout
   (`MPT_LIVE=1 MPT_API_KEY_FILE=... npx vitest run services/agent-runtime/src/durable/moneyPrinterLive.test.ts`)
   to prove the adapter still passes end-to-end under the supervised process.
6. Update `mpt-live/ROLLBACK.txt` and `assessment.json` with the new state.

Estimated operator time: 10 minutes. No package installs, no network changes, no new ports.

## 5. Rollback (complete, two commands)

```
systemctl disable --now orba-mpt-api.service
rm /etc/systemd/system/orba-mpt-api.service && systemctl daemon-reload
```

This returns the host exactly to today's state (API down). Restarting the nohup instance is
documented in `mpt-live/ROLLBACK.txt`. Restoring MPT to its pre-activation config is
`cp config.toml.bak config.toml` (SHA-256 `28a6e1c4...` recorded in the activation report).

## 6. Alternatives considered

| Option | Why not (or when) |
| --- | --- |
| Keep nohup (status quo) | Zero effort, but no restart on crash/reboot; the video workflow is unavailable until manual intervention. Acceptable for the current evaluation phase; not for anything resembling production. |
| `systemctl --user` unit + `loginctl enable-linger orba-ai` | Needs root once anyway (lingering) and the user bus is absent in the sandbox; strictly worse than a system unit with `User=orba-ai`. |
| Cron `@reboot` + watchdog script | Fragile, duplicates what systemd does, no rate limiting, no journal. |
| Container (podman/docker) | Larger change, GPU passthrough and model/font volumes to manage, out of scope for "minimal". |
| Supervising from the Orba web process | Wrong trust direction: the web app would need rights to spawn/restart a host service. Rejected. |

## 7. What this proposal does NOT do

- Does not change `config.toml`, the bind address, the API key, or any publishing flag
  (all publishing stays disabled).
- Does not add TTS, browsers, or any paid/external dependency.
- Does not install a background worker in Orba; progress remains owner-driven via `sync`.
- Does not touch any PR #10 held file or the preserved WIP files.
