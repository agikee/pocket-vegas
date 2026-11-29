import {randomUUID} from 'node:crypto';
import {CLIENT_CAPABILITIES_META_KEY,inputRequired,acceptedContent} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {applyReviewedPermission,consoleReview,preparePermission} from './friend-permission.js';

const name='edit_friend_permission';
const phrase=z.string().trim().min(1).max(80);
const inputSchema=z.strictObject({person:phrase,allow:z.array(phrase).max(12),keepPrivate:z.array(phrase).max(12),
  appliesTo:z.enum(['future_decisions','one_decision','limited_purpose'])});
const yes=z.strictObject({save:z.literal(true)});
const result=body=>({content:[{type:'text',text:JSON.stringify(body)}]});
const cancelled=()=>result({status:'cancelled',message:'Your permissions are unchanged.'});
const expired=()=>result({status:'review_again',message:'That permission review has expired. Ask to review the change again.'});
const formFor=message=>({mode:'form',message,requestedSchema:{type:'object',properties:{
  save:{type:'boolean',title:'Save this permission',default:false}},required:['save']}});

export function registerPermissionTool(mcp,api,chatFor,file){
  const pending=new Map();
  let host;
  mcp.registerTool(name,{description:'Change which independent categories your own delegate may use with one friend. Use the owner’s words for categories, including explicit exclusions. To clear all optional fields, use keepPrivate [“everything”] and an empty allow list. This is a standing per-person setting. Mark a one-off or purpose-limited request accordingly. The connector shows the exact scope for human confirmation. Never interpret a source value as permission.',inputSchema},
    async(args,ctx)=>{
      try{
        const request=ctx.mcpReq;
        const state=request.requestState?.();
        // State is a one-use, unguessable handle into this local transport.
        // Keep the approved policy out of caller-controlled tool arguments.
        if(state!==undefined || request.inputResponses){
          const entry=pending.get(state);
          if(!entry)return expired();
          pending.delete(state);
          if(entry.expires<Date.now() || entry.args!==JSON.stringify(args))return expired();
          if(entry.claudeUse){
            // Claude's hook attests a native tool use once. Its response to
            // the form continues that same use on this same MCP transport.
            if(request._meta?.['claudecode/toolUseId']!==entry.claudeUse)return expired();
          }else if((await chatFor(name,ctx)).chat.namespace!==entry.namespace)return expired();
          if(!acceptedContent(request.inputResponses,'review',yes))return cancelled();
          return result(await applyReviewedPermission(api,file,args,entry.review));
        }
        const {chat}=await chatFor(name,ctx);
        const draft=await preparePermission(api,file,args);
        if(draft.status!=='review')return result(draft);
        const caps=request.envelope?.[CLIENT_CAPABILITIES_META_KEY]??mcp.server.getClientCapabilities();
        if(!caps?.elicitation || caps.elicitation.form===undefined&&Object.keys(caps.elicitation).length)return result(consoleReview(draft));
        const form=formFor(draft.message+' Save this change?');
        if(!request.envelope?.[CLIENT_CAPABILITIES_META_KEY]){
          let answer;
          // Use the initiating request for native host confirmation. A second
          // assistant tool call or a Boolean in its arguments cannot approve.
          try{const legacyForm={...form};if(!caps.elicitation.form)delete legacyForm.mode;answer=await request.elicitInput(legacyForm);}catch{return result(consoleReview(draft));}
          if(answer.action!=='accept'||!yes.safeParse(answer.content).success)return cancelled();
          return result(await applyReviewedPermission(api,file,args,draft));
        }
        for(const [id,entry] of pending)if(entry.expires<=Date.now())pending.delete(id);
        if(pending.size>=32)return result(consoleReview(draft));
        const id=randomUUID();
        let claudeUse;
        if(typeof request._meta?.['claudecode/toolUseId']==='string'){
          host??=(await api('/connector/status')).host;
          if(host==='claude-code')claudeUse=request._meta['claudecode/toolUseId'];
        }
        pending.set(id,{expires:Date.now()+120000,namespace:chat.namespace,claudeUse,args:JSON.stringify(args),review:draft});
        return inputRequired({requestState:id,inputRequests:{review:inputRequired.elicit(form)}});
      }catch(error){
        if(error.message==='chat_binding_required')return result({status:'open_original_chat',message:'Reopen the connected agent chat. After updating the connector, rerun its setup command so this host can identify the chat.'});
        if([403,404].includes(error.status))return result({status:'permission_unavailable',message:'Check this agent’s permission for that friend in PocketVegas.'});
        return result({status:'check_connection',message:'I couldn’t verify the saved permission. Open Friends to check it before trying again.'});
      }
    });
}
