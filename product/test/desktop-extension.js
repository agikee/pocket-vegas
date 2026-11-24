// Exercise the downloadable bundle's declared entry point independently of the
// desktop account. A transport check here does not certify the Claude Desktop UI.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { unzipSync } from 'fflate';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
export async function extensionClient(origin,profile,env,agent){
  const res=await fetch(origin+'/connect/pocketvegas.mcpb');assert.equal(res.status,200);
  const zip=unzipSync(new Uint8Array(await res.arrayBuffer()));
  const manifest=JSON.parse(new TextDecoder().decode(zip['manifest.json']));
  assert.equal(manifest.server.entry_point,'pocketvegas.mjs');
  const executable=join(profile,manifest.server.entry_point);
  await writeFile(executable,zip[manifest.server.entry_point]);
  const values={origin,agent_id:agent.id,pairing_code:agent.pairingCode};
  const cfg=manifest.server.mcp_config;
  const mapped=Object.fromEntries(Object.entries(cfg.env).map(([key,value])=>[key,values[value.match(/^\$\{user_config\.(\w+)\}$/)[1]]]));
  const client=new Client({name:'desktop-extension-check',version:'1.0.0'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:cfg.args.map(a=>a.replace('${__dirname}',profile)),env:{...env,...mapped},stderr:'pipe'}));
  return {close:()=>client.close(),invoke:async()=>{const r=await client.callTool({name:'connection_status',arguments:{}});
    return r.isError?{error:r.content[0].text}:JSON.parse(r.content[0].text);}};
}
