"""Scoped HeyGen MCP stdio adapter, staged/disabled by default. Python stdlib only."""
import base64, fcntl, hashlib, http.client, importlib.util, ipaddress, json, os, re, signal, socket, sqlite3, ssl, stat, sys, time, uuid
from pathlib import Path
from urllib.parse import urlencode, urlsplit, quote

class Denied(Exception): pass

def require(ok, code):
    if not ok: raise Denied(code)

def digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()).hexdigest()

def obj(properties, required=()):
    return {'type':'object','properties':properties,'required':list(required),'additionalProperties':False}
ID={'type':'string','minLength':1,'maxLength':128,'pattern':r'^[A-Za-z0-9][A-Za-z0-9_.:-]*$'}
PAGE={'limit':{'type':'integer','minimum':1,'maximum':20},'token':{'type':'string','minLength':1,'maxLength':2048}}
VIDEO={'project_id':ID,'execution_id':ID,'avatar_id':ID,'voice_id':ID,'script':{'type':'string','minLength':1,'maxLength':500},'aspect_ratio':{'type':'string','enum':['16:9','9:16','1:1']}}
DEFINITIONS=[
 ('heygen_account_get','Read sanitized account information',obj({}),True),
 ('heygen_voice_list','Discover voices; cursor pagination',obj({**PAGE,'language':{'type':'string','minLength':1,'maxLength':64}}),True),
 ('heygen_voice_get','Inspect/select a voice by ID without changing account defaults',obj({'voice_id':ID},['voice_id']),True),
 ('heygen_avatar_list','Discover renderable avatar looks (not group IDs)',obj({**PAGE,'group_id':ID}),True),
 ('heygen_video_validate','Validate a bounded avatar video request locally; no generation',obj(VIDEO,['project_id','execution_id','avatar_id','voice_id','script']),True),
 ('heygen_video_generate','Billable: requires enabled policy and exact single-use operator-provisioned user approval',obj({**VIDEO,'approval_id':ID},['project_id','execution_id','avatar_id','voice_id','script','approval_id']),False),
 ('heygen_video_status','Read status for an execution owned by this connection',obj({'execution_id':ID},['execution_id']),True),
 ('heygen_video_retrieve','Download completed owned video into quarantine; never expose signed URLs',obj({'execution_id':ID},['execution_id']),True),
]
TOOLS=[{'name':n,'description':d,'inputSchema':s,'annotations':{'readOnlyHint':r,'destructiveHint':False,'openWorldHint':True}} for n,d,s,r in DEFINITIONS]
SCHEMAS={t['name']:t['inputSchema'] for t in TOOLS}

def validate(schema, args):
    require(type(args) is dict and len(json.dumps(args))<=16384,'INVALID_ARGUMENTS')
    require(set(args)<=set(schema['properties']) and set(schema['required'])<=set(args),'INVALID_ARGUMENTS')
    for k,v in args.items():
        s=schema['properties'][k]
        if s['type']=='string':
            require(type(v) is str and s.get('minLength',0)<=len(v)<=s.get('maxLength',2048) and not any(ord(c)<32 for c in v),'INVALID_ARGUMENTS')
            if 'pattern' in s: require(re.fullmatch(s['pattern'],v) is not None,'INVALID_ARGUMENTS')
            if 'enum' in s: require(v in s['enum'],'INVALID_ARGUMENTS')
        else: require(type(v) is int and s['minimum']<=v<=s['maximum'],'INVALID_ARGUMENTS')

def normalize(args):
    return {'type':'avatar','avatar_id':args['avatar_id'],'voice_id':args['voice_id'],'script':args['script'],'resolution':'720p','aspect_ratio':args.get('aspect_ratio','16:9'),'output_format':'mp4'}

def binding(policy,args):
    return {**{k:policy[k] for k in ('tenant_id','user_id','agent_id')},'project_id':args['project_id'],'execution_id':args['execution_id'],'request':normalize(args)}

class PinnedTLS(http.client.HTTPSConnection):
    def connect(self):
        ips=list({x[4][0] for x in socket.getaddrinfo(self.host,443,type=socket.SOCK_STREAM)})
        require(bool(ips) and all(ipaddress.ip_address(ip).is_global for ip in ips),'PRIVATE_DESTINATION_DENIED')
        raw=socket.create_connection((ips[0],443),timeout=self.timeout)
        self.sock=self._context.wrap_socket(raw,server_hostname=self.host)

