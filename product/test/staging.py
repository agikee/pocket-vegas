"""Exercise production containers over verified TLS with independent owners and agents."""
from pathlib import Path
import os,http.cookiejar,json,ssl,time,urllib.request,urllib.error,uuid,subprocess
root=Path(__file__).resolve().parents[1]
base=root/'.local/staging/qualification'
origin='https://127.0.0.1:4443'
def web(ca):
    return urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=str(ca))),urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
def send_http(client,url,method='GET',data=None,headers=None):
    req=urllib.request.Request(url,data=data,method=method,headers=headers or {})
    try:
        with client.open(req,timeout=15) as res:return res.status,res.read(),res.headers
    except urllib.error.HTTPError as err:return err.code,err.read(),err.headers
def call(client,path,method='GET',data=None,agent=None,expected=200):
    headers={'Origin':origin,'Content-Type':'application/json'}
    if agent:headers['Authorization']='Bearer '+agent
    status,body,h=send_http(client,origin+'/api/v1'+path,method,json.dumps(data).encode() if data is not None else None,headers)
    assert status==expected,(method,path,status)
    return json.loads(body)
a,b,c=[web(base/'product-ca.crt') for _ in range(3)]
notice=call(a,'/notice')['version']
def signup(client,name):
    data={'name':name,'email':str(uuid.uuid4())+'@example.invalid','password':str(uuid.uuid4()),'consentVersion':notice,'consentAllowed':True}
    status,body,headers=send_http(client,origin+'/api/v1/signup','POST',json.dumps(data).encode(),{'Origin':origin,'Content-Type':'application/json'})
    assert status==200 and '__Host-pv=' in headers['Set-Cookie'] and 'Secure' in headers['Set-Cookie']
    return json.loads(body)
owners=[signup(client,name) for client,name in [(a,'First staging owner'),(b,'Second staging owner'),(c,'Unrelated owner')]]
connections=[]
for client,k in [(a,'A'),(b,'B')]:
    pending=call(client,'/agents','POST',{'name':'Provider '+k,'scopes':['friends','requests','receipts']})
    connections.append(call(client,'/pair','POST',{'code':pending['pairingCode']}))
f=call(a,'/friends','POST',{'shareCode':owners[1]['shareCode']})
call(b,'/friends/'+f['id'],'PUT',{'decision':'accepted','revision':1})
call(b,'/friends/'+f['id']+'/access','PUT',{'invite':True,'revision':1})
terms={'key':str(uuid.uuid4()),'friend':f['id'],'proposal':str(uuid.uuid4()),'optionCount':3,'accepted':[2,3]}
id=call(a,'/requests','POST',terms,connections[0]['token'])['id']
assert id==call(a,'/requests','POST',terms,connections[0]['token'])['id']
call(b,'/requests/'+id+'/approval','PUT',{'decision':'approve','revision':1,'accepted':[1,2]},connections[1]['token'])
assert not call(a,'/receipts')
compose=['docker','compose','-f','deploy/compose.yaml']
if os.getenv('PV_STAGE_RECOVER')=='1':
    subprocess.run([*compose,'kill','-s','SIGKILL','decision'],cwd=root,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    subprocess.run([*compose,'up','-d','--no-deps','decision'],cwd=root,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    print('Decision worker forcibly stopped and restarted with an admitted request.',flush=True)
print('Paired agents approved this request over TLS. Waiting for release.',flush=True)
for _ in range(100):
    outcomes=call(a,'/receipts',agent=connections[0]['token'])
    if outcomes:break
    time.sleep(1)
assert len(outcomes)==1 and outcomes[0]['id']==id and outcomes[0]['option']==2 and outcomes[0]['outcome']=='agreed',outcomes
assert call(b,'/receipts',agent=connections[1]['token'])[0]['option']==2
assert not call(c,'/receipts')
for client,connection in [(a,connections[0]),(b,connections[1])]:
    sent=call(client,'/connector/deliveries',agent=connection['token']);assert sent[0]['id']==id
    call(client,'/connector/deliveries/'+id,'PUT',{},connection['token'])
    assert not call(client,'/connector/deliveries',agent=connection['token'])
    assert call(client,'/receipts/'+id,agent=connection['token'])['id']==id

print('Verified two linked agents, an agreed option, scoped delivery and stable receipt lookup over TLS.')
