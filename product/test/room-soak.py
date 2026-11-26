"""Synthetic overlapping room qualification in an isolated private Compose project."""
from concurrent.futures import ThreadPoolExecutor
from collections import Counter
from pathlib import Path
from threading import Event, Thread
import json
import math
import os
import subprocess
import time
import uuid
import stage_client as stage

assert os.environ['COMPOSE_PROJECT_NAME'].startswith('room-soak-')
stage.origin='https://127.0.0.1:4444'
ca=stage.base/'product-ca.crt'
phrase=b'pv-private-phrase-'
def docker(*args,**kwargs):
    return subprocess.check_output(['docker',*args],**kwargs)
def sql(query):
    return docker('compose','exec','-T','db','psql','-XqAt','-v','ON_ERROR_STOP=1','-U','pv_admin',
                  '-d','pocketvegas','-c',query,text=True).strip()
def owner(name):
    http=stage.web(ca)
    info=stage.signup(http,name)
    agent=stage.call(http,'/agents','POST',{'name':'Synthetic host','scopes':['requests','receipts','friends']})
    token=stage.call(http,'/pair','POST',{'code':agent['pairingCode']})['token']
    stage.call(http,'/me/incoming-agent','PUT',{'agentId':agent['id']})
    return http,info,token
def pair(label):
    left,right=owner(label+' A'),owner(label+' B')
    f=stage.call(left[0],'/friends','POST',{'shareCode':right[1]['shareCode']})['id']
    stage.call(right[0],'/friends/'+f,'PUT',{'decision':'accepted','revision':1})
    stage.call(right[0],'/friends/'+f+'/access','PUT',{'invite':True,'revision':1})
    return left,right,f

