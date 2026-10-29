# Withdrawn as the intended commercial backend

The user requires video generation for paying Orba customers without a separate commercial framework license fee. WanGP under its reviewed restrictive license is **not the intended backend**. Preserve the research/locks as historical evidence only. Do not build, activate, download weights or run WanGP as this workstream's next step. The independent media workstream now evaluates the existing MoneyPrinterTurbo installation without reinstalling or replacing it. The preflight CLI exits nonzero even when historical resource checks pass.

# Current lock and compatibility status

This update supersedes earlier preparation notes below.

The CUDA-12.8 candidate has **329 resolved Python packages**, each pinned to a target-compatible wheel or exact source archive with SHA-256 in `requirements-cu128.lock` / `python-artifacts.lock.json`. Eight source distributions require final wheel builds. Four exact build-input packages/hashes are in `build-requirements.lock`. CPython 3.11.14 standalone build 20260211, URL and hash are pinned in `python-runtime.lock.json`.

`system-packages.lock.json` pins **307 Ubuntu jammy packages** for declared FFmpeg/ffprobe, graphics/audio and build-tool roots plus Depends/Pre-Depends closure. Six repository indexes were hash-checked against GPG-verified Ubuntu InRelease metadata. This is an input lock over the pinned CUDA image, not an installed/dynamically tested image. No .deb payloads were installed or downloaded for this lock.

Resolution used a private temporary CPython 3.11.14 builder/cache with GPU visibility disabled. Python, source/build metadata and isolated build dependencies were downloaded/prepared there; no host/shared/bridge environment changed. No WanGP runtime, model weights or GPU jobs started. The no-source-build attempt failed on moviepy; broad PyTorch index selection failed on iopath shadowing. Explicit SHA-bound PyTorch wheel URLs resolved that without weakening first-index dependency-confusion protection. Logs are retained.

**Explicit deviation:** upstream Python-3.11 CUDA-13 ONNX nightly is replaced ONLY in the isolated CUDA-12 candidate lock by `onnxruntime-gpu==1.22.0`. The unmodified upstream graph also resolved (327 packages), but is not selected for CUDA 12. This is visible staging proposal code, not an upstream, SDXL or installed-environment change. ONNX requires matching CUDA/cuDNN families: https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html .

**New legal gate:** pinned diffq 0.2.4 includes Attribution-NonCommercial 4.0 International. Obtain legal clearance or review removal/replacement before potentially commercial use; WanGP's own terms do not override third-party restrictions. Exact source/hash/license evidence is in the review package.

