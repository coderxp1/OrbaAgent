"""Orba GPU media worker (contract-compatible with the OrbaAgent `media_*_generate` tools).

  GET  /health                  bearer; capabilities derived from live backend state
  POST /api/generate/image      -> Orba image service (127.0.0.1:8191, Qwen-Image), ingest to production
  POST /api/generate/video      -> video ComfyUI (127.0.0.1:8188, Wan 2.2 14B / LTX-2.3 preset) under a GPU coordinator lease
  POST /api/jobs/cancel, /api/jobs/reset
Every GPU-side step holds a coordinator lease (image jobs: taken by the image API; video jobs: taken here, kind=video).
"""
import os, io, json, time, uuid, base64, hashlib, threading, logging, re, subprocess
from pathlib import Path
from typing import Optional
import requests
from fastapi import FastAPI, HTTPException, Header, Request, Body
from fastapi.responses import JSONResponse, FileResponse
import video_graphs as VG
from ingest import ingest_artifact, IngestError

ROOT = Path('/var/lib/orba-media-worker'); OUT = ROOT / 'output'; OUT.mkdir(parents=True, exist_ok=True)
LOG = '/var/log/orba-media-worker/worker.log'
logging.basicConfig(filename=LOG, level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s'); log = logging.getLogger('worker')
IMAGE_API = os.environ.get('ORBA_IMAGE_API', 'http://127.0.0.1:8191')
VIDEO_COMFY = os.environ.get('ORBA_VIDEO_COMFY', 'http://127.0.0.1:8188')
COORD = os.environ.get('ORBA_GPU_COORD', 'http://127.0.0.1:8195')
INGEST_URL = os.environ.get('MEDIA_INGEST_URL', '')
def _read_secret(p):
    try: return Path(p).read_text().strip()
    except Exception: return ''
WORKER_TOKEN = _read_secret(os.environ.get('MEDIA_WORKER_TOKEN_FILE', '/etc/orba-media-worker/worker.token'))
INGEST_TOKEN = _read_secret(os.environ.get('MEDIA_INGEST_TOKEN_FILE', '/etc/orba-media-worker/ingest.token'))
PRESETS = json.load(open('/opt/orba-media-worker/presets.json'))
DEFAULT_WS = os.environ.get('ORBA_TENANT_ID', 'default-tenant')
LEASE_WAIT_S = int(os.environ.get('ORBA_LEASE_WAIT_S', '900'))
STATE = ROOT / 'inflight.json'
if not WORKER_TOKEN: raise SystemExit('worker token file missing/empty')

app = FastAPI(title='Orba GPU Media Worker', version='3.0.0')

# ---------------- auth ----------------
def _ct_eq(a, b):
    if len(a) != len(b): return False
    r = 0
    for x, y in zip(a.encode(), b.encode()): r |= x ^ y
    return r == 0
def auth(authorization: Optional[str]):
    if not authorization: raise HTTPException(401, 'Missing Authorization header')
    if not _ct_eq(authorization.replace('Bearer ', '').strip(), WORKER_TOKEN): raise HTTPException(403, 'Invalid token')

# ---------------- single-generation limiter (contract: 503 BUSY) ----------------
class Limiter:
    def __init__(s): s.lock = threading.Lock(); s.job = None; s.started = 0.0
    def acquire(s, job):
        with s.lock:
            if s.job: return False
            s.job = job; s.started = time.time(); return True
    def release(s):
        with s.lock: s.job = None
    def force_reset(s):
        with s.lock: s.job = None
    @property
    def active(s): return 1 if s.job else 0
LIM = Limiter()

# ---------------- coordinator lease (video) ----------------
class VideoLease:
    def __init__(s, owner, need_mb): s.owner = owner; s.need = need_mb; s.id = None; s.waited = 0.0; s._stop = threading.Event()
    def __enter__(s):
        r = requests.post(COORD + '/lease', json={'kind': 'video', 'owner': s.owner, 'need_mb': s.need, 'wait_s': LEASE_WAIT_S, 'ttl_s': 600}, timeout=LEASE_WAIT_S + 15)
        if r.status_code != 200: raise GpuBusy(f'GPU lease denied: {r.text[:200]}')
        j = r.json(); s.id = j['lease_id']; s.waited = j.get('waited_s', 0.0)
        STATE.write_text(json.dumps({'lease_id': s.id, 'owner': s.owner, 'since': time.time()}))
        threading.Thread(target=s._renew, daemon=True).start(); return s
    def _renew(s):
        while not s._stop.wait(120):
            try: requests.post(COORD + '/renew', json={'lease_id': s.id, 'ttl_s': 600}, timeout=5)
            except Exception as e: log.warning('renew failed %s', e)
    def __exit__(s, *a):
        s._stop.set()
        try: requests.post(COORD + '/release', json={'lease_id': s.id}, timeout=5)
        except Exception as e: log.warning('release failed %s', e)
        try: STATE.unlink()
        except FileNotFoundError: pass
class GpuBusy(Exception): pass

def startup_recovery():
    """Worker restarted: release a lease we still held, interrupt our in-flight ComfyUI prompt."""
    if STATE.exists():
        try:
            st = json.loads(STATE.read_text()); log.warning('startup: releasing orphaned lease %s', st.get('lease_id'))
            requests.post(COORD + '/release', json={'lease_id': st.get('lease_id')}, timeout=5)
            requests.post(VIDEO_COMFY + '/interrupt', timeout=5)
        except Exception as e: log.warning('startup recovery: %s', e)
        STATE.unlink(missing_ok=True)
startup_recovery()

# ---------------- helpers ----------------
def sha256_file(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for ch in iter(lambda: f.read(1 << 20), b''): h.update(ch)
    return h.hexdigest()
def safe_ws(ws):
    ws = str(ws or '').strip()
    return ws if ws and len(ws) <= 64 and re.fullmatch(r'[A-Za-z0-9._-]+', ws) and ws not in ('.', '..') else DEFAULT_WS
def deliver(path: Path, content_type, workspace, job_id, meta):
    if not (INGEST_URL and INGEST_TOKEN):
        return False, '', '', 'ingest not configured; artifact retained on the GPU host only'
    try:
        r = ingest_artifact(ingest_url=INGEST_URL, ingest_token=INGEST_TOKEN, artifact_path=path, content_type=content_type, workspace=workspace, bundle=job_id, filename=path.name, metadata=meta)
        return True, r.artifact_id, r.url, 'delivered to production'
    except IngestError as e:
        return False, '', '', f'artifact generated but ingest failed: {str(e)[:200]}'
def result(job_id, path, content_type, model, params, t0, workspace, kind, extra=None):
    sha = sha256_file(path); meta = {'kind': kind, 'model': model, 'parameters': params, 'sha256': sha, 'duration_ms': int((time.time() - t0) * 1000)}
    delivered, aid, url, note = deliver(path, content_type, workspace, job_id, meta)
    out = {'jobId': job_id, 'status': 'COMPLETED', 'artifact_id': aid or job_id, 'artifactId': aid or job_id, 'artifact_url': url, 'artifactUrl': url,
           'artifact_path': str(path), 'artifactPath': str(path), 'content_type': content_type, 'size_bytes': path.stat().st_size, 'sha256': sha,
           'model': model, 'durationMs': meta['duration_ms'], 'delivered_to_production': delivered, 'delivered': delivered, 'ingest_note': note, 'parameters': params}
    if extra: out.update(extra)
    log.info('job %s %s done model=%s %.1fs delivered=%s %s', job_id, kind, model, time.time() - t0, delivered, url)
    return out

def comfy_run(graph, timeout=1800, poll=2.0):
    cid = str(uuid.uuid4())
    r = requests.post(VIDEO_COMFY + '/prompt', json={'prompt': graph, 'client_id': cid}, timeout=60)
    if r.status_code != 200: raise RuntimeError(f'ComfyUI rejected graph: {r.text[:400]}')
    pid = r.json()['prompt_id']; t0 = time.time()
    while time.time() - t0 < timeout:
        h = requests.get(f'{VIDEO_COMFY}/history/{pid}', timeout=30).json()
        if pid in h:
            st = h[pid].get('status', {})
            if st.get('status_str') == 'error' or not st.get('completed', False) and st.get('status_str') == 'error':
                msgs = [m for m in st.get('messages', []) if m[0] == 'execution_error']
                raise RuntimeError('ComfyUI execution error: ' + json.dumps(msgs)[:600])
            if st.get('completed'): return pid, h[pid]['outputs']
        time.sleep(poll)
    requests.post(VIDEO_COMFY + '/interrupt', timeout=5)
    raise RuntimeError('ComfyUI timeout')

def comfy_fetch(fileinfo, dest: Path):
    r = requests.get(VIDEO_COMFY + '/view', params={'filename': fileinfo['filename'], 'subfolder': fileinfo.get('subfolder', ''), 'type': fileinfo.get('type', 'output')}, timeout=300, stream=True)
    r.raise_for_status()
    with open(dest, 'wb') as f:
        for ch in r.iter_content(1 << 20): f.write(ch)
    return dest

def comfy_upload_image(data: bytes, name: str):
    r = requests.post(VIDEO_COMFY + '/upload/image', files={'image': (name, data, 'image/png')}, data={'subfolder': 'orba-worker', 'overwrite': 'true'}, timeout=60)
    r.raise_for_status(); j = r.json(); return (j.get('subfolder') + '/' if j.get('subfolder') else '') + j['name']

def fit_dims(w, h, max_side, mult):
    w = max(256, min(int(w), 1920)); h = max(256, min(int(h), 1920)); s = min(1.0, max_side / max(w, h))
    return max(mult, int(round(w * s / mult)) * mult), max(mult, int(round(h * s / mult)) * mult)

def fetch_image_input(payload):
    """image_data (base64 or data URL) or image_url (http(s)) -> PNG bytes, or None."""
    b = None
    if payload.get('image_data'):
        d = payload['image_data']; d = d.split(',', 1)[1] if d.startswith('data:') else d
        b = base64.b64decode(d)
    elif payload.get('image_url') and str(payload['image_url']).startswith(('http://', 'https://')):
        r = requests.get(payload['image_url'], timeout=60); r.raise_for_status(); b = r.content
    if b is None: return None
    from PIL import Image
    im = Image.open(io.BytesIO(b)).convert('RGB'); buf = io.BytesIO(); im.save(buf, 'PNG'); return buf.getvalue(), im.size

def backend_status():
    st = {'image_api': False, 'video_comfy': False, 'coordinator': False, 'image_models': {}, 'video_presets': list(PRESETS['video'].keys())}
    try: st['image_api'] = requests.get(IMAGE_API + '/v1/health', timeout=5).json().get('ok', False)
    except Exception: pass
    try: r = requests.get(VIDEO_COMFY + '/system_stats', timeout=5); st['video_comfy'] = r.status_code == 200
    except Exception: pass
    try: r = requests.get(COORD + '/status', timeout=5); st['coordinator'] = r.status_code == 200; st['gpu'] = r.json().get('vram')
    except Exception: pass
    return st

# ---------------- routes ----------------
@app.get('/health')
def health(authorization: Optional[str] = Header(None)):
    auth(authorization); st = backend_status()
    image_ready = st['image_api'] and st['coordinator']; video_ready = st['video_comfy'] and st['coordinator']
    gpu = st.get('gpu') or {}
    return {'worker': 'healthy', 'status': 'ok', 'host': 'coder.worker.gpu',
            'gpu': {'available': bool(gpu), 'name': 'NVIDIA H200 NVL', 'memory_total_mb': gpu.get('total_mb'), 'memory_used_mb': gpu.get('used_mb')},
            'capabilities': {'image_generation': image_ready, 'video_generation': video_ready, 'media_processing': True, 'image_edit': image_ready, 'upscale_4k': image_ready, 'image_to_3d': image_ready},
            'generation_backend': 'comfyui', 'models': {'image': {'loaded': image_ready, 'requested': True, 'default': PRESETS['image']['default']}, 'video': {'loaded': video_ready, 'requested': True, 'default': PRESETS['video_default'], 'presets': st['video_presets']}},
            'backends': st, 'active_generations': LIM.active, 'active_job': LIM.job, 'max_concurrent_generations': 1,
            'unavailable_reason': None if (image_ready or video_ready) else 'image service / video ComfyUI / coordinator not reachable',
            'build': {'source_sha256': sha256_file(__file__)[:16]}}

@app.post('/api/jobs/reset')
def jobs_reset(authorization: Optional[str] = Header(None)):
    auth(authorization); LIM.force_reset(); return {'status': 'RESET', 'active_generations': LIM.active}

@app.post('/api/jobs/cancel')
def jobs_cancel(payload: Optional[dict] = Body(None), authorization: Optional[str] = Header(None)):
    auth(authorization)
    job = (payload or {}).get('job_id')
    if LIM.job and (not job or job == LIM.job):
        try: requests.post(VIDEO_COMFY + '/interrupt', timeout=5)
        except Exception: pass
        LIM.force_reset(); return {'status': 'CANCELLED', 'job_id': job or LIM.job}
    return {'status': 'NOT_FOUND', 'job_id': job}

@app.get('/api/artifacts/{job_id}/{name}')
def local_artifact(job_id: str, name: str, authorization: Optional[str] = Header(None)):
    auth(authorization); p = OUT / job_id / name
    if not p.is_file() or '..' in job_id or '..' in name: raise HTTPException(404)
    return FileResponse(p)

@app.get('/api/image/versions/{vid}/history')
def image_history(vid: str, authorization: Optional[str] = Header(None)):
    auth(authorization)
    r = requests.get(f'{IMAGE_API}/v1/versions/{vid}/lineage', timeout=15)
    if r.status_code != 200: raise HTTPException(r.status_code, r.text[:200])
    return r.json()

def _image_api_job(t0, jid, limit=1500):
    while True:
        j = requests.get(f'{IMAGE_API}/v1/jobs/{jid}', timeout=30).json()
        if j['status'] in ('done', 'failed'): return j
        if time.time() - t0 > limit: raise HTTPException(504, 'image job timeout')
        time.sleep(1.5)

@app.post('/api/generate/image')
def generate_image(payload: dict = Body(...), authorization: Optional[str] = Header(None)):
    """mode=generate (default) | edit | upscale4k.
    edit/upscale4k operate on `source_version_id` (returned by an earlier call as orba_version_id) or, if absent, on `image_data`
    (base64 PNG/JPEG, e.g. an Orba upload or an earlier production artifact) which is imported as a new version first.
    Every result carries orba_version_id / parent_version_id / lineage so the app can continue the edit chain."""
    auth(authorization); t0 = time.time()
    mode = str(payload.get('mode') or ('edit' if (payload.get('image_data') or payload.get('source_version_id')) and payload.get('prompt') else 'generate')).lower()
    if mode not in ('generate', 'edit', 'upscale4k'): raise HTTPException(400, 'mode must be generate|edit|upscale4k')
    prompt = str(payload.get('prompt', '') or '').strip()
    if mode != 'upscale4k' and not prompt: raise HTTPException(400, 'prompt required')
    job_id = 'img_' + uuid.uuid4().hex[:12]
    if not LIM.acquire(job_id): raise HTTPException(503, {'status': 'BUSY', 'message': f'worker busy with {LIM.job}'})
    try:
        ws = safe_ws(payload.get('workspace')); user = f'worker:{ws}'
        seed = int(payload['seed']) if payload.get('seed') is not None else None
        steps = int(payload.get('steps') or 50); quality = 'preview' if steps <= 8 else 'final'
        src_vid = payload.get('source_version_id'); imported = None
        if mode != 'generate' and not src_vid:
            img = fetch_image_input(payload)
            if not img: raise HTTPException(400, f'{mode} needs source_version_id or image_data/image_url')
            ir = requests.post(f'{IMAGE_API}/v1/projects/{ws}/import', json={'png_b64': base64.b64encode(img[0]).decode(), 'user_id': user, 'title': payload.get('source_title') or 'orba upload'}, timeout=120)
            if ir.status_code != 200: raise HTTPException(400, f'import failed: {ir.text[:200]}')
            imported = ir.json(); src_vid = imported['version_id']
        if mode == 'generate':
            w, h = fit_dims(payload.get('width', 1024), payload.get('height', 1024), 1344, 32)
            body = {'prompt': prompt, 'user_id': user, 'width': w, 'height': h, 'quality': quality}
            if seed is not None: body['seed'] = seed
            r = requests.post(f'{IMAGE_API}/v1/projects/{ws}/generate', json=body, timeout=30)
        elif mode == 'edit':
            body = {'instruction': prompt, 'user_id': user, 'quality': quality}
            if seed is not None: body['seed'] = seed
            if payload.get('mask_data'): body['mask_png_b64'] = str(payload['mask_data']).split(',', 1)[-1]
            r = requests.post(f'{IMAGE_API}/v1/versions/{src_vid}/edit', json=body, timeout=30)
        else:
            r = requests.post(f'{IMAGE_API}/v1/versions/{src_vid}/upscale4k', json={'user_id': user, 'prompt': prompt or None}, timeout=30)
        if r.status_code != 200: raise HTTPException(400, f'image service rejected {mode}: {r.text[:300]}')
        j = _image_api_job(t0, r.json()['job_id'])
        if j['status'] != 'done': raise HTTPException(500, {'status': 'GENERATION_FAILED', 'message': str(j.get('error', ''))[:300]})
        vid = j['result_version_id']; d = OUT / job_id; d.mkdir(parents=True, exist_ok=True); p = d / f'{uuid.uuid4()}.png'
        # 4K is stored as the 'upscaled_4k' rendition of the same version (by design: same content, higher resolution master)
        rendition = 'upscaled_4k' if mode == 'upscale4k' else 'master'
        with requests.get(f'{IMAGE_API}/v1/versions/{vid}/file', params={'rendition': rendition}, timeout=300, stream=True) as rr:
            rr.raise_for_status()
            with open(p, 'wb') as f:
                for ch in rr.iter_content(1 << 20): f.write(ch)
        vinfo = requests.get(f'{IMAGE_API}/v1/versions/{vid}', timeout=15).json(); lin = requests.get(f'{IMAGE_API}/v1/versions/{vid}/lineage', timeout=15).json()
        model = vinfo.get('model_id') or PRESETS['image']['default']
        params = {'mode': mode, 'prompt': prompt, 'width': vinfo.get('width'), 'height': vinfo.get('height'), 'quality': quality, 'seed': seed, 'orba_version_id': vid, 'parent_version_id': vinfo.get('parent_version_id'), 'orba_project': ws, 'timings': j.get('timings'), 'imported_source': imported}
        if rendition != 'master':
            from PIL import Image as _I
            with _I.open(p) as _im: vinfo['width'], vinfo['height'] = _im.size
        extra = {'mode': mode, 'rendition': rendition, 'orba_version_id': vid, 'orba_asset_id': vinfo.get('asset_id'), 'orba_version_no': vinfo.get('version_no'), 'parent_version_id': vinfo.get('parent_version_id'), 'orba_project_id': ws, 'width': vinfo.get('width'), 'height': vinfo.get('height'),
                 'lineage': [{'version_id': a['id'], 'version_no': a['version_no'], 'operation': a['operation'], 'prompt': a.get('prompt')} for a in lin.get('ancestors_and_self', [])]}
        return result(job_id, p, 'image/png', model, params, t0, ws, 'image', extra)
    except HTTPException: raise
    except Exception as e:
        log.exception('image job %s failed', job_id); raise HTTPException(500, {'status': 'GENERATION_FAILED', 'message': str(e)[:300]})
    finally: LIM.release()

@app.post('/api/generate/video')
def generate_video(payload: dict = Body(...), authorization: Optional[str] = Header(None)):
    auth(authorization); t0 = time.time()
    prompt = str(payload.get('prompt', '')).strip()
    if not prompt: raise HTTPException(400, 'prompt required')
    job_id = 'vid_' + uuid.uuid4().hex[:12]
    if not LIM.acquire(job_id): raise HTTPException(503, {'status': 'BUSY', 'message': f'worker busy with {LIM.job}'})
    try:
        ws = safe_ws(payload.get('workspace'))
        preset = resolve_video_preset(payload.get('model'))
        P = PRESETS['video'][preset]
        if not P.get('enabled', True): raise HTTPException(400, f'video preset {preset} is not enabled: {P.get("licence")}')
        seconds = float(payload.get('duration_seconds') or 5); seconds = max(1.0, min(seconds, float(P.get('max_seconds', 10))))
        w, h = fit_dims(payload.get('width', 832), payload.get('height', 480), P.get('max_side', 1280), P.get('mult', 16))
        seed = int(payload.get('seed') if payload.get('seed') is not None else time.time_ns() % 2**31)
        neg = payload.get('negative_prompt'); fast = (payload.get('quality') or P.get('quality', 'fast')) != 'high'
        img = fetch_image_input(payload); image_name = None
        prefix = f'orba-worker/{job_id}'
        with VideoLease(f'media-worker:{job_id}', P['vram_mb']) as L:
            if img:
                image_name = comfy_upload_image(img[0], f'{job_id}.png')
            if P['family'] == 'wan22':
                if image_name: graph, frames = VG.wan_i2v(prefix, image_name, prompt, seconds, w, h, seed, neg, fast); model = 'wan2.2-i2v-14b' + ('-lightx2v' if fast else '')
                else: graph, frames = VG.wan_t2v(prefix, prompt, seconds, w, h, seed, neg, fast); model = 'wan2.2-t2v-14b' + ('-lightx2v' if fast else '')
                fps = 16
            else:
                fps = 24; graph, frames = VG.ltx_t2v(prefix, prompt, seconds, w, h, seed, neg, fps, image_name); model = preset
            tq = time.time(); pid, outputs = comfy_run(graph, timeout=int(P.get('timeout_s', 1800))); exec_s = round(time.time() - tq, 1)
        vids = [f for o in outputs.values() for k in ('images', 'videos', 'gifs') for f in o.get(k, []) if f.get('filename', '').endswith('.mp4')]
        if not vids: raise RuntimeError('no video output produced')
        d = OUT / job_id; d.mkdir(parents=True, exist_ok=True); p = comfy_fetch(vids[0], d / f'{uuid.uuid4()}.mp4')
        probe = ffprobe(p)
        params = {'prompt': prompt, 'negative_prompt': neg, 'width': w, 'height': h, 'frames': frames, 'fps': fps, 'requested_duration_s': seconds, 'actual_duration_s': probe.get('duration'),
                  'seed': seed, 'preset': preset, 'quality': 'fast' if fast else 'high', 'mode': 'image-to-video' if image_name else 'text-to-video', 'lease_wait_s': L.waited, 'comfy_exec_s': exec_s, 'licence': P.get('licence')}
        return result(job_id, p, 'video/mp4', model, params, t0, ws, 'video', {'width': probe.get('width', w), 'height': probe.get('height', h), 'fps': fps, 'duration_seconds': probe.get('duration'), 'frames': frames, 'has_audio': probe.get('has_audio', False)})
    except HTTPException: raise
    except GpuBusy as e:
        raise HTTPException(503, {'status': 'BUSY', 'message': str(e)[:300]})
    except Exception as e:
        log.exception('video job %s failed', job_id); raise HTTPException(500, {'status': 'GENERATION_FAILED', 'message': str(e)[:300]})
    finally: LIM.release()

def resolve_video_preset(name):
    n = (name or '').lower()
    for k, P in PRESETS['video'].items():
        if n and (n == k or n in P.get('aliases', [])): return k
    if 'ltx-2' in n or 'ltx2' in n: return 'ltx-2.3-22b-distilled'
    return PRESETS['video_default']   # includes the tool's legacy default string "Lightricks/LTX-Video"

def ffprobe(p):
    try:
        o = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', str(p)], capture_output=True, text=True, timeout=30).stdout
        j = json.loads(o); v = next((s for s in j.get('streams', []) if s.get('codec_type') == 'video'), {})
        return {'width': v.get('width'), 'height': v.get('height'), 'duration': round(float(j['format']['duration']), 2), 'has_audio': any(s.get('codec_type') == 'audio' for s in j.get('streams', []))}
    except Exception: return {}
