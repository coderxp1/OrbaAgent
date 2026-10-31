"""Not executed during Phase 2. Requires separately approved, root-provisioned credentials.
Run only in a NEW restricted systemd unit, never in the bridge/broker service.
The policy must authorize the exact tenant/user/agent/project/execution/request digest.
A new execution after an unknown outcome requires reconciliation, NOT rerunning this test.
"""
import json,os,select,subprocess,sys,time
from pathlib import Path

def main():
 directory=Path(os.environ['CREDENTIALS_DIRECTORY'])
 policy=json.loads((directory/'heygen_policy').read_text())
 request=json.loads((directory/'heygen_test_request').read_text())
 assert policy.get('enabled') is True and policy.get('generation_enabled') is True,'EXPLICIT_TEST_POLICY_REQUIRED'
 p=subprocess.Popen([sys.executable,'-B','/opt/orba-heygen-connector/phase2/server.py'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
 seq=0
 def rpc(method,params,notify=False):
  nonlocal seq
  seq+=1;r={'jsonrpc':'2.0','method':method,'params':params}
  if not notify:r['id']=seq
  p.stdin.write(json.dumps(r)+'\n');p.stdin.flush()
  if notify:return
  assert select.select([p.stdout],[],[],100)[0],'MCP_TIMEOUT_DO_NOT_RESUBMIT'
  response=json.loads(p.stdout.readline());assert response.get('id')==seq and 'error' not in response,'MCP_REJECTED'
  result=response['result']; assert not result.get('isError'),'OPERATION_FAILED_DO_NOT_RESUBMIT'
  return result
 def tool(name,args):return rpc('tools/call',{'name':name,'arguments':args})['structuredContent']
 try:
  rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'explicit-authorized-e2e','version':'1'}})
  rpc('notifications/initialized',{},True)
  tool('heygen_video_validate',{k:v for k,v in request.items() if k!='approval_id'})
  submitted=tool('heygen_video_generate',request)
  deadline=time.monotonic()+600
  while time.monotonic()<deadline:
   status=tool('heygen_video_status',{'execution_id':request['execution_id']})
   if status['status']=='failed':raise RuntimeError('PROVIDER_JOB_FAILED')
   if status['status']=='completed':break
   time.sleep(5)
  else:raise RuntimeError('POLL_TIMEOUT_RESUME_STATUS_ONLY')
  receipt=tool('heygen_video_retrieve',{'execution_id':request['execution_id']})
  receipt['test_result']='retrieved_pending_visual_review'
  Path(os.environ['STATE_DIRECTORY'],'e2e-receipt.json').write_text(json.dumps(receipt,indent=2))
  print(json.dumps({'result':'retrieved_pending_visual_review','artifact_id':receipt['artifact_id'],'sha256':receipt['sha256'],'projects_imported':False,'generation_operational_claim':False}))
 finally:
  p.stdin.close()
  try:p.wait(timeout=5)
  except subprocess.TimeoutExpired:p.kill();p.wait()
if __name__=='__main__':
 try:main()
 except Exception:print('AUTHORIZED_E2E_INCOMPLETE_DO_NOT_RESUBMIT',file=sys.stderr);sys.exit(1)
