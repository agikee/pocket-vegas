"""Exercise production containers over verified TLS with independent owners and agents."""
from pathlib import Path
import secrets
import http.cookiejar,json,ssl,urllib.request,urllib.error,uuid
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
def signup(client,name):
    notice=call(client,'/notice')
    data={'name':name,'email':str(uuid.uuid4())+'@example.invalid','password':str(uuid.uuid4()),'handle':'owner_'+uuid.uuid4().hex,
          'termsVersion':notice['termsVersion'],'privacyVersion':notice['privacyVersion'],'agreementAccepted':True,
          'consentVersion':notice['version'],'consentAllowed':True}
    status,body,headers=send_http(client,origin+'/api/v1/signup','POST',json.dumps(data).encode(),{'Origin':origin,'Content-Type':'application/json'})
    assert status==200 and '__Host-pv=' in headers['Set-Cookie'] and 'Secure' in headers['Set-Cookie']
    return json.loads(body)

def scoped_request(client,terms,sender,receiver,check_retry=False):
    """Synthetic dispatcher for one room. Keep both participant bearers out of reports."""
    ctl='/connector/conversations/'
    start={'kind':'request','binding':secrets.token_urlsafe(32),'input':terms}
    participant=call(client,ctl+'start','POST',start,sender)
    if check_retry:
        assert participant==call(client,ctl+'start','POST',start,sender)
    selected=call(client,ctl+'receive','POST',
                  {'id':participant['id'],'kind':'request','binding':secrets.token_urlsafe(32)},receiver)
    assert participant['id']==selected['id'] and participant['token']!=selected['token']
    return participant['id'],participant['token'],selected['token']

def paired_owner(ca,name):
    http=web(ca)
    info=signup(http,name)
    agent=call(http,'/agents','POST',{'name':'Synthetic host','scopes':['requests','receipts','friends']})
    token=call(http,'/pair','POST',{'code':agent['pairingCode']})['token']
    call(http,'/me/incoming-agent','PUT',{'agentId':agent['id']})
    return http,info,token
def synthetic_friendship(ca,label):
    left,right=paired_owner(ca,label+' A'),paired_owner(ca,label+' B')
    f=call(left[0],'/friends','POST',{'shareCode':right[1]['shareCode']})['id']
    call(right[0],'/friends/'+f,'PUT',{'decision':'accepted','revision':1})
    call(right[0],'/friends/'+f+'/access','PUT',{'invite':True,'revision':1})
    return left,right,f
