// Exercise the actual CLI against a loopback Gemini-compatible model. Only the
// host's function response and the server's verification record count as proof.
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { mkdir,writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const exec=promisify(execFile);

export async function antigravityTool(profile,env,agentId,action,args={},expectedError,name='pocketvegas-'+agentId.slice(0,12)){
  const settingsDir=join(profile,'.gemini','antigravity-cli');
  await mkdir(settingsDir,{recursive:true});
  await writeFile(join(settingsDir,'settings.json'),JSON.stringify({modelProvider:'gemini',permissions:{allow:['mcp('+name+'/'+action+')']}}));
  let dispatched=false,result,requests=0,available=0;
  const server=createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const part of req)chunks.push(part);
      const data=JSON.parse(Buffer.concat(chunks).toString()||'{}');
      const payload=data.request||data;
      const declarations=(payload.tools||[]).flatMap(t=>t.functionDeclarations||t.function_declarations||[]);
      const tool=declarations.find(d=>d.name==='call_mcp_tool'||d.name.toLowerCase().endsWith(action));
      available=Math.max(available,declarations.length);requests++;
      for(const item of payload.contents||[])for(const p of item.parts||[]){
        const reply=p.functionResponse||p.function_response;
        if(reply)result=reply.response;
      }
      let part={text:'Connection check finished.'};
      if(tool&&!dispatched){
        dispatched=true;
        const input=tool.name==='call_mcp_tool'?{ServerName:name,ToolName:action,Arguments:args}:args;
        part={functionCall:{name:tool.name,args:input}};
      }
      const reply={candidates:[{content:{role:'model',parts:[part]},finishReason:'STOP',index:0}],
        usageMetadata:{promptTokenCount:12,candidatesTokenCount:8,totalTokenCount:20}};
      if(req.url.includes('streamGenerate')||req.url.includes('alt=sse')){
        res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: '+JSON.stringify(reply)+'\n\n');
      }else{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(reply));}
    }catch{res.writeHead(400);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    try{await exec('agy',['--print','Call the PocketVegas '+action+' tool.','--print-timeout','20s','--output-format','json'],{cwd:profile,timeout:30000,env:{...env,
      GEMINI_API_KEY:'private-loopback-fixture',GOOGLE_GEMINI_BASE_URL:'http://127.0.0.1:'+server.address().port}});}
    catch(e){throw Error('Antigravity host did not finish; model requests '+requests+', discovered tools '+available);}
    assert.ok(dispatched&&result!==undefined,'Antigravity must return the tool response (local requests '+requests+', available tools '+available+')');
    const value=decodeResult(result);
    if(expectedError){assert.equal(value.error,expectedError===true?'unauthenticated':expectedError);return;}
    assert.equal(value?.error,undefined,'Antigravity MCP tool failed: '+action);
    return value;
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
}

function decodeResult(result){
  if(typeof result.error==='string')return {error:result.error.replace(/^Encountered error in tool execution: /,'')};
  const wrapped=result.output??result.result??result.content??result;
  const str=Array.isArray(wrapped)&&wrapped[0]?.text!==undefined?wrapped[0].text:wrapped;
  if(typeof str==='string'){
    const payload=str.replace(/^Created At: [^\n]*\nCompleted At: [^\n]*\n/, '');
    try{return JSON.parse(payload);}catch{return payload;}
  }
  return str;
}
export async function antigravityStatus(profile,env,agentId,revoked=false){
  const value=await antigravityTool(profile,env,agentId,'connection_status',{},revoked);
  if(!revoked)assert.equal(value.id,agentId);
}
