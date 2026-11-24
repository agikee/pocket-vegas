// The real Claude Code host selects and runs its registered MCP tool. A scripted
// loopback Messages service supplies the tool request without paid inference.
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const exec=promisify(execFile);
export async function claudeTool(profile,env,name,tool,args={},expectedError=false,utterance,sessionId){
  let result,dispatched=false,requestError;
  const qualified='mcp__'+name+'__'+tool;
  const server=createServer(async(req,res)=>{
    try{
      const pieces=[];for await(const chunk of req)pieces.push(chunk);
      const input=JSON.parse(Buffer.concat(pieces));
      if(req.url.includes('count_tokens')){res.writeHead(200,{'Content-Type':'application/json'});res.end('{"input_tokens":20}');return;}
      const toolResult=(input.messages||[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).find(part=>part.type==='tool_result'&&part.tool_use_id==='toolu_pvcheck');
      const use=!toolResult&&!dispatched&&input.tools?.some(t=>t.name===qualified);
      if(use){
        dispatched=true;
        if(utterance){
          const texts=input.messages.filter(m=>m.role==='user').flatMap(m=>
            typeof m.content==='string'?[m.content]:m.content.filter(p=>p.type==='text').map(p=>p.text));
          const spoken=texts.find(s=>s.trim()===utterance.text);
          assert.ok(spoken,'The original owner sentence reached the native host');
          args=utterance.parse(spoken);
        }
      }
      if(toolResult){
        const data=toolResult.content;
        const body=Array.isArray(data)?data.find(p=>p.type==='text')?.text:data;
        if(toolResult.is_error)result={error:body};else{try{result=JSON.parse(body);}catch{result={error:body};}}
      }
      const block=use?{type:'tool_use',id:'toolu_pvcheck',name:qualified,input:args}:{type:'text',text:'Check finished.'};
      const message={id:'msg_pvcheck',type:'message',role:'assistant',model:input.model,content:[block],stop_reason:use?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:12,output_tokens:6}};
      if(!input.stream){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(message));return;}
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const event=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
      event('message_start',{message:{...message,content:[],stop_reason:null}});
      event('content_block_start',{index:0,content_block:use?{...block,input:{}}:{type:'text',text:''}});
      event('content_block_delta',{index:0,delta:use?{type:'input_json_delta',partial_json:JSON.stringify(args)}:{type:'text_delta',text:block.text}});
      event('content_block_stop',{index:0});event('message_delta',{delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:6}});event('message_stop',{});res.end();
    }catch(e){requestError=e;res.writeHead(400);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    await exec('claude',['-p',utterance?.text??'Use the PocketVegas '+tool+' tool once.','--model','sonnet','--output-format','json','--no-session-persistence',...(sessionId?['--session-id',sessionId]:[]),'--tools','','--allowedTools',qualified],
      {cwd:profile,env:{...env,ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:'private-loopback-fixture',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',ENABLE_TOOL_SEARCH:'false'},timeout:35000,maxBuffer:1024*1024});
    if(requestError)throw requestError;
    assert.ok(dispatched,'Claude offered its registered PocketVegas tool');
    assert.notEqual(result,undefined,'Claude returned the MCP tool result to the scripted model');
    if(expectedError){
      assert.equal(result.error,expectedError===true?'unauthenticated':expectedError);
      return;
    }
    assert.equal(result?.error,undefined,'Claude MCP tool failed: '+tool+' ('+result?.error+')');return result;
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
}
