import copy,json,os,tempfile,time,unittest,base64
from unittest.mock import patch
from pathlib import Path
from server import Server,TOOLS,SCHEMAS,Denied,normalize,binding,digest,Api,validate,PinnedTLS

ARGS={'project_id':'project-a','execution_id':'exec-a','avatar_id':'look-a','voice_id':'voice-a','script':'A short approved test.'}
class Fake:
 def __init__(self): self.calls=[]; self.fail=False
 def request(self,method,path,body=None,key=None):
  self.calls.append((method,path,body,key))
  if method=='POST':
   if self.fail: raise TimeoutError()
   return {'data':{'video_id':'video-a','status':'waiting'}}
  if path.startswith('/v3/videos/'): return {'data':{'status':'completed','video_url':'https://files.heygen.ai/fixture.mp4'}}
  if path=='/v3/users/me': return {'data':{'name':'fixture-secret','api_key':'fixture-secret','email':'not-returned'}}
  if path.startswith('/v3/voices?') or path.startswith('/v3/avatars/looks?'): return {'data':[{'id':'look-a','voice_id':'voice-a','name':'sample'}],'has_more':False}
  return {'data':{'voice_id':'voice-a','name':'sample'}}
 def download(self,url,path):
  Path(path).write_bytes(b'\x00\x00\x00\x18ftypisomfixture'); return 'a'*64,19
