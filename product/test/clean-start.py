"""Verify the documented command in an empty authorized copy of product sources."""
from pathlib import Path
import http.cookiejar,json,os,shutil,socket,subprocess,tempfile,urllib.request,uuid
src=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='pv-clean-',dir='/tmp') as tmp:
    dest=Path(tmp)
    for name in ['src','connector','bin','db','public']:
        shutil.copytree(src/name,dest/name,ignore=shutil.ignore_patterns('__pycache__'))
    for name in ['package.json','package-lock.json']:shutil.copyfile(src/name,dest/name)
    with socket.socket() as port_source:
        port_source.bind(('127.0.0.1',0));port=port_source.getsockname()[1]
    origin='http://127.0.0.1:'+str(port)
    env={k:v for k,v in os.environ.items() if not k.startswith(('PV_','PG')) and k!='NODE_ENV'}
    env.update(PV_ORIGIN=origin,PV_PORT=str(port))
    def run(script):
        r=subprocess.run(['npm','run',script],cwd=dest,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        if r.returncode:raise RuntimeError('Failed '+script+'\n'+r.stdout[-1200:])
        return r.stdout
    client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def call(path,body=None,method=None):
        req=urllib.request.Request(origin+'/api/v1'+path,method=method,data=json.dumps(body).encode() if body else None,headers={'Content-Type':'application/json','Origin':origin})
        with client.open(req,timeout=5) as r:return json.load(r)
    try:
        run('up');assert run('status').count(' running')==3
        assert call('/health')['ready']
        notice=call('/notice')
        identity=call('/signup',{'name':'Clean setup','email':str(uuid.uuid4())+'@example.invalid','password':str(uuid.uuid4()),
            'handle':'owner_'+uuid.uuid4().hex,'termsVersion':notice['termsVersion'],'privacyVersion':notice['privacyVersion'],
            'agreementAccepted':True,'consentVersion':notice['version'],'consentAllowed':True})
        call('/consent',{'version':notice['version'],'allowed':False,'revision':identity['consent']['revision']},method='PUT')
        first=(dest/'.local/services.json').read_text()
        run('up');assert first==(dest/'.local/services.json').read_text()
        run('down');assert run('status').count(' stopped')==3
        run('up');assert call('/me')['id']==identity['id']
        print('Clean npm run up initialized three services. Repeated up preserved PIDs. Down/up restored the same authenticated owner.')
    finally:run('down')
