import json,os,select,subprocess,sys
from pathlib import Path
base=Path('/opt/orba-heygen-connector/phase2')
p=subprocess.Popen([sys.executable,'-B',str(base/'server.py')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,env=os.environ.copy())
seq=0
secret=(Path(os.environ['CREDENTIALS_DIRECTORY'])/'heygen_api_key').read_text().strip()
def rpc(method,params={},notification=False):
 global seq
 seq+=1; request={'jsonrpc':'2.0','method':method,'params':params}
 if not notification: request['id']=seq
 p.stdin.write(json.dumps(request)+'\n'); p.stdin.flush()
 if notification: return
 assert select.select([p.stdout],[],[],95)[0],'RPC_TIMEOUT'
 line=p.stdout.readline(); assert line,'SERVER_CLOSED_PIPE'; assert secret not in line,'RESPONSE_SECURITY_FAILED'
 response=json.loads(line); assert response.get('id')==seq and 'error' not in response,'MCP_FAILED'; return response['result']
def call(name,args):
 r=rpc('tools/call',{'name':name,'arguments':args}); assert not r.get('isError'),r.get('structuredContent',{}).get('error','TOOL_FAILED'); return r['structuredContent']
try:
 init=rpc('initialize',{'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'orba-phase2-acceptance','version':'1'}})
 rpc('notifications/initialized',notification=True)
 tools=rpc('tools/list')['tools']; assert len(tools)==8
 account=call('heygen_account_get',{})
 voices=call('heygen_voice_list',{'limit':1}); assert voices['items']
 voiceid=voices['items'][0].get('voice_id') or voices['items'][0].get('id')
 selected=call('heygen_voice_get',{'voice_id':voiceid})
 avatars=call('heygen_avatar_list',{'limit':1}); assert avatars['items']
 avatarid=avatars['items'][0]['id']
 args={'project_id':'acceptance-project','execution_id':'acceptance-exec','avatar_id':avatarid,'voice_id':voiceid,'script':'This is a validation-only Orba test.'}
 validated=call('heygen_video_validate',args); assert validated['valid'] and not validated['submitted']
 denied=rpc('tools/call',{'name':'heygen_video_generate','arguments':{**args,'approval_id':'not-authorized'}})
 assert denied['isError'] and denied['structuredContent']['error']=='GENERATION_DISABLED'
 report={'protocol':init['protocolVersion'],'tools':[t['name'] for t in tools],'account_read':account['authenticated'],'voice_list_count':len(voices['items']),'voice_selection':bool(selected),'avatar_look_count':len(avatars['items']),'validation_without_submission':True,'generation_gate':'GENERATION_DISABLED','paid_requests':0,'transport':'actual child-process stdio MCP','customer_traffic':False}
 print(json.dumps(report)); Path(os.environ['STATE_DIRECTORY'],'live-acceptance.json').write_text(json.dumps(report,indent=2))
finally:
 p.stdin.close()
 try: p.wait(timeout=5)
 except subprocess.TimeoutExpired: p.kill(); p.wait()
