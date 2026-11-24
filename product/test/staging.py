"""Exercise the private staging deployment over verified TLS."""
from stage_client import base, call, origin, root, signup, web, scoped_request
import os, subprocess, time, uuid
a,b,c=[web(base/'product-ca.crt') for _ in range(3)]
owners=[signup(client,name) for client,name in [(a,'First staging owner'),(b,'Second staging owner'),(c,'Unrelated owner')]]
connections=[]
for client,k in [(a,'A'),(b,'B')]:
    pending=call(client,'/agents','POST',{'name':'Provider '+k,'scopes':['friends','requests','receipts']})
    connections.append(call(client,'/pair','POST',{'code':pending['pairingCode']}))
call(b,'/me/incoming-agent','PUT',{'agentId':connections[1]['agent']['id']})
f=call(a,'/friends','POST',{'shareCode':owners[1]['shareCode']})
call(b,'/friends/'+f['id'],'PUT',{'decision':'accepted','revision':1})
call(b,'/friends/'+f['id']+'/access','PUT',{'invite':True,'revision':1})
terms={'key':str(uuid.uuid4()),'friend':f['id'],'proposal':str(uuid.uuid4()),'optionCount':3,'accepted':[2,3]}
id,sender,receiver=scoped_request(a,terms,connections[0]['token'],connections[1]['token'],check_retry=True)
call(b,'/requests/'+id+'/approval','PUT',{'decision':'approve','revision':1,'accepted':[1,2]},receiver)
assert not call(a,'/receipts')
compose=['docker','compose','-f','deploy/compose.yaml']
if os.getenv('PV_STAGE_RECOVER')=='1':
    subprocess.run([*compose,'kill','-s','SIGKILL','decision'],cwd=root,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    subprocess.run([*compose,'up','-d','--no-deps','decision'],cwd=root,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    print('Decision worker forcibly stopped and restarted with an admitted request.',flush=True)
print('Paired agents approved this request over TLS. Waiting for release.',flush=True)
for _ in range(100):
    outcomes=call(a,'/receipts',agent=sender)
    if outcomes:break
    time.sleep(1)
assert len(outcomes)==1 and outcomes[0]['id']==id and outcomes[0]['option']==2 and outcomes[0]['outcome']=='agreed',outcomes
assert call(b,'/receipts',agent=receiver)[0]['option']==2
assert not call(c,'/receipts')
for browser,connection,room in [(a,connections[0],sender),(b,connections[1],receiver)]:
    assert not call(browser,'/connector/deliveries',agent=connection['token'])
    assert not call(browser,'/receipts',agent=connection['token'])
    assert call(browser,'/receipts/'+id,agent=room)['id']==id
print('Both scoped participants retrieved the agreed result. Paired connection feeds stayed empty.')