pairs=[pair('First'),pair('Second')]
rooms={}
participants={}
seen=[{} for _ in range(8)]
stop=Event()
errors=[]
def observe(index,http,token):
    try:
        while not stop.is_set():
            if token is None:
                results=[(stage.call(http,'/receipts'),time.time())]
            else:
                results=[]
                for job,(pair_index,start,seats,count) in list(participants.items()):
                    if pair_index!=index//4 or count==7 or job in seen[index] or time.time()-start<55:continue
                    view=stage.call(http,'/receipts',agent=seats[(index%4)//2])
                    observed=time.time()
                    assert all(row['id']==job for row in view)
                    results.append((view,observed))
            for view,observed in results:
                assert phrase not in json.dumps(view).encode()
                for receipt in view:
                    assert set(receipt)=={'id','proposal','friend','option','outcome'}
                    assert receipt['option']==2 and receipt['outcome']=='agreed'
                    seen[index].setdefault(receipt['id'],observed)
            stop.wait(.15)
    except Exception as error:
        errors.append(type(error).__name__)
readers=[]
for i,(left,right,_) in enumerate(pairs):
    for j,(http,_,token) in enumerate([left,right]):
        for k in range(2):
            reader=Thread(target=observe,args=(i*4+j*2+k,http if not k else stage.web(ca),token if k else None),daemon=True)
            readers.append(reader);reader.start()

def admit(pair_index,count):
    left,right,f=pairs[pair_index]
    http=stage.web(ca)
    proposal=str(uuid.uuid4())
    terms={'key':proposal,'proposal':proposal,'friend':f,'optionCount':count,'accepted':[1,2]}
    job,sender,receiver=stage.scoped_request(http,terms,left[2],right[2])
    stage.call(http,'/requests/'+job+'/approval','PUT',{'decision':'approve','revision':1,'accepted':[2,3]},receiver)
    participants[job]=(pair_index,time.time(),(sender,receiver),count)
    return job,(pair_index,count,proposal)
def guests():
    return sum(sum(line.rstrip().endswith(' /app/src/room/guest.js')
                   for line in docker('top',worker,'-eo','pid,args',text=True).splitlines()) for worker in workers)

workers=docker('compose','ps','-q','room',text=True).split()
assert len(workers)==2
start=time.monotonic()
stop_at=start+600
next_wave=start
pending={}
wave=0
peak_slots=peak_guests=0
restarted=False
with ThreadPoolExecutor(max_workers=6) as pool:
    while time.monotonic()<stop_at:
        assert not errors,errors
        now=time.monotonic()
        if now>=next_wave:
            # Saturate one pair while the other continues to arrive. Two slow
            # rooms deliberately outlive their cutoff. Other long turns are withdrawn.
            kinds=[(0,3),(0,3),(0,7 if wave%7==1 else 3),(1,8 if wave in (2,22) else 4)]
            for future in [pool.submit(admit,*kind) for kind in kinds]:
                job,details=future.result()
                rooms[job]=details
                if details[1]==7:pending[job]=now+3
            wave+=1
            next_wave+=10
        for job,when in list(pending.items()):
            if now>=when:
                stage.call(stage.web(ca),'/requests/'+job+'/approval','PUT',{'revision':2,'decision':'withdraw'},participants[job][2][0])
                del pending[job]
        load=int(sql('SELECT count(*) FROM pv.room_slots WHERE backend IS NOT NULL'))
        peak_slots=max(peak_slots,load)
        active=guests()
        peak_guests=max(peak_guests,active)
        assert load<=4 and active<=4
        if not restarted and now-start>=170 and load>=2:
            chosen=next((w for w in workers if '/app/src/room/guest.js' in docker('top',w,'-eo','pid,args',text=True)),None)
            if chosen:
                docker('kill','--signal','KILL',chosen);docker('start',chosen)
                restarted=True
        time.sleep(.25)
assert wave==60 and len(rooms)==240,('incomplete workload',wave,len(rooms))
assert restarted and not pending
print('Ten-minute admission window complete. Draining scheduled releases.',flush=True)
release={i:float(t) for i,t in (line.split('|') for line in sql('SELECT id,extract(epoch FROM release_at) FROM pv.requests').splitlines())}
expected=[{i for i,(p,k,_) in rooms.items() if p==n and k!=7} for n in range(2)]
while time.time()<max(release.values())+5 and any(set(x)!=expected[i//4] for i,x in enumerate(seen)):
    time.sleep(.1)
stop.set()
for reader in readers:reader.join(5)
assert not errors
lags=[]
for idx,observed in enumerate(seen):
    assert set(observed)==expected[idx//4]
    offsets=sorted((t-release[i])*1000 for i,t in observed.items())
    assert min(offsets)>=0
    lags.append(round(offsets[math.ceil(.95*len(offsets))-1],1))
assert max(lags)<=1000,lags
logs=docker('compose','logs','--no-color')
assert phrase not in logs
events=[]
for line in logs.splitlines():
    _,sep,msg=line.partition(b' | ')
    if sep and msg.strip().startswith(b'{'):
        data=json.loads(msg)
        if 'event' in data:events.append(data)
claims=[e['room'] for e in events if e['event']=='claim']
spawned={e['room'] for e in events if e['event']=='spawn'}
ends=[e for e in events if e['event']=='end']
assert len(set(claims))==len(claims) and set(claims)<=rooms.keys()
assert not any(e['event']=='invalid' for e in events)
assert all(e['turns']==4 for e in ends if e['reason']=='completed')
completed={e['room'] for e in ends if e['reason']=='completed'}
expected_slow={i for i,(_,count,_) in rooms.items() if count==8}
timeouts={e['room'] for e in ends if e['reason'] in ('deadline','authority') and e['room'] in expected_slow}
assert timeouts==expected_slow
for i in range(2):
    # Observe continued progress rather than just one isolated completion.
    assert len([j for j in completed if rooms[j][0]==i])>=len(expected[i])*.8
assert phrase not in docker('compose','exec','-T','db','pg_dump','-U','pv_admin','--data-only','pocketvegas')
assert sql('SELECT (SELECT count(*) FROM pv.room_jobs),(SELECT count(*) FROM pv.answers),(SELECT count(*) FROM pv.room_slots WHERE backend IS NOT NULL)')=='0|0|0'
assert guests()==0
# Scoped outcomes must never be copied to a connection-wide delivery journal.
for left,right,_ in pairs:
    for http,_,token in (left,right):
        assert not stage.call(http,'/connector/deliveries',agent=token)
        assert not stage.call(http,'/receipts',agent=token)
def p95(values):
    return round(sorted(values)[math.ceil(.95*len(values))-1],1)
reasons=Counter(e['reason'] for e in ends)
unclaimed=set(rooms)-set(claims)
result=dict(seconds=600,admitted=len(rooms),claimed=len(claims),started=len(spawned),terminations=reasons,
            roomsLostOnWorkerRestart=len(set(claims)-{e['room'] for e in ends}),
            expiredUnclaimed=sum(rooms[i][1]!=7 for i in unclaimed),
            withdrawnUnclaimed=sum(rooms[i][1]==7 for i in unclaimed),
            withdrawn=sum(k==7 for _,k,_ in rooms.values()),eligible=sum(map(len,expected)),
            peakSlotsSampled=peak_slots,peakGuestsSampled=peak_guests,
            startupP95ms=p95([e['startupMs'] for e in ends if e['startupMs']]),
            peakGuestMiB=round(max(e['rss'] for e in ends)/1048576,1),
            queueP95ms=p95([e['queueMs'] for e in ends]),turns=sum(e['event']=='dispatch' for e in events),
            receiptP95ms=lags,foreignPhrases=0)
assert peak_guests>=2 and reasons['completed'] and result['roomsLostOnWorkerRestart'] and result['withdrawn']
print(json.dumps(result),flush=True)
Path('result.json').write_text(json.dumps(result,indent=2))
