# Cinematic pipeline - design note (paper only)

Status: **design, not implementation.** No video model is downloaded, no GPU allocation changes,
no new GPU service, no MCP bridge change. This note records what the narrated-video milestone
proved, what a "cinematic" (shot-by-shot, character-consistent, dialogue-synced) pipeline needs on
top of it, and which decisions are open. Everything here is subject to the same policy as the
existing providers: rights-cleared inputs only, approval before any provider work, verified
artifacts only, failures never produce "completed" projects.

## 1. What already exists (reusable as-is)

| Capability | Where | Reused by the cinematic pipeline |
| --- | --- | --- |
| Durable project / task / execution / approval / artifact records, tenant-scoped SQLite store | `packages/shared` contracts, `sqliteStore.ts` | Yes - unchanged |
| Approval binding (tool, action, target, request digest, policy version) and one-dispatch-per-approval | `videoWorkflow.ts`, `voiceWorkflow.ts` | Yes - one approval per provider leg |
| Quarantine -> re-read -> attest -> verified artifact ingest with locator | `moneyPrinterProvider.ts` `ingestVerifiedFile` | Yes - every shot, every mix |
| Multi-speaker dialogue with exact timeline sidecar (`dialogue.json`) | `orbaVoiceProvider.ts` | Yes - the master clock of a scene |
| Local compose: fixed-argv ffmpeg, duration contract, SRT from timeline, music ducking, bounded retry, input re-hash | `narratedVideoProvider.ts` | Yes - generalised from "one bed" to "N shots" |
| Rights manifest (footage, narration/music, fonts, voices with hashes) | `mpt-rights/RIGHTS.json`, `build_rights_manifest.py` | Yes - gains `characters` and `shots` sections |

## 2. Target shape of a cinematic project

```
project cinematic-<uuid>
  t1 script         -> validated scene script: characters, shots, dialogue lines per shot   (no provider)
  t2 dialogue       -> Orba Voice, approval a1, verified dialogue.wav + timeline              (exists)
  t3 shots[1..N]    -> one task per shot: still/clip from an approved visual provider, a2..aN+1
  t4 assembly       -> local compose: shots cut to the timeline, dialogue, subtitles, music    (generalised compose)
```

Rules carried over unchanged: the project is `completed` only when every required task has
verified evidence; a shot that fails stays `failed` and the assembly task reports `not_ready`;
nothing is resubmitted automatically; retries are bounded and create new execution ids.

### 2.1 The dialogue timeline is the master clock

The narrated milestone showed that deriving everything from the verified dialogue timeline
(`startSeconds`/`endSeconds` per line) is robust: subtitles match speech exactly, duration is a
contract (`end + tail`), and the probe rejects any output that drifts. The cinematic pipeline keeps
this: **shot boundaries are expressed in timeline terms** (`shot k covers lines i..j` plus optional
lead-in/lead-out), so shot lengths are known *before* any visual is generated, and every generated
shot is requested at exactly that length (or longer, then trimmed; never shorter).

### 2.2 Shot sources, in order of readiness

1. **Cleared footage bed per shot (available today).** Same MPT path as the narrated flow, one
   render per shot with a shot-specific footage subset from the manifest. Zero new dependencies.
2. **Stills + motion (available with existing SDXL capture, no new model).** Generate one approved
   still per shot with the existing image tool, then animate locally in ffmpeg (`zoompan`, crop
   pans, cross-fades). Gives character framing control without a video model. Needs an
   `images` entry type in the manifest (the still becomes a verified artifact and is referenced by
   artifact id, not path).
3. **Image-to-video model (future, NOT in scope now).** Would plug in as another provider with the
   same contract (approval, single dispatch, receipt, verified MP4). Candidate selection, license
   review and GPU budget are separate decisions; nothing here depends on a specific model.

### 2.3 Character consistency without a video model

- `RIGHTS.json` gets a `characters` section: `characterId`, display name, voiceId (must exist in
  `voices`), optional approved reference still (artifact id + sha256), a prompt fragment and
  negative fragment, and the rights line (synthetic character; no real person).
- A shot's visual request may only reference `characterId`s from the manifest; the provider
  adapter expands them to the approved prompt fragments. User text never reaches the prompt
  unfiltered (same posture as subject/script validation today).
- Speaker/character mapping is validated at script time: every dialogue speaker must map to a
  character that appears in the shot that covers its lines (prevents "voice without a face").

### 2.4 Assembly (generalised compose)

Extends `buildFfmpegArgs` from one bed to N inputs:

- inputs: N verified shot files (`-i` each, each re-hashed), dialogue WAV, optional music;
- filter graph: per shot `trim`/`setpts` to its timeline window, `scale`/`pad` to the project
  aspect, optional `fade` in/out of 0.2-0.4 s, `concat=n=N:v=1:a=0`, then the existing subtitle
  and audio chain (apad to `end + tail`, music `volume`+`afade`, `amix`);
- contract: output duration = `end + tail` (tolerance 0.35 s, as now); any shot shorter than its
  window is a hard error at planning time, never silently padded with black;
- the SRT is still derived from the timeline; a per-shot "shot card" JSON sidecar records which
  verified artifact filled which window (provenance for the final file).

Complexity stays in one process, no new service: the narrated run composed 12 s of 1080x1920 in
under 10 s on CPU; a 60-90 s scene with 8-12 shots is expected to take under a minute.

## 3. Policy and safety decisions already made (apply unchanged)

- Approval gates per provider leg; the assembly step is local and needs no approval of its own
  because its inputs are all approved + verified artifacts and its spec is bound by digest at
  project creation (same as `composeSpecSha256` today).
- Secrets only in client objects; no provider key in records, logs or request files.
- Tenant isolation at the store, the request roots and the upload root (`<uploadRoot>/<tenant>/`).
- Output never served until verified; sidecars (SRT, shot cards, timelines) never served.
- GPL tooling (ffmpeg static build, espeak-ng in-process for Kokoro) is acceptable in-house;
  redistribution needs the decision recorded in `LICENSES-AND-PROVENANCE.md` 4 / 4a.

## 4. Open decisions (need an owner answer, nothing started)

1. Visual source for v1 of cinematic: (1) footage beds per shot, (2) stills + ffmpeg motion, or
   both. Recommendation: ship (1)+(2) first; they need no new model and exercise the full shot
   contract.
2. Whether an image-to-video model is wanted at all for the first commercial offer, and under which
   license/GPU budget. Until then, no download.
3. Character reference stills: generated by the existing SDXL tool (then approved and hashed) or
   supplied by the operator as cleared assets.
4. Lip-sync: out of scope; subtitles + shot framing (speaker in frame) is the v1 approach.
5. Human review of a narrated video in the browser before the cinematic work starts, to fix pacing,
   subtitle size and music level defaults from real viewing rather than from probes.

## 5. Effort sketch (engineering estimate, not a commitment)

| Step | Depends on | Size |
| --- | --- | --- |
| Manifest `characters` + `shots` schema, validation, tests | nothing | S |
| Script task (`t1`) and N-shot project creation | schema | M |
| Per-shot MPT bed render (reuse video leg with footage subset) | existing adapter | S |
| Still-per-shot via existing image tool + verified artifact reference | image tool receipts | M |
| Generalised compose (N inputs, concat, shot cards) + tests + real-ffmpeg case | narrated compose | M |
| Web: form, per-shot approvals, assembly status | existing Projects UI | M |
| Controlled live E2E with cleared assets | all above | S |
