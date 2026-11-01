#!/usr/bin/env python3
"""Orba GPU coordinator: lease-based arbitration of the single H200 between the IMAGE ComfyUI (8190)
and the VIDEO ComfyUI (8188). Stdlib only. Listens on 127.0.0.1:8195.

Policy
- kind=video leases are exclusive (no image lease may be active; new image leases wait).
- kind=image leases: up to MAX_IMAGE concurrent, never while a video lease is active, and never while the
  video ComfyUI reports a running job (passive detection - the video backend does not call us yet).
- Before granting, free VRAM must be >= need_mb. If not, and the *other* kind is idle (no lease, no running
  job), its ComfyUI is asked to unload models via POST /free; then we wait for VRAM to come back.
- Leases expire after ttl_s (crash safety); clients should renew long jobs.
Endpoints: POST /lease {kind, owner, need_mb, wait_s, ttl_s} -> 200 {lease_id} | 503 {reason}
           POST /release {lease_id}; POST /renew {lease_id}; GET /status
"""
import json, time, threading, uuid, subprocess, urllib.request, http.server, logging, os
PORT=8195; MAX_IMAGE=2
PEERS={'image':os.environ.get('ORBA_GPU_IMAGE_URL','http://127.0.0.1:8190'),'video':os.environ.get('ORBA_GPU_VIDEO_URL','http://127.0.0.1:8188')}
UNITS={'image':os.environ.get('ORBA_GPU_IMAGE_UNIT','orba-comfyui-image.service'),'video':os.environ.get('ORBA_GPU_VIDEO_UNIT','orba-comfyui.service')}
PORT=int(os.environ.get('ORBA_GPU_COORD_PORT',PORT))
UNLOAD_IDLE_PEER=os.environ.get('ORBA_GPU_UNLOAD_IDLE_PEER','1')=='1'
LOG='/var/log/orba-image/coordinator.log'
logging.basicConfig(filename=LOG,level=logging.INFO,format='%(asctime)s %(levelname)s %(message)s')
lock=threading.Condition(); leases={}

def vram():
    try:
        o=subprocess.check_output(['nvidia-smi','--query-gpu=memory.used,memory.total','--format=csv,noheader,nounits'],timeout=10).decode().split(',')
        used,total=int(o[0]),int(o[1]); return {'used_mb':used,'total_mb':total,'free_mb':total-used}
    except Exception as e:
        return {'used_mb':None,'total_mb':None,'free_mb':0,'error':str(e)}

def unit_pid(kind):
    try: return int(subprocess.check_output(['systemctl','show','-p','MainPID','--value',UNITS[kind]],timeout=5).decode().strip() or 0)
    except Exception: return 0

def used_by(kind):
    """VRAM (MiB) currently held by the ComfyUI process of this kind (main pid or its children)."""
    pid=unit_pid(kind)
    if not pid: return 0
    try:
        kids=subprocess.run(['pgrep','-P',str(pid)],capture_output=True,text=True).stdout.split(); pids={str(pid),*kids}
        tot=0
        for l in subprocess.check_output(['nvidia-smi','--query-compute-apps=pid,used_memory','--format=csv,noheader,nounits'],timeout=10).decode().splitlines():
            a=[x.strip() for x in l.split(',')]
            if len(a)>=2 and a[0] in pids: tot+=int(a[1])
        return tot
    except Exception: return 0

def peer_queue(kind):
    """returns dict(running=n, pending=n, up=bool)"""
    try:
        with urllib.request.urlopen(PEERS[kind]+'/queue',timeout=3) as r:
            q=json.loads(r.read()); return {'up':True,'running':len(q.get('queue_running',[])),'pending':len(q.get('queue_pending',[]))}
    except Exception:
        return {'up':False,'running':0,'pending':0}

def peer_free(kind):
    try:
        req=urllib.request.Request(PEERS[kind]+'/free',data=json.dumps({'unload_models':True,'free_memory':True}).encode(),headers={'Content-Type':'application/json'})
        urllib.request.urlopen(req,timeout=10).read(); logging.info('asked %s ComfyUI to unload models',kind); return True
    except Exception as e:
        logging.warning('free on %s failed: %s',kind,e); return False

def expire():
    now=time.time()
    for k in [k for k,v in leases.items() if v['expires']<now]:
        logging.warning('lease %s (%s/%s) expired',k,leases[k]['kind'],leases[k]['owner']); leases.pop(k)

def active(kind): return [v for v in leases.values() if v['kind']==kind]

waiters={}   # request id -> {'kind','owner','t0'}; FIFO across kinds prevents starvation of either backend

