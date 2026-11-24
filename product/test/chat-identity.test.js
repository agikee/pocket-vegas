import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {attestClaudeCall,chatIdentity} from '../connector/chat-identity.js';

test('Claude requires a fresh native attestation for this session, tool use and tool',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pv-native-bind-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'agent.json'),agentId=randomUUID(),thread=randomUUID(),other=randomUUID();
  await writeFile(file,JSON.stringify({agentId,token:randomBytes(32).toString('base64url')}),{mode:0o600});
  const original=process.env.CLAUDE_CODE_SESSION_ID;
  t.after(()=>{if(original===undefined)delete process.env.CLAUDE_CODE_SESSION_ID;else process.env.CLAUDE_CODE_SESSION_ID=original;});
  process.env.CLAUDE_CODE_SESSION_ID=thread;
  const resolve=await chatIdentity(async()=>({host:'claude-code'}),file);
  const event=(session,tool,use,agent)=>({session_id:session,hook_event_name:'PreToolUse',tool_use_id:use,agent_id:agent,
    tool_name:'mcp__pocketvegas-'+agentId.slice(0,12)+'__'+tool});
  const call=(tool,use)=>resolve(tool,{mcpReq:{_meta:{'claudecode/toolUseId':use,threadId:other}}});
  const use=randomUUID();
  await attestClaudeCall(file,event(other,'receipts',use));
  await assert.rejects(call('receipts',use),/chat_binding_required/);
  await attestClaudeCall(file,event(thread,'receipts',use));
  await assert.rejects(call('list_requests',use),/chat_binding_required/);
  const first=await call('receipts',use);
  await assert.rejects(call('receipts',use),/chat_binding_required/);
  const next=randomUUID();
  await attestClaudeCall(file,event(thread,'list_requests',next));
  assert.equal(await call('list_requests',next),first);
  await attestClaudeCall(file,event(thread,'receipt',next,'native-subagent'));
  assert.notEqual(await call('receipt',next),first);
  process.env.CLAUDE_CODE_SESSION_ID=other;
  assert.notEqual(await call('receipts',use),first);
  const shared=await chatIdentity(async()=>({host:'antigravity'}),file);
  await assert.rejects(shared('receipts',{mcpReq:{_meta:{threadId:thread}}}),/chat_binding_required/);
});
