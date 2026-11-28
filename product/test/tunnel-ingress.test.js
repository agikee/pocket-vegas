import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {request} from 'node:http';
import {join} from 'node:path';
import {cluster,service,client,cleanup,listenPort} from './harness.js';
import {createApp} from '../src/server.js';
import {productRoot} from '../src/db.js';
import {digest} from '../src/auth.js';
import {tunnelClientAddress} from '../src/tunnel.js';

function post(origin,socketPath,headers,body) {
  const payload=JSON.stringify(body);
  return new Promise((resolve,reject)=>{
    const req=request(new URL('/api/v1/login',origin),{method:'POST',socketPath,agent:false,
      headers:{Host:new URL(origin).host,Origin:origin,'Content-Type':'application/json',...headers}},
    async res=>{
      try{
        const chunks=[];
        for await(const chunk of res)chunks.push(chunk);
        resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks)),wait:Number(res.headers['retry-after'])});
      }catch(error){reject(error);}
    });
    req.on('error',reject);req.end(payload);
  });
}

test('separate tunnel visitors, shared addresses, and a direct TCP request use the intended login budgets',async t=>{
  const db=await cluster(t),api=db.pool('api'),admin=db.pool('admin');
  const {origin}=await service(t,api);
  const owner=await client(origin).signup('Visitor fixture');
  const account={email:owner.email,password:owner.password};
  const socket=join(db.dir,'cf.sock');
  const tunnel=createApp({pool:api,origin,clientAddress:tunnelClientAddress});
  tunnel.listen(socket);await once(tunnel,'listening');
  cleanup(t,()=>new Promise(done=>tunnel.close(done)));
  const full=async (key,hits)=>admin.query(`INSERT INTO pv.auth_limits(bucket,hits,resets_at)
    VALUES($1,$2,now()+interval '4 minutes') ON CONFLICT(bucket) DO UPDATE SET hits=EXCLUDED.hits,resets_at=EXCLUDED.resets_at`,[digest(key),hits]);
  const counts=async()=> (await admin.query('SELECT bucket,hits,xmin::text FROM pv.auth_limits ORDER BY bucket')).rows;
  const visitor=(address,credentials=account)=>post(origin,socket,{'cf-connecting-ip':address},credentials);
  const first='192.0.2.10',second='198.51.100.15';
  await full('ip:'+first,120);
  const blocked=await visitor(first);
  assert.equal(blocked.status,429);assert.ok(blocked.wait>=235 && blocked.wait<=240);
  assert.equal((await visitor(first,{email:'shared@example.invalid',password:'synthetic-password'})).status,429);
  assert.equal((await visitor(second)).status,200);
  assert.equal((await visitor('::ffff:c000:020a')).status,429);
  await full('ip:2001:db8::1',120);
  assert.equal((await visitor('2001:0DB8:0:0:0:0:0:1')).status,429);

  const before=await counts();
  for(const headers of [{},{'cf-connecting-ip':'unknown'},{'cf-connecting-ip':'fe80::1%fixture'},
    {'cf-connecting-ip':[first,second]},{'x-forwarded-for':second}]){
    const r=await post(origin,socket,headers,account);
    assert.equal(r.status,503);assert.equal(r.body.error,'visitor_address_unavailable');
  }
  assert.deepEqual(await counts(),before);

  assert.equal((await post(origin,undefined,{'cf-connecting-ip':first},account)).status,200);
  await full('ip:127.0.0.1',120);
  assert.equal((await post(origin,undefined,{'cf-connecting-ip':second},account)).status,429);
  assert.equal((await visitor(second)).status,200);

  await full('email:'+owner.email,30);
  assert.equal((await visitor('203.0.113.20')).status,429);
  assert.equal((await visitor(second)).status,429);
  assert.equal((await admin.query('SELECT 1 FROM pv.auth_limits WHERE bucket=$1',[digest('ip:203.0.113.20')])).rowCount,0);
});

test('overlapping retries on a warm onboarding handler share one expired-login cleanup',async t=>{
  const db=await cluster(t),pool=db.pool('api'),admin=db.pool('admin');
  let batches=0;
  const observed={connect:()=>pool.connect(),query:(sql,...args)=>{
    if(sql.includes('DELETE FROM pv.sessions'))batches++;
    return pool.query(sql,...args);
  }};
  const {origin}=await service(t,observed,null,{mode:'onboarding'});
  await admin.query(`INSERT INTO pv.auth_limits VALUES ($1,120,now()+interval '5 minutes'),($2,1,now()-interval '1 minute')`,
    [digest('ip:127.0.0.1'),digest('expired fixture')]);
  const responses=await Promise.all(Array.from({length:4},()=>post(origin,undefined,{},{
    email:'expired@example.invalid',password:'synthetic-password'})));
  assert.ok(responses.every(r=>r.status===429 && r.wait>0));
  assert.equal(batches,1);
  assert.equal((await admin.query('SELECT 1 FROM pv.auth_limits WHERE bucket=$1',[digest('expired fixture')])).rowCount,0);
});

test('the API entry point accepts the named Unix listener and rejects a TCP descriptor with the same name',async t=>{
  const db=await cluster(t),port=await listenPort(),origin='http://127.0.0.1:'+port;
  const socket=join(db.dir,'startup.sock');
  // Emulate only systemd's descriptor handoff. The child execs the shipped API.
  const launcher=`
import os,socket,sys
unix=sys.argv[1]=='unix'
listener=socket.socket(socket.AF_UNIX if unix else socket.AF_INET)
listener.bind(sys.argv[2] if unix else ('127.0.0.1',0))
listener.listen()
os.dup2(listener.fileno(),3)
os.set_inheritable(3,True)
os.environ.update(LISTEN_PID=str(os.getpid()),LISTEN_FDS='1',LISTEN_FDNAMES='pocketvegas-cloudflared')
os.execv(sys.argv[3],[sys.argv[3],'src/server.js'])
`;
  function start(kind){
    const child=spawn('python3',['-c',launcher,kind,socket,process.execPath],{cwd:productRoot,
      env:{...db.env,PV_PORT:String(port),PV_ORIGIN:origin,PV_BIND:'127.0.0.1'},stdio:['ignore','pipe','pipe']});
    const exited=once(child,'close');
    cleanup(t,async()=>{if(child.exitCode===null && child.signalCode===null)child.kill();await exited;});
    return {child,exited};
  }
  const wrong=start('tcp');
  let error='';
  wrong.child.stderr.on('data',part=>{error+=part;});
  assert.equal((await wrong.exited)[0],1);
  assert.match(error,/must be a Unix socket/);
  const api=start('unix'),lines=createInterface({input:api.child.stdout});
  try {
    let ready=false;
    for await(const line of lines){
      if(line==='PocketVegas console '+origin){ready=true;break;}
    }
    assert.ok(ready,'The API started both listeners');
    assert.equal((await fetch(origin+'/api/v1/notice')).status,200);
    assert.equal((await post(origin,socket,{},{})).status,503);
    const reply=await post(origin,socket,{'cf-connecting-ip':'203.0.113.1'},
      {email:'startup@example.invalid',password:'synthetic-password'});
    assert.equal(reply.status,401);
    const budget=await db.pool('admin').query('SELECT hits FROM pv.auth_limits WHERE bucket=$1',[digest('ip:203.0.113.1')]);
    assert.equal(budget.rows[0].hits,1);
  } finally {
    lines.close();api.child.kill();await api.exited;
  }
});