class Tests(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory(); self.policy={'enabled':True,'generation_enabled':False,'tenant_id':'t','user_id':'u','agent_id':'a','allowed_tools':list(SCHEMAS)}; self.api=Fake(); self.s=Server(self.policy,self.temp.name,self.api)
  self.s.rpc({'jsonrpc':'2.0','method':'initialize','params':{'protocolVersion':'2025-03-26'}}); self.s.rpc({'jsonrpc':'2.0','method':'notifications/initialized'})
 def tearDown(self):
  self.s.db.close(); os.close(self.s.lock); self.temp.cleanup(); os.environ.pop('HEYGEN_API_KEY',None)
 def rpc(self,name,args): return self.s.rpc({'jsonrpc':'2.0','method':'tools/call','params':{'name':name,'arguments':args}})
 def grant(self):
  self.policy['generation_enabled']=True; self.policy['approvals']=[{'id':'approval-a','digest':digest(binding(self.policy,ARGS)),'approved_by':'u','explicit_user_authorization':True,'expires_at':time.time()+600}]
  return {**ARGS,'approval_id':'approval-a'}
 def test_discovery(self): self.assertEqual(len(self.s.rpc({'jsonrpc':'2.0','method':'tools/list'})['tools']),8)
 def test_readonly(self):
  for n,a in [('heygen_account_get',{}),('heygen_voice_list',{'limit':1}),('heygen_voice_get',{'voice_id':'voice-a'}),('heygen_avatar_list',{'limit':1})]: self.assertFalse(self.rpc(n,a)['isError'])
  self.assertTrue(all(c[0]=='GET' for c in self.api.calls))
 def test_validation_no_network(self): self.assertFalse(self.rpc('heygen_video_validate',ARGS)['isError']); self.assertEqual(self.api.calls,[])
 def test_no_generation_default(self): self.assertEqual(self.rpc('heygen_video_generate',{**ARGS,'approval_id':'x'})['structuredContent']['error'],'GENERATION_DISABLED'); self.assertEqual(self.api.calls,[])
 def test_exact_grant(self):
  args=self.grant(); args['script']='changed'; self.assertTrue(self.rpc('heygen_video_generate',args)['isError']); self.assertEqual(self.api.calls,[])
 def test_expired(self):
  args=self.grant(); self.policy['approvals'][0]['expires_at']=0; self.assertTrue(self.rpc('heygen_video_generate',args)['isError']); self.assertEqual(self.api.calls,[])
 def test_wrong_user(self):
  args=self.grant(); self.policy['approvals'][0]['approved_by']='other'; self.assertTrue(self.rpc('heygen_video_generate',args)['isError']); self.assertEqual(self.api.calls,[])
 def test_single_submission(self):
  args=self.grant(); self.assertFalse(self.rpc('heygen_video_generate',args)['isError']); self.assertTrue(self.rpc('heygen_video_generate',args)['isError']); self.assertEqual(len(self.api.calls),1)
 def test_unknown_no_replay(self):
  args=self.grant(); self.api.fail=True; self.assertTrue(self.rpc('heygen_video_generate',args)['isError']); self.assertTrue(self.rpc('heygen_video_generate',args)['isError']); self.assertEqual(len(self.api.calls),1); self.assertEqual(self.s.job('exec-a')[3],'unknown')
 def test_job_scope(self): self.assertTrue(self.rpc('heygen_video_status',{'execution_id':'foreign'})['isError']); self.assertEqual(self.api.calls,[])
 def test_grants(self):
  self.policy['allowed_tools']=[]; self.assertTrue(self.rpc('heygen_account_get',{})['isError']); self.assertEqual(self.api.calls,[])
 def test_invalid_fields(self):
  for patch in ({'callback_url':'https://bad.example'},{'script':'x'*501},{'avatar_id':'../../etc/passwd'},{'tenant_id':'other'},{'aspect_ratio':'4k'}): self.assertTrue(self.rpc('heygen_video_validate',{**ARGS,**patch})['isError'])
  self.assertEqual(self.api.calls,[])
 def test_secret_response_redaction(self):
  os.environ['HEYGEN_API_KEY']='fixture-secret'; result=self.rpc('heygen_account_get',{}); self.assertNotIn('fixture-secret',json.dumps(result)); self.assertNotIn('not-returned',json.dumps(result))
 def test_quarantine(self):
  self.rpc('heygen_video_generate',self.grant()); result=self.rpc('heygen_video_retrieve',{'execution_id':'exec-a'})['structuredContent']; self.assertEqual(result['state'],'quarantined'); self.assertFalse(result['projects_imported']); self.assertNotIn('https:',json.dumps(result)); self.assertEqual(result['project_id'],'project-a')
 def test_cdn_boundary(self):
  # Construct without loading any real credential; rejected before sockets open.
  api=Api.__new__(Api)
  for url in ['http://files.heygen.ai/a','https://127.0.0.1/a','https://evil.example/a','https://files.heygen.ai@evil.example/a']:
   with self.assertRaises(Denied): api.download(url,Path(self.temp.name)/'out')
 def test_single_owner(self):
  with self.assertRaises(Denied): Server(self.policy,self.temp.name,self.api)
 def test_disabled_startup(self):
  with self.assertRaises(Denied): Server({**self.policy,'enabled':False},self.temp.name,self.api)
 def test_private_dns_blocked_before_socket(self):
  with patch('socket.getaddrinfo',return_value=[(2,1,6,'',('127.0.0.1',443))]), patch('socket.create_connection') as connect:
   with self.assertRaises(Denied): PinnedTLS('files.heygen.ai').connect()
   connect.assert_not_called()
 def test_encoded_key_redaction(self):
  os.environ['HEYGEN_API_KEY']='fixture+secret'
  result=self.s.redact({'x':['fixture+secret','fixture%2Bsecret',base64.b64encode(b'fixture+secret').decode()]})
  self.assertEqual(result,{'x':['[REDACTED]']*3})
 def test_type_and_unknown_field_denials(self):
  for args in ({'limit':True},{'limit':0},{'limit':21},{'limit':'1'},{'token':[]},{'key':'forged'}):
   self.assertTrue(self.rpc('heygen_voice_list',args)['isError'])
  self.assertEqual(self.api.calls,[])
 def test_restart_marks_only_interrupted_claim_unknown(self):
  self.s.db.execute('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)',('interrupted','approval-z','a'*64,'p',None,'dispatching',None))
  self.s.db.close();os.close(self.s.lock);self.s=Server(self.policy,self.temp.name,self.api)
  self.assertEqual(self.s.job('interrupted')[3],'unknown');self.assertEqual(self.api.calls,[])
 def test_scope_change_rejected_on_reopen(self):
  self.s.db.close();os.close(self.s.lock)
  with self.assertRaisesRegex(Denied,'STATE_SCOPE_MISMATCH'): Server({**self.policy,'tenant_id':'other'},self.temp.name,self.api)
  self.s=Server(self.policy,self.temp.name,self.api)
 def test_audit_has_no_script_or_key(self):
  os.environ['HEYGEN_API_KEY']='fixture-secret'
  self.rpc('heygen_video_validate',ARGS)
  rows=self.s.db.execute('SELECT * FROM audit').fetchall()
  self.assertNotIn(ARGS['script'],json.dumps(rows));self.assertNotIn('fixture-secret',json.dumps(rows));self.assertEqual(len(rows),2)
if __name__=='__main__': unittest.main()
