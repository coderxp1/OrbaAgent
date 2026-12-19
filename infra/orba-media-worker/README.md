# Orba GPU media worker (coder.worker.gpu, 127.0.0.1:8300)

Contract-compatible replacement for the dead `infra/orbaagent-gpu` worker (old host 45.84.65.76).
Same endpoints the agent-runtime media tools call (`/health`, `/api/generate/image`, `/api/generate/video`,
`/api/jobs/reset|cancel`), plus image `mode=edit|upscale4k`, `source_version_id`, lineage and
`/api/image/versions/{id}/history`.

* image: Orba image service (`orba-image-api`, Qwen-Image 2512 / Qwen-Image-Edit 2511, real 4K upscale, TripoSG 3D).
* video: production video ComfyUI (8188) under a `kind=video` GPU-coordinator lease. Presets in `presets.json`:
  `wan2.2-t2v-14b` (default, Apache-2.0, 16 fps, T2V + I2V via lightx2v 4-step or 20-step base) and
  `ltx-2.3-22b-distilled` (LTX-2 Community License, 24 fps, generated audio).
* delivery: artifacts are ingested into production via `MEDIA_INGEST_URL` + `/etc/orba-media-worker/ingest.token`
  (production `ORBA_INTERNAL_INGEST_TOKEN`); the tools verify the bytes in `ORBA_UPLOAD_DIR` afterwards.
* crash handling: in-flight lease recorded in `/var/lib/orba-media-worker/inflight.json`; on restart the lease is
  released and the ComfyUI prompt interrupted. One job at a time; contention answers `503 {"status":"BUSY"}`.

Runtime files on the host: `/opt/orba-media-worker/`, env `/etc/orba-media-worker/worker.env`, tokens (0640, group orba-image),
unit `orba-media-worker.service` (user orba-image, enabled). Loopback only; production reaches it through a reverse SSH tunnel.