class Api:
    def __init__(self):
        spec=importlib.util.spec_from_file_location('phase1','/opt/orba-heygen-connector/connector.py')
        module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
        self.loader=module.HeyGenConnector()
    def request(self, method, path, body=None, key=None):
        require(method in ('GET','POST') and path.startswith('/v3/') and (method!='POST' or path=='/v3/videos'),'ENDPOINT_DENIED')
        conn=PinnedTLS('api.heygen.com',timeout=20,context=ssl.create_default_context())
        try:
            headers={'X-Api-Key':os.environ['HEYGEN_API_KEY'],'Accept':'application/json','Content-Type':'application/json','User-Agent':'Orba-HeyGen-MCP/0.2.0'}
            if key: headers['Idempotency-Key']=key
            conn.request(method,path,body=json.dumps(body) if body is not None else None,headers=headers)
            response=conn.getresponse(); require(response.status==200,'HEYGEN_HTTP_'+str(response.status))
            raw=response.read(2000001); require(len(raw)<=2000000,'RESPONSE_TOO_LARGE')
            value=json.loads(raw); require(type(value) is dict and 'data' in value and not value.get('error'),'INVALID_PROVIDER_RESPONSE')
            return value
        finally: conn.close()
    def download(self,url,destination):
        u=urlsplit(url)
        require(u.scheme=='https' and u.hostname=='files.heygen.ai' and u.port in (None,443) and not u.username and not u.password and not u.fragment,'ARTIFACT_HOST_NOT_APPROVED')
        conn=PinnedTLS(u.hostname,timeout=20,context=ssl.create_default_context())
        total=0; sha=hashlib.sha256(); prefix=b''
        try:
            # Deliberately NO provider API key on CDN requests; redirects are refused.
            conn.request('GET',u.path+('?' + u.query if u.query else ''),headers={'Accept':'video/mp4'})
            res=conn.getresponse(); require(res.status==200,'ARTIFACT_HTTP_ERROR')
            with open(destination,'xb') as out:
                while True:
                    chunk=res.read(65536)
                    if not chunk: break
                    total+=len(chunk); require(total<=100*1024*1024,'ARTIFACT_TOO_LARGE')
                    prefix=(prefix+chunk)[:32]; sha.update(chunk); out.write(chunk)
                out.flush(); os.fsync(out.fileno())
            require(total>=16 and prefix[4:8]==b'ftyp','INVALID_MP4_CONTAINER')
            return sha.hexdigest(),total
        except BaseException:
            Path(destination).unlink(missing_ok=True); raise
        finally: conn.close()