**H200:** NVIDIA lists compute capability 9.0 (https://developer.nvidia.com/cuda-gpus). SDPA/cu128 remains a candidate, not hardware proof. A generic CUDA-12 driver-family floor does not prove H200/PTX compatibility; actual driver support/imports are needed (https://docs.nvidia.com/deploy/cuda-compatibility/minor-version-compatibility.html). Read-only nvidia-smi in the isolated development environment could not communicate with a driver: this is NOT a diagnosis of the dedicated GPU server. No driver/service change was attempted. TorchCodec's pinned README supports shared-library FFmpeg majors 4-8; this lock uses Ubuntu FFmpeg 4.4.2, but imports remain unvalidated: https://raw.githubusercontent.com/pytorch/torchcodec/v0.10.0/README.md .

`lock_check.py` checks hashes and declared coverage. Passing is NOT environment acceptance or authorization. Remaining: source-wheel builds, image/SBOM/legal review, offline imports/model closure, actual H200 inventory, bridge non-interference review, and explicit weight/allocation/generation authorization. The GPU server remains Orba-only; CoderXP imposes no constraint. Bridge/dependencies remain untouchable.

## Earlier assessment and isolation contract

# WanGP isolated evaluation - prepared, not provisioned

This directory contains a reviewed proposal and a CPU-only preflight validator. It does not install WanGP, download models, start containers, reserve devices, or run generation. A passing resource check is NOT authorization. No service is added to production Compose.

## Source and legal gate

Reviewed WanGP commit: `97845dc88f43a9827097a18392f2318561d0d43b`.
- Official repository: https://github.com/deepbeepmeep/WanGP
- License: https://github.com/deepbeepmeep/WanGP/blob/97845dc88f43a9827097a18392f2318561d0d43b/LICENSE.txt
- API: https://github.com/deepbeepmeep/WanGP/blob/97845dc88f43a9827097a18392f2318561d0d43b/docs/API.md
- Authentication: https://github.com/deepbeepmeep/WanGP/blob/97845dc88f43a9827097a18392f2318561d0d43b/docs/AUTHENTICATION.md

Current upstream uses WanGP Community License 2.0, not a blanket Apache license. Internal evaluation is permitted by its free-use terms; paid hosted/API/SaaS/embedded availability needs a separate commercial agreement. Model/component licenses remain separate. Obtain legal review before commercial product activation. Preserve required notices and disclose WanGP usage as required by the applicable terms/API guidance.

## Compatibility and initial workload

Candidate: Wan 2.1 T2V 1.3B, model type `t2v_1.3B`, BF16, SDPA, profile 4. A 512x288, 33-frame, 16-fps, 25-step fixed-seed clip is the proposed smoke workload, not a validated output. Keep default model settings from `get_default_settings()` for unspecified fields and reject unreviewed normalization. No LoRA, prompt enhancer, audio, upsampler or reference upload in the initial run.

H200 is a plausible Hopper target, but no live device/driver inventory or measured fit was obtained. Do not assume a Blackwell-only NVFP4 kernel works on H200. Upstream installation guidance and Dockerfile differ (CUDA 13 versus 12.8, Python versions, compiled GPU architecture defaults). Begin with standard SDPA and a separately reviewed dependency lock/image, not the moving upstream installer.

Planning reservations, NOT measurements/minimum hardware claims: 24 GiB free VRAM, 64 GiB available system RAM, 60 GiB free staging disk, one job, ten-minute execution deadline. Upstream Wan2.1 reports 8.19 GB VRAM and approximately four minutes for a five-second 480p clip on RTX 4090; these are not H200/WanGP measurements: https://github.com/Wan-Video/Wan2.1

The complete static inventory for this exact selected workflow is in `asset-manifest.json`: **13 model/tokenizer files, 17,679,363,998 bytes**. All have exact SHA-256 and byte size bound to the pinned model revision. Nine hashes were obtained from tiny Git LFS pointers (including tokenizer binaries/large JSON); four small tokenizer JSON files were hashed after verifying their Git blob ID. No model weights or tokenizer binary payloads were downloaded.

The three primary weights are 14,741,953,442 bytes. The four UMT5 tokenizer files are required. The unmodified `query_model_files()` also eagerly requests CLIP plus its four tokenizer files and the upscaler VAE: those six files are included even though this T2V workload does not use CLIP conditioning or upscaling. Omitting them from an offline unmodified loader is unsafe. Select BF16 only; do not prefetch the alternative int8 encoder.

Preview is explicitly `generation_preview=rgb`: pinned `wgp.py` only calls `prepare_decoder()` for the two TinyVAE preview modes. No separate preview weights are required for RGB. LoRA, Deepy/prompt enhancement, audio, preprocessing, interpolation and spatial postprocessing are disabled; their optional inventories are excluded. Other model families are excluded. Sources: `models/wan/wan_handler.py::query_model_files`, `wgp.py::download_models` and its preview branch, and `shared/utils/optional_assets.py` at the pinned upstream commit.

This closes the **static selected-workflow model inventory**, not the full executable image or dynamic import/download proof. FFmpeg/ffprobe, Python/system dependencies, wheels, bundled code, caches and outputs are additional. `environment-plan.json` pins source, exact primary runtime versions and a registry-verified Linux/amd64 CUDA base-image digest. No image layers were downloaded. A complete reviewed transitive dependency/system-binary hash lock, SBOM and final built image digest remain acceptance gates. The upstream nightly ONNX CUDA-13 dependency must be reconciled with the proposed CUDA-12.8 stack, not silently accepted.

Model source revision: `DeepBeepMeep/Wan2.1@a4c0cc35033229072cb6d5a92952c3d51716837f`.

## Isolation contract and remaining gates

- The GPU server is 100% dedicated to Orba. CoderXP is retired and imposes NO allocation constraint. Preserve existing Orba workloads, including SDXL. No GPU is selected or allocated. An idle device is not permission to use it.
- An operator must provide fresh host identity, GPU UUID/index/owner/process inventory and an explicit unexpired evaluation allocation reference. Any nonnegative index, including 0 and 1, can qualify after these checks; neither is blanket-reserved for a retired project. Passing preflight still grants no authority.
- The server-to-Langdock MCP bridge and ALL its dependencies are critical and untouchable. No restart, reconfiguration, replacement, migration, interruption, dependency update, host/network/firewall/Compose/systemd change, bridge volume mount or shared-service modification. No bridge or Docker sockets are mounted into evaluation. An operator non-interference review is required; the validator cannot prove host isolation by itself.
- Use an immutable, reviewed image and separate environment/output/cache volumes, non-root user, read-only root, dropped capabilities and no-new-privileges. Do not inherit any existing service directories, environments, credentials or ports. Never change a shared driver/CUDA/Python installation.
- Initial offline smoke should use the in-process Python API with no listening ports, no public UI and no shared MCP server. HF_HUB_OFFLINE/TRANSFORMERS_OFFLINE set before Python imports plus enforced network isolation must prevent implicit downloads. Prefetch only a complete, hash-verified approved asset manifest in a separate authorized stage.
- Upstream Docker entrypoint launches `--listen`; do not reuse it unchanged. Upstream auth is off by default. Its MCP web queue is shared and clients can read/cancel other tasks; it is not an Orba tenant boundary.
- A resource declaration is not a hard VRAM limit. Real admission requires an approved allocation and measurement. No MIG/reallocation/service stop is part of this work.

## API integration after the real smoke succeeds

Reuse Orba's existing job/execution/artifact abstractions. Do not register another orchestrator or expose WanGP directly to browsers.

A private execution worker calls `shared.api.init()`, then `submit_task()`. It observes `job.events`, checks `result.success`, `result.cancelled`, `result.errors`, task counts and final artifact files. `job.result(timeout=...)` timing out is not cancellation; request cancellation and retain ownership until actual termination is confirmed. A lost response or `unknown_after_restart` must never automatically resubmit generation.

The Orba control plane owns tenant/user/Project/Task/execution IDs, idempotency keys, authorization and durable status. The provider adapter is replaceable; backend job identifiers are internal. Submission returns an Orba job ID, not a blocking web request. Progress, cancellation request/ack, failure and verification are separate states. Validate output containment, SHA-256, non-empty decodable MP4, actual dimensions/frame count/fps/duration and genuine frame variation; manually inspect semantic quality. Only then publish through Orba's authenticated artifact route and persist provenance. Project/Task association requires the planned durable data layer; it is not implemented by this staging proposal.

## Real-run evidence required

Record source/image/model revisions and hashes; observed GPU UUID/index/name/driver; effective model settings; cold and warm wall times separately; peak GPU memory and system RSS; disk usage; cancellation outcome; errors; output hash; ffprobe stream/frame/duration metadata; sampled-frame contact sheet and manual motion review. Do not claim success from connectivity, mock results, a queued job, or an existing unrelated output.

## Tests and rollback

CPU-only tests: `python3 -B -m unittest discover -s infra/experiments/wangp -p 'test_*.py' -v`.

Preflight: `python3 -B infra/experiments/wangp/preflight.py infra/experiments/wangp/proposal.json captured-inventory.json`. Exit 2 is the expected shipped state because allocation/host/image/dependency-lock/bridge-review gates are unresolved; the static asset inventory is now complete. This command reads files only.

No environment was provisioned, so no operational rollback is needed. Future experiment rollback is limited to stopping its uniquely identified evaluation process/container and removing its reviewed private resources after preserving evidence. Never use project-wide Docker down/prune, stop another workload, or alter GPU allocation as rollback.

## Pinned staging sequence (plan only; nothing built or started)

1. Review this static inventory, legal terms, immutable base digest and exact runtime version candidates. Resolve/hash-lock the full dependency graph in a private build context; pin FFmpeg/ffprobe and libraries there. Upstream broad ranges/nightly indexes and unpinned SageAttention clone are not acceptable. No host installation.
2. After relevant authorization, build a separate image from the pinned base, Python 3.11.14 and the reviewed lock; retain SBOM, notices and immutable image digest. No upstream public `--listen` entrypoint. No bridge dependencies or shared volumes.
3. After explicit weight-download authorization, fetch ONLY the 13 allowlisted model files at the pinned revision, verify each exact byte count/SHA-256 and arrange their expected `ckpts` layout. Reject extra files or automatic model-manager bulk downloads. Runtime must be offline and fail on missing assets; verify this with network denied.
4. Obtain fresh inventory and explicit, expiring Orba evaluation allocation. Independently review bridge non-interference. No device selection, MIG change, service stop or provisioning is implied by this plan.
5. After generation authorization, run one bounded private Python API smoke task with the pinned settings. Record actual resource measurements and output/cancellation evidence. Do not release a resource after a mere wait timeout; confirm actual termination. No restart of other services as cleanup.
6. Only after genuine smoke success, wire the replaceable async adapter through Orba's existing durable execution/artifact boundary. No second orchestrator, direct public WanGP UI or shared MCP queue.

## Environment component inventory and unresolved lock

`dependency-inventory.json` enumerates every line of the pinned upstream requirements: **107 requirement rows**, of which **100 are active** for CPython 3.11.14/Linux x86_64. Active declarations contain **39 exact pins, 18 ranges, 41 unbounded requirements and 2 direct URLs**. The normalized `vector-quantize-pytorch` name occurs twice (one exact pin plus one unbounded declaration); a resolver must reconcile them rather than install independent variants.

Only public package JSON metadata was fetched. The inventory records exact-version dependency declarations and compatible, non-yanked wheel filename/hash/size candidates. It is NOT a solved or downloaded environment. The selected ONNX nightly version was unavailable through the queried PyPI endpoint and requires external-index/compatibility review. The inspected moviepy, openai-whisper and insightface releases had no compatible wheel candidates in that metadata; source builds or separately reviewed distributions are required. This does not assert that those packages cannot run.

The full model asset inventory remains the same 13 pinned files. The environment inventory now exposes all direct branches and system-binary gates; the complete transitive wheel/system-library lock is still unfinished. Do not label the environment complete or ready based on a boolean, a hash-shaped string, or package metadata. `python3 -B infra/experiments/wangp/environment_check.py` audits coverage and reports the unresolved gates with exit 2. No package installation, binary/weight download, image build, GPU allocation or bridge dependency change is performed.