def can_grant(kind, need_mb, my_t0=None):
    """returns (ok, reason, other_idle)"""
    expire(); other='video' if kind=='image' else 'image'
    if active(other): return False,f'{other} lease active',False
    # fairness: a request may not overtake an OLDER waiting request of the other kind (no permanent starvation under
    # continuous load of one kind). Same-kind requests keep their normal concurrency rules.
    if my_t0 is not None and any(w['kind']==other and w['t0']<my_t0 for w in waiters.values()):
        return False,f'older {other} request waiting',False
    pq=peer_queue(other)
    if pq['running'] or pq['pending']: return False,f'{other} ComfyUI busy ({pq})',False
    if kind=='image' and len(active('image'))>=MAX_IMAGE: return False,'max image leases',True
    if kind=='video' and active('video'): return False,'video lease active',True
    v=vram(); own=used_by(kind)   # memory already held by the requester's own ComfyUI counts as available to it (resident models)
    if v['free_mb']+own>=need_mb: return True,'ok',True
    return False,f"insufficient VRAM free={v['free_mb']} own_resident={own} need={need_mb}",True

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def _send(self,code,obj):
        b=json.dumps(obj).encode(); self.send_response(code); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        if self.path.startswith('/status'):
            with lock: expire(); ls={k:dict(v,remaining_s=round(v['expires']-time.time())) for k,v in leases.items()}
            self._send(200,{'leases':ls,'waiting':[{'kind':w['kind'],'owner':w['owner'],'waited_s':round(time.time()-w['t0'],1)} for w in waiters.values()],'vram':vram(),'peers':{k:peer_queue(k) for k in PEERS},'resident_mb':{k:used_by(k) for k in PEERS},'policy':{'max_image':MAX_IMAGE,'unload_idle_peer':UNLOAD_IDLE_PEER,'peers':PEERS,'units':UNITS}})
        else: self._send(404,{'error':'not found'})
    def do_POST(self):
        n=int(self.headers.get('Content-Length',0)); body=json.loads(self.rfile.read(n) or b'{}')
        if self.path=='/lease':
            kind=body.get('kind'); owner=body.get('owner','?'); need=int(body.get('need_mb',0)); wait=float(body.get('wait_s',120)); ttl=float(body.get('ttl_s',600))
            if kind not in PEERS: return self._send(400,{'error':'kind must be image|video'})
            t0=time.time(); asked_free=False; reason=''; wid=uuid.uuid4().hex[:8]
            with lock:
                waiters[wid]={'kind':kind,'owner':owner,'t0':t0}
                try:
                  while True:
                    ok,reason,other_idle=can_grant(kind,need,t0)
                    if ok:
                        lid=uuid.uuid4().hex[:12]; leases[lid]={'kind':kind,'owner':owner,'need_mb':need,'since':time.time(),'expires':time.time()+ttl}
                        logging.info('grant %s %s/%s need=%d waited=%.1fs',lid,kind,owner,need,time.time()-t0); return self._send(200,{'lease_id':lid,'waited_s':round(time.time()-t0,1),'vram':vram()})
                    if reason.startswith('insufficient') and other_idle and UNLOAD_IDLE_PEER and not asked_free:
                        other='video' if kind=='image' else 'image'
                        if not active(other): peer_free(other); asked_free=True
                    if time.time()-t0>wait:
                        logging.info('deny %s/%s: %s',kind,owner,reason); return self._send(503,{'error':'gpu busy','reason':reason,'waited_s':round(time.time()-t0,1)})
                    lock.wait(2.0)
                finally:
                    waiters.pop(wid,None); lock.notify_all()
        elif self.path=='/release':
            with lock:
                v=leases.pop(body.get('lease_id',''),None); lock.notify_all()
            logging.info('release %s -> %s',body.get('lease_id'),'ok' if v else 'unknown'); return self._send(200,{'released':bool(v)})
        elif self.path=='/renew':
            with lock:
                v=leases.get(body.get('lease_id',''))
                if v: v['expires']=time.time()+float(body.get('ttl_s',600))
            return self._send(200 if v else 404,{'renewed':bool(v)})
        else: self._send(404,{'error':'not found'})

def janitor():
    while True:
        time.sleep(5)
        with lock: expire(); lock.notify_all()

if __name__=='__main__':
    threading.Thread(target=janitor,daemon=True).start()
    logging.info('coordinator starting on %d',PORT)
    http.server.ThreadingHTTPServer(('127.0.0.1',PORT),H).serve_forever()
