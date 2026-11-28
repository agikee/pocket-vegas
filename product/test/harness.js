import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp,rm } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { productRoot,verifyRole } from '../src/db.js';
import { createApp } from '../src/server.js';

const teardowns=new WeakMap();
export function cleanup(t,fn){
  if(!teardowns.has(t)){
    const stack=[];teardowns.set(t,stack);
    t.after(async()=>{
      const errors=[];
      for(const release of stack.reverse()){try{await release();}catch(error){errors.push(error);}}
      if(errors.length)throw new AggregateError(errors,'Test teardown failed');
    });
  }
  teardowns.get(t).push(fn);
}
export async function listenPort() {
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const {port}=probe.address();
  await new Promise(r=>probe.close(r));return port;
}
export async function cluster(t) {
  const dir=await mkdtemp('/tmp/pv-product-');
  const env={...process.env,PV_STATE_DIR:dir,PV_DB_PORT:'55479'};
  for(const key of Object.keys(env)) if(key.startsWith('PV_') && key.endsWith('DATABASE_URL'))delete env[key];
  delete env.NODE_ENV;
  const run=(file,args)=>execFileSync(file,args,{cwd:productRoot,env,stdio:'pipe'});
  const pools=[];
  cleanup(t,async()=>{await Promise.all(pools.map(p=>p.end()));try{run('python3',['bin/local-db.py','stop']);}finally{await rm(dir,{recursive:true,force:true});}});
  run('python3',['bin/local-db.py','up']);run(process.execPath,['bin/migrate.js']);run(process.execPath,['bin/migrate.js']);
  function pool(role) {const p=new pg.Pool({host:resolve(dir,'socket'),port:55479,user:role==='admin'?'pv_admin':'pv_'+role+'_local',database:'pocketvegas'});pools.push(p);return p;}
  return {dir,env,pool,run};
}
export async function service(t,pool,extra,options={}) {
  await verifyRole(pool,'api');
  const port=await listenPort(),origin='http://127.0.0.1:'+port;
  const start=async()=>{const app=createApp({pool,origin,extra,...options});app.listen(port,'127.0.0.1');await once(app,'listening');return app;};
  let app=await start();
  cleanup(t,()=>new Promise(r=>app.close(r)));
  return {origin,restart:async()=>{
    // A browser can leave a speculative connection open without ever sending a request.
    await new Promise(resolve=>{app.close(resolve);app.closeAllConnections();});
    app=await start();
  }};
}
export function client(origin,bearer) {
  let cookie='';
  const raw=async(path,method='GET',body)=>{
    const r=await fetch(origin+'/api/v1'+path,{method,headers:{Origin:origin,Connection:"close",...(body?{'Content-Type':'application/json'}:{}),...(bearer?{Authorization:'Bearer '+bearer}:{}),...(cookie?{Cookie:cookie}:{})},body:body?JSON.stringify(body):undefined});
    if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];
    return {status:r.status,data:await r.json()};
  };
  const call=async(...args)=>{const r=await raw(...args);assert.equal(r.status,200,JSON.stringify(r));return r.data;};
  return {call,raw,signup:async(name,allow=true)=>{
    const n=await call('/notice');const email=randomUUID()+'@example.invalid',password=randomUUID();
    const handle='owner_'+randomUUID().replaceAll('-','');
    let owner=await call('/signup','POST',{name,email,password,handle,termsVersion:n.termsVersion,privacyVersion:n.privacyVersion,
      agreementAccepted:true,consentVersion:n.version,consentAllowed:true});
    if(!allow)owner=await call('/consent','PUT',{version:n.version,allowed:false,revision:owner.consent.revision});
    return {...owner,password};
  }};
}
