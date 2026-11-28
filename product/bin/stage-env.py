"""Initialize independent credentials for a fresh, loopback HTTPS staging project."""
import os
from pathlib import Path
import secrets
root=Path(__file__).resolve().parents[1]/'.local'/'staging'
os.umask(0o077)
if root.exists():
    required={'db','admin','api','decision','room','model'}
    if all((root/(n+'.env')).is_file() for n in required):
        print('Staging credentials already initialized')
        raise SystemExit(0)
    raise SystemExit('Incomplete credentials directory. Inspect .local/staging before continuing.')
root.mkdir(mode=0o700,parents=True)
passwords={k:secrets.token_hex(32) for k in ['admin','api','decision','room']}
def store(name,values):
    with (root/(name+'.env')).open('x') as f:
        for k,v in values.items():
            if any(c in v for c in '\r\n'): raise ValueError('Invalid configuration')
            f.write(f'{k}={v}\n')
store('db',{'POSTGRES_USER':'pv_admin','POSTGRES_DB':'pocketvegas','POSTGRES_PASSWORD':passwords['admin'],
            **{'PV_'+k.upper()+'_PASSWORD':v for k,v in passwords.items() if k!='admin'}})
for role,password in passwords.items():
    login='pv_admin' if role=='admin' else role+'_login'
    settings={'PV_'+role.upper()+'_DATABASE_URL':'postgres://'+login+':'+password+'@db/pocketvegas'}
    if role=='api':settings.update(PV_ORIGIN='https://127.0.0.1:4443',PV_BIND='0.0.0.0',PV_PORT='4410')
    store(role,settings)
store('model',{k:os.getenv(k,'') for k in ('PV_OPENAI_API_KEY','PV_ANTHROPIC_API_KEY')})
print('Created independent staging credentials in .local/staging')
