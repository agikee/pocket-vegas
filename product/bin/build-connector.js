import { build } from 'esbuild';
import { zipSync,strToU8 } from 'fflate';
import { mkdir,writeFile } from 'node:fs/promises';

const output=new URL('../.local/connect/',import.meta.url);
await mkdir(output,{recursive:true});
const result=await build({entryPoints:['connector/cli.js'],bundle:true,platform:'node',format:'esm',
  target:'node22',tsconfigRaw:{},write:false,banner:{js:"import { createRequire } from 'node:module'; const require=createRequire(import.meta.url);"}});
const script=result.outputFiles[0].contents;
await writeFile(new URL('pocketvegas.mjs',output),script);
const manifest={manifest_version:'0.3',name:'pocketvegas',display_name:'PocketVegas',version:'0.1.0',
  description:'Connect your personal agent to PocketVegas.',author:{name:'PocketVegas'},
  server:{type:'node',entry_point:'pocketvegas.mjs',mcp_config:{command:'node',args:['${__dirname}/pocketvegas.mjs','desktop-extension'],
    env:{PV_ORIGIN:'${user_config.origin}',PV_AGENT_ID:'${user_config.agent_id}',PV_PAIRING_CODE:'${user_config.pairing_code}'}}},
  user_config:{origin:{type:'string',title:'PocketVegas service URL',description:'Use the origin shown in your console.',required:true},
    agent_id:{type:'string',title:'Agent ID',description:'Copy the agent ID from your setup screen.',required:true},
    pairing_code:{type:'string',title:'One-time pairing code',description:'Enter in this secure field.',sensitive:true,required:true}}};
await writeFile(new URL('pocketvegas.mcpb',output),zipSync({'manifest.json':strToU8(JSON.stringify(manifest)),'pocketvegas.mjs':script},{mtime:new Date(2000,0,1)}));
