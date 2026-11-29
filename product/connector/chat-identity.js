// A tool's arguments never identify its chat. Resolve identity at the trusted
// stdio boundary, before handing the caller any conversation operations.
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,open,readFile,rename,unlink,stat,readdir} from 'node:fs/promises';
import {join} from 'node:path';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hookLifetime=120_000;
export const conversationTools=['create_request','list_requests','answer_request','receipt','receipts','schedule_meeting','find_dinner_time','meeting_status','practice_decision','edit_friend_permission'];
const denied=()=>Object.assign(Error('chat_binding_required'),{status:403});
const digest=value=>createHash('sha256').update(value).digest('hex');
const hookName=(agentId,tool)=>'mcp__pocketvegas-'+agentId.slice(0,12)+'__'+tool;
function keyPath(file,session,use,tool){
  if(!uuid.test(session)||typeof use!=='string'||!use.length||use.length>256||!conversationTools.includes(tool))throw denied();
  return join(file+'.host-calls',digest(JSON.stringify([session,use,tool])));
}

// A Claude Code PreToolUse hook supplies the current session for each call.
// This prevents a retained MCP process from carrying an old binding over /clear.
export async function attestClaudeCall(file,event){
  if(event.hook_event_name!=='PreToolUse'||!uuid.test(event.session_id))throw denied();
  const {agentId}=JSON.parse(await readFile(file,'utf8'));
  const tool=conversationTools.find(t=>hookName(agentId,t)===event.tool_name);
  const path=keyPath(file,event.session_id,event.tool_use_id,tool);
  const folder=file+'.host-calls';
  await mkdir(folder,{recursive:true,mode:0o700});
  // A cancelled or denied tool call may never reach the connector.
  for(const entry of await readdir(folder)){
    if(!/^[0-9a-f]{64}$/.test(entry))continue;
    const old=join(folder,entry);
    try{if(Date.now()-(await stat(old)).mtimeMs>hookLifetime)await unlink(old);}
    catch(e){if(e.code!=='ENOENT')throw e;}
  }
  const fd=await open(path,'wx',0o600);
  try{await fd.writeFile(JSON.stringify({agent:event.agent_id??null,created:Date.now()}));}
  finally{await fd.close();}
}

async function consumeClaudeCall(file,session,use,tool){
  const from=keyPath(file,session,use,tool),claimed=from+'.'+randomUUID();
  try{await rename(from,claimed);}catch(error){if(error.code==='ENOENT')throw denied();throw error;}
  try{
    const attestation=JSON.parse(await readFile(claimed,'utf8'));
    if(!Number.isFinite(attestation.created)||Date.now()-attestation.created>hookLifetime)throw denied();
    return attestation.agent;
  }finally{await unlink(claimed);}
}

export async function chatIdentity(api,file,{dedicated=false}={}){
  const {token}=JSON.parse(await readFile(file,'utf8'));
  const single=dedicated?randomBytes(32).toString('base64url'):null;
  let host;
  return async (tool,ctx)=>{
    if(single)return single;
    host??=(await api('/connector/status')).host;
    const meta=ctx?.mcpReq?._meta;
    let thread,subagent=null;
    if(host==='codex')thread=meta?.threadId;
    if(host==='claude-code'){
      thread=process.env.CLAUDE_CODE_SESSION_ID;
      subagent=await consumeClaudeCall(file,thread,meta?.['claudecode/toolUseId'],tool);
    }
    return nativeChatNamespace(token,host,thread,subagent);
  };
}

export function nativeChatNamespace(token,host,thread,subagent=null){
  if(!['codex','claude-code'].includes(host) || !uuid.test(thread))throw denied();
  return createHmac('sha256',token).update(JSON.stringify(['pv.chat.v1',host,thread.toLowerCase(),subagent])).digest('base64url');
}
