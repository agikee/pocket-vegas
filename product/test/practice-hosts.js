// Opt-in native hosts and keyless workers on a disposable PostgreSQL cluster.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {startHost} from './codex-app-server.js';
import {claudeTool} from './claude-host.js';
import {productRoot} from '../src/db.js';
import {cleanup,client,cluster,service} from './harness.js';

test('installed Codex and Claude Code complete private practice through the normal keyless workers',async t=>{
  execFileSync(process.execPath,['bin/build-connector.js'],{cwd:productRoot});
  const program=join(productRoot,'.local/connect/pocketvegas.mjs');
  const db=await cluster(t);
  const {origin}=await service(t,db.pool('api'),null);
  const workerEnv={PATH:process.env.PATH,PV_STATE_DIR:db.dir,PV_DB_PORT:db.env.PV_DB_PORT};
  for(const role of ['room','decision']){
    const child=spawn(process.execPath,['src/worker.js',role],{cwd:productRoot,env:workerEnv,stdio:'ignore'});
    cleanup(t,async()=>{
      if(child.exitCode!==null || child.signalCode)return;
      const ended=once(child,'exit');child.kill();await ended;
    });
  }
  async function owner(host){
    const user=client(origin);await user.signup(host);
    const {id,pairingCode}=await user.call('/agents','POST',{host,name:host,scopes:['requests','receipts']});
    const dir=join(db.dir,id);await mkdir(dir,{mode:0o700});
    const env={HOME:dir,CODEX_HOME:dir,CLAUDE_CONFIG_DIR:dir,PATH:process.env.PATH,LANG:'C.UTF-8'};
    const proc=spawn(process.execPath,[program,'setup',host,origin,id],{cwd:dir,env,stdio:['pipe','ignore','ignore']});
    const ended=once(proc,'close');proc.stdin.end(pairingCode+'\n');assert.equal((await ended)[0],0);
    return {user,env,dir,name:'pocketvegas-'+id.slice(0,12)};
  }
  const codex=await owner('codex');
  const claude=await owner('claude-code');
  const host=await startHost(codex.dir,null,{registeredServer:codex.name});
  cleanup(t,host.close);
  const question={text:'Pick a dinner spot with the practice agent.',parse:()=>({})};
  const [first,second]=await Promise.all([
    host.invoke('practice_decision'),
    claudeTool(claude.dir,claude.env,claude.name,'practice_decision',{},false,question)
  ]);
  for(const result of [first,second]){
    assert.equal(result.practice,true);
    assert.equal(result.receipt.outcome,'agreed');
    assert.equal(result.dinnerSpot,'Cedar Café');
  }
  assert.notEqual(first.receipt.id,second.receipt.id);
  const fresh=await host.newChat();
  assert.deepEqual(await fresh.invoke('receipts'),[]);
  assert.equal((await codex.user.call('/receipts')).length,1);
  assert.equal((await claude.user.call('/receipts')).length,1);
});
