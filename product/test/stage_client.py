"""Exercise production containers over verified TLS with independent owners and agents."""
from pathlib import Path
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
    data={'name':name,'email':str(uuid.uuid4())+'@example.invalid','password':str(uuid.uuid4()),'consentVersion':call(client,'/notice')['version'],'consentAllowed':True}
    status,body,headers=send_http(client,origin+'/api/v1/signup','POST',json.dumps(data).encode(),{'Origin':origin,'Content-Type':'application/json'})
    assert status==200 and '__Host-pv=' in headers['Set-Cookie'] and 'Secure' in headers['Set-Cookie']
    return json.loads(body)
