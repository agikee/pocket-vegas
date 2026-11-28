"""Run from the private staging VM. Uses synthetic owners and the real release clock."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
import subprocess
import time
import uuid
from stage_client import base, call, root, signup, web, scoped_request

compose=['docker','compose','-f','deploy/compose.yaml']
def service(*args, **kwargs):
    return subprocess.run([*compose,*args],cwd=root,check=True,**kwargs)
def sql(query):
    return service('exec','-T','db','psql','-XqAt','-U','pv_admin','-d','pocketvegas',
                   '-v','ON_ERROR_STOP=1','-c',query,capture_output=True,text=True).stdout.strip()
def account(name):
    client=web(base/'product-ca.crt')
    owner=signup(client,name)
    pair=call(client,'/agents','POST',{'name':'Staging adapter','scopes':['friends','requests','receipts']})
    token=call(client,'/pair','POST',{'code':pair['pairingCode']})['token']
    call(client,'/me/incoming-agent','PUT',{'agentId':pair['id']})
    return client,owner,token

service('exec','-T','room','node','-e','process.exit(process.env.PV_OPENAI_API_KEY||process.env.PV_ANTHROPIC_API_KEY ? 1 : 0)')
a,left,first=account('Burst sender')
b,right,second=account('Burst recipient')
outsider,_,other_token=account('Burst observer')
friend=call(a,'/friends','POST',{'shareCode':right['shareCode']})['id']
call(b,'/friends/'+friend,'PUT',{'decision':'accepted','revision':1})
call(b,'/friends/'+friend+'/access','PUT',{'invite':True,'revision':1})
leases={}
with ThreadPoolExecutor(max_workers=8) as executor:
    def submit(i):
        # Each thread uses its own HTTPS client with only the scoped agent credential.
        http=web(base/'product-ca.crt')
        proposal=str(uuid.uuid4())
        terms={'key':str(uuid.uuid4()),'proposal':proposal,'optionCount':3,'friend':friend,'accepted':[2,3]}
        receipt,sender,receiver=scoped_request(http,terms,first,second)
        leases[receipt]=(sender,receiver)
        route='/requests/'+receipt+'/approval'
        outcome='no_agreement' if i%10==1 else 'agreed'
        call(http,route,'PUT',{'revision':1,'decision':'approve','accepted':[1] if outcome=='no_agreement' else [2]},receiver)
        if i%10==0:
            withdrawal={'revision':2,'decision':'withdraw'}
            call(http,route,'PUT',withdrawal,sender)
            assert call(http,route,'PUT',withdrawal,sender)=={'withdrawn':True}
            outcome='withdrawn'
        return receipt,(proposal,outcome)
    batch=dict(executor.map(submit,range(100)))
    def schedules():
        rows=sql("SELECT id,extract(epoch FROM release_at) FROM pv.requests WHERE agent_a IN (SELECT id FROM pv.agents WHERE owner_id='"+str(uuid.UUID(left['id']))+"')")
        return {r:float(v) for r,v in (line.split('|') for line in rows.splitlines())}
    release=schedules()
    assert len(batch)==100 and set(batch)==set(release)
    eligible={i:item for i,item in batch.items() if item[1]!='withdrawn'}
    print('100 approvals submitted over HTTPS, including 10 withdrawals. Waiting for release.',flush=True)
    def observe(client,side,peer):
        seen={}
        while time.time()<max(release.values())+12:
            if side is None:
                view=call(client,'/receipts')
                timestamps={row['id']:time.time() for row in view}
            else:
                due=[id for id in eligible if id not in seen and release[id]<=time.time()+0.15]
                view=[]
                timestamps={}
                for id in due:
                    result=call(client,'/receipts',agent=leases[id][side])
                    timestamps[id]=time.time()
                    assert all(row['id']==id for row in result)
                    view.extend(result)
            observed=time.time()
            assert len({r['id'] for r in view})==len(view)
            for record in view:
                receipt=record['id']
                proposal,outcome=eligible[receipt]
                assert record=={'id':receipt,'proposal':proposal,'friend':peer,'outcome':outcome,
                                'option':2 if outcome=='agreed' else None}
                lag=timestamps[receipt]-release[receipt]
                assert lag>=0
                seen.setdefault(receipt,lag)
            if seen.keys()==eligible.keys(): return list(seen.values())
            time.sleep(.07 if observed>=min(release.values())-.3 else .3)
        raise RuntimeError('Missed a scheduled receipt')
    readers=[(a,None,right['name']),(b,None,left['name']),
             (web(base/'product-ca.crt'),0,right['name']),(web(base/'product-ca.crt'),1,left['name'])]
    lags=[task.result() for task in [executor.submit(observe,*args) for args in readers]]
    p95=[round(sorted(samples)[math.ceil(.95*len(samples))-1]*1000,1) for samples in lags]
    print('p95 HTTPS visibility lag (ms) for both owners and agents:',p95,flush=True)
    assert max(p95)<=1000
    sample=next(iter(eligible))
    assert not call(outsider,'/receipts')
    call(outsider,'/receipts/'+sample,agent=other_token,expected=404)
    assert int(sql("SELECT count(*) FROM pv.answers WHERE agent_id IN (SELECT id FROM pv.agents WHERE owner_id='"+str(uuid.UUID(left['id']))+"')"))==0

    # Hold three fresh approvals through their real release window and inspect
    # the operator signal before bringing the production worker back online.
    recovery=dict(executor.map(submit,[102,103,104]))
    end=max(schedules()[i] for i in recovery)
    service('stop','decision')
    try:
        time.sleep(max(0,end+.3-time.time()))
        assert call(a,'/health',expected=503)=={'ready':False}
        assert not any(r['id'] in recovery for r in call(a,'/receipts'))
        assert float(sql('SELECT oldest_due_s FROM pv.decision_health()'))>=5
    finally:
        service('up','-d','--no-deps','decision')
    for attempt in range(60):
        rows=call(a,'/receipts')
        recovered=[r for r in rows if r['id'] in recovery]
        if len(recovered)==3 and len({r['id'] for r in recovered})==3:break
        time.sleep(.2)
    else: raise RuntimeError('Recovery deadline exceeded')
    assert all(r['option']==2 for r in recovered)
    assert call(a,'/health')=={'ready':True}
    print('Recovered all three queued decisions after an overdue worker restart.',flush=True)
    subprocess.run(['sh','bin/check-backup.sh','--probe'],input=json.dumps(
        {'ownerAgent':leases[sample][0],'outsider':other_token,'id':sample}),text=True,cwd=root,check=True)
