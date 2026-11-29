import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { deliver,receiptSink } from './delivery.js';
import {registerPermissionTool} from './permission-tool.js';
import { practiceDecision } from './practice.js';
import { receiptAdvice } from '../public/assets/decision-help.js';
import { background } from './background.js';
import { meetingHost } from './meetings.js';
import { chatIdentity } from './chat-identity.js';
import { createChatBinding } from './conversation.js';
async function scopedList(chat,path){
  const rows=[];
  for(const id of await chat.list()){
    try{rows.push(...await chat.run(id,path));}
    catch(error){
      // A revoked or expired conversation has no remaining visible records.
      if(![403,404].includes(error.status))throw error;
    }
  }
  return rows;
}
function errorAdvice(name,error){
  if(error.message==='chat_binding_required')return 'Open PocketVegas in the original connected agent chat and try there.';
  if(error.status===401)return 'Your agent couldn’t authenticate this request. In PocketVegas, open Agents and check this connection.';
  if(error.message==='scope_required')return 'Open Agents in PocketVegas and review the allowed actions for this connection.';
  if(error.message==='friend_request_limit'||error.message==='conversation_daily_limit')return 'The daily request limit has been reached. Try again after midnight UTC.';
  if(error.message==='consent_required')return 'This request couldn’t proceed. Review your own processing permission in Settings.';
  if(error.message==='meeting_route_unavailable'||error.message==='meeting_route_changed')return 'This meeting request couldn’t start. Review the connection for this friend in Friends before trying again.';
  if(name==='receipt' && error.status===404)return 'There is no released receipt for this request in this chat. Check the request in the agent chat that handled it.';
  return '';
}
export function toolServer(api,chatFor,{protectedLaunch=false,file}={}){
    const mcp=new McpServer({name:'pocketvegas',version:'1.0.0'});
    const reads=new Set(['connection_status','next_action','friends','find_person','resolve_friend','delegation','list_requests','receipt','receipts','meeting_status']);
    const tool=(name,description,schema,run,advice)=>mcp.registerTool(name,{description,inputSchema:schema,annotations:{readOnlyHint:reads.has(name)}},async (args,ctx)=>{
      try{
        const value=await run(args,ctx);
        const content=[{type:'text',text:JSON.stringify(value)}];
        const next=advice?.(value);
        if(next)content.push({type:'text',text:next});
        return {content};
      }catch(error){
        const content=[{type:'text',text:error.status?error.message:'Connection unavailable'}];
        const next=errorAdvice(name,error);
        if(next)content.push({type:'text',text:next});
        return {isError:true,content};
      }
    });
    tool('connection_status','Confirm this connection and return the name and ID of the paired PocketVegas agent.',z.strictObject({}),()=>api('/connector/status'));
    tool('friends','List my friend relationships and the permissions in each direction.',z.strictObject({}),()=>api('/friends'));
    tool('delegation','Inspect this agent’s ID and its bounded permission grant.',z.strictObject({}),()=>api('/connector/delegation'));
    tool('change_field','Set one permission within the delegated target and fields.',z.strictObject({id:z.uuid(),revision:z.int().positive(),field:z.literal('invite'),enabled:z.boolean()}),({id,...body})=>api('/friends/'+id+'/field','PUT',body));
    tool('set_grant','Change my permissions for the named relationship within my existing delegation. Use the last revision read from friends.',z.strictObject({id:z.uuid(),revision:z.int().positive(),invite:z.boolean()}),({id,...grant})=>api('/friends/'+id+'/access','PUT',grant));
    const choices=z.array(z.int().min(1).max(8)).max(8);
    tool('find_person','Find one PocketVegas person by their exact handle.',z.strictObject({handle:z.string()}),args=>api('/people/lookup','POST',args));
    tool('resolve_friend','Find accepted friends by exact @handle or their name; ask the owner to choose if several match.',z.strictObject({query:z.string()}),args=>api('/friends/resolve','POST',args));
    tool('friend_request','Invite an exact PocketVegas handle or a legacy share code.',z.strictObject({handle:z.string().optional(),shareCode:z.uuid().optional()}),args=>api('/friends','POST',args));
    tool('answer_friend','Accept or decline a received connection request.',z.strictObject({id:z.uuid(),revision:z.int().positive(),decision:z.enum(['accepted','declined'])}),({id,...args})=>api('/friends/'+id,'PUT',args));
    // Hosted transports without an authenticated per-call chat identity expose
    // connection management only. No owner-wide receipt resource or feed.
    if(!chatFor)return mcp;
    if(file)registerPermissionTool(mcp,api,chatFor,file);
    tool('next_action','Check what this connection needs for a fictional practice decision or a decision with a friend. Returns one next step without reading chat or receipt history.',z.strictObject({goal:z.enum(['practice','friend']).optional()}),({goal})=>api('/connector/next-action/'+(goal==='friend'&&protectedLaunch?'protected-friend':(goal||'practice'))));
    const roomTool=(name,description,schema,run,advice)=>tool(name,description,schema,
      async(args,ctx)=>run(await chatFor(name,ctx),args),advice);
    roomTool('practice_decision','Pick a fictional dinner spot with your private practice agent. Uses a real room and a scripted processor, needs no source or friend and makes no booking. Repeating this tool in this chat checks the same decision.',z.strictObject({}),({chat})=>practiceDecision(chat));
    roomTool('create_request','Start a decision using an opaque proposal reference and numbered options already understood by both agents. Evaluate the proposal locally and send only the option numbers your owner accepts. Reuse the same key for retries.',z.strictObject({key:z.uuid(),friend:z.uuid(),proposal:z.uuid(),optionCount:z.int().min(1).max(8),accepted:choices}),({chat},args)=>chat.start('request',args));
    roomTool('list_requests','Review requests attached to this chat.',z.strictObject({}),({chat})=>scopedList(chat,'/requests'));
    roomTool('answer_request','Approve, decline or withdraw a request attached to this chat. Send only the option numbers your owner accepts.',z.strictObject({id:z.uuid(),revision:z.int().positive(),decision:z.enum(['approve','decline','withdraw']),accepted:choices.optional()}),({chat},{id,...args})=>chat.run(id,'/requests/'+id+'/approval','PUT',args));
    roomTool('receipt','Retrieve a released outcome in its original chat. Name an agreed choice from this chat’s local option list. For an unsuccessful result, offer the supplied next step without guessing the other person’s reason.',z.strictObject({id:z.uuid()}),({chat},{id})=>chat.run(id,'/receipts/'+id),row=>receiptAdvice(row.outcome));
    roomTool('receipts','List released outcomes in this chat. Use the local option labels for agreed decisions. For a decision with no agreement, offer different options. An unavailable outcome gives no reason about the other owner.',z.strictObject({}),({chat})=>scopedList(chat,'/receipts'),rows=>
      rows.length===0?'There are no released decisions in this chat. To check a request that’s still open here, use list_requests.':rows.length===1?receiptAdvice(rows[0].outcome):'');
    roomTool('schedule_meeting','Schedule with an existing friend using their name or @handle and a time such as “tomorrow at 3 PM”. For pending, deciding or agreed, use meeting_status with the ID and waitSeconds 20. Only booked confirms an invitation.',z.strictObject({person:z.string().trim().min(1).max(100),when:z.string().trim().min(1).max(100),durationMinutes:z.int().min(1).max(1440).optional()}),({meetings},args)=>meetings.schedule(args));
    roomTool('find_dinner_time','Find a dinner time with a friend on the given date. Each agent checks locally. Use meeting_status for the agreed local time. This action does not book anything.',z.strictObject({person:z.string().trim().min(1).max(100),day:z.string().trim().max(10)}),({meetings},{person,day})=>meetings.schedule({person,when:day,findTime:true}));
    roomTool('meeting_status','Check the progress of meetings started in this chat.',z.strictObject({id:z.uuid().optional(),person:z.string().trim().min(1).max(100).optional(),waitSeconds:z.int().min(0).max(20).optional()}),({meetings},args)=>meetings.status(args));
    return mcp;
}
export async function serve(api,file,{dedicated=false,receiveId,identityFor,transport}={}){
  if((await api('/notice')).mode==='onboarding'){
    if(receiveId)throw Error('Private requests are unavailable in the onboarding pilot');
    return serveStdio(()=>toolServer(api),{transport});
  }
  const identity=identityFor??await chatIdentity(api,file,{dedicated});
  const chatFor=async(tool,ctx)=>{
    const chat=createChatBinding(api,file,await identity(tool,ctx));
    return {chat,meetings:meetingHost(api,file,{chat})};
  };
  if(receiveId){
    if(!dedicated)throw Error('Incoming requests require a dedicated receiving chat');
    const {chat}=await chatFor(null,null);
    await chat.bindIncoming(receiveId);
  }
  const receive=await receiptSink(file);
  return serveStdio(()=>{
    const mcp=toolServer(api,chatFor,{protectedLaunch:Boolean(identityFor),file});
    const worker=meetingHost(api,file);
    const stopped=new AbortController();
    const previous=mcp.server.onclose;
    mcp.server.onclose=()=>{stopped.abort();previous?.call(mcp.server);};
    void background(async()=>{
      const active=await worker.tick();
      const received=await deliver(api,receive);
      return active || received>0;
    },{ref:false,signal:stopped.signal});
    return mcp;
  },{transport});
}
