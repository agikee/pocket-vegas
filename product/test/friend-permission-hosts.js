// Installed hosts, two independent temporary homes, synthetic owners, loopback
// model fixture for Claude. No production accounts, live inference or secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn,execFileSync} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {enrolled} from './enrolled.js';
import {cleanup} from './harness.js';
import {startHost} from './codex-app-server.js';
import {claudeTool} from './claude-host.js';
import {productRoot} from '../src/db.js';
import {configureDelegate} from '../connector/profile.js';

test('native owner chats review friend permissions using independent owner-side profiles',async t=>{
  execFileSync(process.execPath,['bin/build-connector.js'],{cwd:productRoot});
  const x=await enrolled(t);
  const program=join(productRoot,'.local/connect/pocketvegas.mjs');
  async function pair(owner,host){
    const {id,pairingCode}=await owner.call('/agents','POST',{host,name:host,scopes:['friends','access'],accessFriend:x.f.id,accessFields:['profile']});
    const dir=join(x.db.dir,id);await mkdir(dir,{mode:0o700});
    const env={HOME:dir,CODEX_HOME:dir,CLAUDE_CONFIG_DIR:dir,PATH:process.env.PATH,LANG:'C.UTF-8'};
    const proc=spawn(process.execPath,[program,'setup',host,x.api.origin,id],{cwd:dir,env,stdio:['pipe','ignore','ignore']});
    const ended=once(proc,'close');proc.stdin.end(pairingCode+'\n');assert.equal((await ended)[0],0);
    const file=join(dir,'.config/pocketvegas/connections',id,'agent.json');
    const source=join(dir,'original.json');
    await writeFile(source,JSON.stringify({dining_preferences:x.marker,appointment_details:x.marker}),{mode:0o600});
    await configureDelegate(file,source);
    return {dir,env,name:'pocketvegas-'+id.slice(0,12)};
  }
  const codex=await pair(x.a,'codex'),claude=await pair(x.b,'claude-code');
  const forms=[];
  const host=await startHost(codex.dir,null,{registeredServer:codex.name,approvalPolicy:'on-request',onElicitation:params=>{
    forms.push(params.message);
    return {action:'accept',content:{save:true},_meta:null};
  }});
  cleanup(t,host.close);
  const args={person:'Robin',allow:['food preferences'],keepPrivate:['appointment details'],appliesTo:'future_decisions'};
  const first=await host.invoke('edit_friend_permission',args);
  assert.equal(first.status,'saved',first.message+' Native form count '+forms.length);
  assert.equal(forms.length,1);
  assert.ok(forms[0].includes('@'+x.ownerB.handle)&&!forms[0].includes(x.marker));
  const policy='/friends/'+x.f.id+'/profile';
  assert.deepEqual((await x.a.call(policy)).fields,['dining_preferences']);
  assert.deepEqual((await x.b.call(policy)).fields,[]);
  const question='Let my delegate use my food preferences with Aster, but keep my appointment details private.';
  const second=await claudeTool(claude.dir,claude.env,claude.name,'edit_friend_permission',
    {...args,person:'Aster'},false,{text:question,parse:()=>({...args,person:'Aster'})});
  assert.ok(['review_in_friends','cancelled'].includes(second.status),second.status);
  assert.deepEqual((await x.b.call(policy)).fields,[]);
  // Simulate the second owner's separate click with the native host's own
  // elicitation fixture in this disposable home. Never install it on setup.
  const settingsFile=join(claude.dir,'settings.json');
  const settings=JSON.parse(await readFile(settingsFile,'utf8'));
  const click=join(claude.dir,'confirm-test.cjs');
  await writeFile(click,`let raw=''; process.stdin.on('data',d=>raw+=d);
    process.stdin.on('end',()=>{const f=JSON.parse(raw);
      if(f.hook_event_name!=='Elicitation' || !f.message.includes(${JSON.stringify('@'+x.ownerA.handle)}) ||
        !f.message.includes('dining preferences') || !f.message.includes('appointment details') ||
        f.requested_schema?.properties?.save?.type!=='boolean')return;
      process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'Elicitation',action:'accept',content:{save:true}}}));
    });`);
  settings.hooks.Elicitation=[{matcher:claude.name,hooks:[{type:'command',command:process.execPath+' '+click}]}];
  await writeFile(settingsFile,JSON.stringify(settings));
  const confirmed=await claudeTool(claude.dir,claude.env,claude.name,'edit_friend_permission',
    {...args,person:'Aster'},false,{text:question,parse:()=>({...args,person:'Aster'})});
  assert.equal(confirmed.status,'saved',confirmed.message);
  assert.deepEqual((await x.b.call(policy)).fields,['dining_preferences']);
});