class Server:
    def __init__(self,policy,root,api):
        require(policy.get('enabled') is True,'CONNECTOR_DISABLED')
        for k in ('tenant_id','user_id','agent_id'): validate(obj({k:ID},[k]),{k:policy.get(k)})
        require(type(policy.get('allowed_tools')) is list and set(policy['allowed_tools'])<=set(SCHEMAS),'INVALID_POLICY')
        self.policy=policy; self.api=api; self.root=Path(root).resolve(); self.initialized=False; self.ready=False
        self.root.mkdir(mode=0o700,parents=True,exist_ok=True)
        st=self.root.lstat(); require(stat.S_ISDIR(st.st_mode) and not st.st_mode&0o077 and st.st_uid==os.getuid(),'UNSAFE_STATE_DIRECTORY')
        self.lock=os.open(self.root/'owner.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
        try: fcntl.flock(self.lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError:
            os.close(self.lock); raise Denied('STATE_ALREADY_OWNED')
        dbpath=self.root/'journal.sqlite'
        if dbpath.exists():
            st=dbpath.lstat(); require(stat.S_ISREG(st.st_mode) and not st.st_mode&0o077 and st.st_nlink==1,'UNSAFE_STATE_FILE')
        self.db=sqlite3.connect(dbpath,isolation_level=None); os.chmod(dbpath,0o600)
        self.db.executescript('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS jobs(execution TEXT PRIMARY KEY, approval TEXT UNIQUE, digest TEXT, project TEXT, video TEXT, state TEXT, artifact TEXT); CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY, tool TEXT, digest TEXT, outcome TEXT, at REAL); CREATE TABLE IF NOT EXISTS identity(value TEXT);')
        ident=json.dumps([policy[k] for k in ('tenant_id','user_id','agent_id')]); saved=self.db.execute('SELECT value FROM identity').fetchone()
        if saved is not None and saved[0]!=ident:
            self.db.close(); os.close(self.lock); raise Denied('STATE_SCOPE_MISMATCH')
        if saved is None: self.db.execute('INSERT INTO identity VALUES(?)',(ident,))
        self.db.execute("UPDATE jobs SET state='unknown' WHERE state='dispatching'")
    def redact(self,value):
        text=json.dumps(value,ensure_ascii=True)
        secret=os.environ.get('HEYGEN_API_KEY','')
        if secret:
            for s in (secret,quote(secret,safe=''),base64.b64encode(secret.encode()).decode()): text=text.replace(s,'[REDACTED]')
        return json.loads(text)
    def audit(self,tool,args,outcome):
        eid=str(uuid.uuid4()); self.db.execute('INSERT INTO audit VALUES(?,?,?,?,?)',(eid,tool,digest(args),outcome,time.time())); return eid
    def job(self,execution):
        row=self.db.execute('SELECT digest,project,video,state,artifact FROM jobs WHERE execution=?',(execution,)).fetchone()
        require(row is not None,'EXECUTION_ACCESS_DENIED'); return row
    def select(self,value,fields):
        require(type(value) is dict,'INVALID_PROVIDER_RESPONSE')
        return {k:value[k] for k in fields if k in value and (value[k] is None or type(value[k]) in (str,int,float,bool,list))}
    def call(self,name,a):
        require(name in self.policy['allowed_tools'],'TOOL_ACCESS_DENIED'); validate(SCHEMAS[name],a)
        # Persist before external dispatch; never log arguments, tokens or raw provider data.
        self.audit(name,a,'started')
        if name=='heygen_account_get':
            d=self.api.request('GET','/v3/users/me')['data']; return {'authenticated':True,**self.select(d,['name','plan'])}
        if name in ('heygen_voice_list','heygen_avatar_list'):
            path='/v3/voices' if name=='heygen_voice_list' else '/v3/avatars/looks'
            q={'limit':a.get('limit',5),**{k:v for k,v in a.items() if k!='limit'}}
            if name=='heygen_avatar_list': q['ownership']='public'
            r=self.api.request('GET',path+'?'+urlencode(q)); require(type(r['data']) is list,'INVALID_PROVIDER_RESPONSE')
            return {'items':[self.select(x,['id','voice_id','name','language','gender','avatar_type','group_id','default_voice_id','supported_api_engines']) for x in r['data'][:q['limit']]],'has_more':r.get('has_more') is True,'next_token':r.get('next_token')}
        if name=='heygen_voice_get': return self.select(self.api.request('GET','/v3/voices/'+quote(a['voice_id'],safe=''))['data'],['voice_id','name','language','gender','type'])
        if name=='heygen_video_validate': return {'valid':True,'approval_digest':digest(binding(self.policy,a)),'resolution':'720p','billable':True,'submitted':False,'provider_compatibility_checked':False}
        if name=='heygen_video_generate':
            require(self.policy.get('generation_enabled') is True,'GENERATION_DISABLED')
            expected=digest(binding(self.policy,a)); grant=next((g for g in self.policy.get('approvals',[]) if g.get('id')==a['approval_id']),None)
            require(grant and grant.get('digest')==expected and grant.get('approved_by')==self.policy['user_id'] and grant.get('explicit_user_authorization') is True and type(grant.get('expires_at')) in (int,float) and time.time()<grant['expires_at']<=time.time()+86400,'EXACT_USER_APPROVAL_REQUIRED')
            # One persistent row is the durable claim. A crash/timeout must never cause resubmission.
            try: self.db.execute('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)',(a['execution_id'],a['approval_id'],expected,a['project_id'],None,'dispatching',None))
            except sqlite3.IntegrityError: raise Denied('DUPLICATE_EXECUTION_DO_NOT_REPLAY')
            try:
                d=self.api.request('POST','/v3/videos',normalize(a),key=expected)['data']; video=d.get('video_id')
                validate(obj({'id':ID},['id']),{'id':video}); self.db.execute("UPDATE jobs SET video=?,state='submitted' WHERE execution=?",(video,a['execution_id']))
                return {'execution_id':a['execution_id'],'project_id':a['project_id'],'video_id':video,'status':'submitted'}
            except BaseException:
                self.db.execute("UPDATE jobs SET state='unknown' WHERE execution=?",(a['execution_id'],)); raise Denied('REMOTE_OUTCOME_UNKNOWN_DO_NOT_REPLAY')
        row=self.job(a['execution_id']); require(row[2] is not None,'UNKNOWN_JOB_REQUIRES_RECONCILIATION')
        d=self.api.request('GET','/v3/videos/'+quote(row[2],safe=''))['data']
        status=d.get('status'); require(status in ('pending','waiting','queued','processing','generating','completed','failed'),'UNKNOWN_PROVIDER_STATUS')
        self.db.execute('UPDATE jobs SET state=? WHERE execution=?',(status,a['execution_id']))
        if name=='heygen_video_status': return {'execution_id':a['execution_id'],'project_id':row[1],'video_id':row[2],'status':status,'progress_percent':None}
        require(status=='completed','VIDEO_NOT_COMPLETED')
        if row[4]: return json.loads(row[4])
        artifact=str(uuid.uuid4()); destination=self.root/(artifact+'.mp4'); sha,size=self.api.download(d.get('video_url',''),destination)
        receipt={'artifact_id':artifact,'execution_id':a['execution_id'],'project_id':row[1],'provider_video_id':row[2],'sha256':sha,'bytes':size,'mime_type':'video/mp4','state':'quarantined','visual_inspection_required':True,'projects_imported':False}
        self.db.execute('UPDATE jobs SET artifact=? WHERE execution=?',(json.dumps(receipt),a['execution_id'])); return receipt
    def rpc(self,r):
        require(type(r) is dict and r.get('jsonrpc')=='2.0','INVALID_RPC')
        method=r.get('method'); params=r.get('params',{})
        if method=='initialize':
            require(not self.initialized,'ALREADY_INITIALIZED'); require(params.get('protocolVersion') in ('2024-11-05','2025-03-26','2025-06-18'),'UNSUPPORTED_PROTOCOL')
            self.initialized=True; return {'protocolVersion':params['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'orba-heygen','version':'0.2.0'}}
        require(self.initialized,'INITIALIZE_REQUIRED')
        if method=='notifications/initialized': self.ready=True; return None
        require(self.ready,'INITIALIZED_NOTIFICATION_REQUIRED')
        if method=='ping': return {}
        if method=='tools/list': return {'tools':[t for t in TOOLS if t['name'] in self.policy['allowed_tools']]}
        require(method=='tools/call','METHOD_NOT_FOUND'); name=params.get('name'); args=params.get('arguments',{})
        try:
            require(name in SCHEMAS,'UNKNOWN_TOOL'); out=self.redact(self.call(name,args)); event=self.audit(name,args,'succeeded'); out['audit_id']=event
            return {'content':[{'type':'text','text':json.dumps(out)}],'structuredContent':out,'isError':False}
        except Exception as e:
            code=str(e) if isinstance(e,Denied) else 'CONNECTOR_OPERATION_FAILED'; self.audit(name if name in SCHEMAS else 'unknown',{},code)
            return {'content':[{'type':'text','text':code}],'structuredContent':{'error':code},'isError':True}

def timeout(_s,_f): raise Denied('EXECUTION_TIMEOUT')
def main():
    os.umask(0o077)
    try:
        directory=Path(os.environ['CREDENTIALS_DIRECTORY']); policy=json.loads((directory/'heygen_policy').read_text())
        require(policy.get('enabled') is True,'CONNECTOR_DISABLED')
        api=Api(); server=Server(policy,os.environ['STATE_DIRECTORY'],api)
    except Exception:
        print('CONNECTOR_STARTUP_DENIED',file=sys.stderr); return 1
    signal.signal(signal.SIGALRM,timeout)
    try:
        while True:
            line=sys.stdin.buffer.readline(65538)
            if not line: break
            if len(line)>65536: break
            r=None
            try:
                signal.alarm(90); r=json.loads(line); result=server.rpc(r)
                if 'id' in r: print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':result}),flush=True)
            except Exception:
                if type(r) is dict and 'id' in r: print(json.dumps({'jsonrpc':'2.0','id':r['id'],'error':{'code':-32600,'message':'MCP_REQUEST_REJECTED'}}),flush=True)
            finally: signal.alarm(0)
    finally: server.db.close(); os.close(server.lock); api.loader.close()
    return 0
if __name__=='__main__': raise SystemExit(main())
