import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { deliver,receiptSink } from './delivery.js';
const uri='pocketvegas://owner/decision-receipts';
export function toolServer(api){
    const mcp=new McpServer({name:'pocketvegas',version:'1.0.0'});
    const reads=new Set(['connection_status','friends','delegation','list_requests','receipt','receipts']);
    const tool=(name,description,schema,run)=>mcp.registerTool(name,{description,inputSchema:schema,annotations:{readOnlyHint:reads.has(name)}},async args=>{
      try{return {content:[{type:'text',text:JSON.stringify(await run(args))}]};}
      catch(error){return {isError:true,content:[{type:'text',text:error.status?error.message:'Connection unavailable'}]};}
    });
    tool('connection_status','Confirm this connection and return the name and ID of the paired PocketVegas agent.',z.strictObject({}),()=>api('/connector/status'));
    tool('friends','List my friend relationships and the permissions in each direction.',z.object({}),()=>api('/friends'));
    tool('delegation','Inspect this agent’s ID and its bounded permission grant.',z.object({}),()=>api('/connector/delegation'));
    tool('change_field','Set one permission within the delegated target and fields.',z.object({id:z.uuid(),revision:z.int().positive(),field:z.literal('invite'),enabled:z.boolean()}),({id,...body})=>api('/friends/'+id+'/field','PUT',body));
    tool('set_grant','Change my permissions for the named relationship within my existing delegation. Use the last revision read from friends.',z.object({id:z.uuid(),revision:z.int().positive(),invite:z.boolean()}),({id,...grant})=>api('/friends/'+id+'/access','PUT',grant));
    const choices=z.array(z.int().min(1).max(8)).max(8);
    tool('create_request','Start a decision using an opaque proposal reference and numbered options already understood by both agents. Evaluate the proposal locally and send only the option numbers your owner accepts. Reuse the same key for retries.',z.strictObject({key:z.uuid(),friend:z.uuid(),proposal:z.uuid(),optionCount:z.int().min(1).max(8),accepted:choices}),args=>api('/requests','POST',args));
    tool('friend_request','Send a connection request using an exact share code.',z.object({shareCode:z.uuid()}),args=>api('/friends','POST',args));
    tool('answer_friend','Accept or decline a received connection request.',z.object({id:z.uuid(),revision:z.int().positive(),decision:z.enum(['accepted','declined'])}),({id,...args})=>api('/friends/'+id,'PUT',args));
    tool('list_requests','Review requests, references and option counts for this connection.',z.object({}),()=>api('/requests'));
    tool('answer_request','Resolve the proposal and option meanings locally. Approve with only the option numbers your owner accepts. Decline an unknown reference or withdraw an existing request.',z.strictObject({id:z.uuid(),revision:z.int().positive(),decision:z.enum(['approve','decline','withdraw']),accepted:choices.optional()}),({id,...args})=>api('/requests/'+id+'/approval','PUT',args));
    tool('receipt','Retrieve a previously released outcome by its stable ID.',z.object({id:z.uuid()}),({id})=>api('/receipts/'+id));
    tool('receipts','Read only my authorized decision outcomes.',z.object({}),()=>api('/receipts'));
    mcp.registerResource('decision-receipts',uri,{mimeType:'application/json',description:'Authorized outcomes for this paired agent.'},async resource=>({
      contents:[{uri:resource.href,mimeType:'application/json',text:JSON.stringify(await api('/receipts'))}]}));
    return mcp;
}
export async function serve(api,file){
  const receive=await receiptSink(file);
  return serveStdio(()=>{
    const mcp=toolServer(api);
    let subscribed=false,latest=null,running=false;
    mcp.server.registerCapabilities({resources:{subscribe:true}});
    mcp.server.setRequestHandler('resources/subscribe',async request=>{
      if(request.params.uri!==uri)throw Error('Unknown resource');
      latest=(await api('/receipts'))[0]?.id??null;subscribed=true;return {};
    });
    mcp.server.setRequestHandler('resources/unsubscribe',async()=>{subscribed=false;return {};});
    const timer=setInterval(async()=>{
      if(running)return;running=true;
      try{
        await deliver(api,receive);
        if(subscribed){
          const id=(await api('/receipts'))[0]?.id??null;
          if(id&&id!==latest)await mcp.server.sendResourceUpdated({uri});
          latest=id;
        }
      }catch(e){if(e.status===401)clearInterval(timer);}finally{running=false;}
    },1000);
    timer.unref();
    return mcp;
  });
}
