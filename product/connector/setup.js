import { homedir } from 'node:os';
import { dirname,join } from 'node:path';
import { mkdir,open,readFile,rename,rm,writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {conversationTools} from './chat-identity.js';
import { linkDevice,apiClient } from './client.js';

const exec=promisify(execFile);
const localHosts=['codex','claude-code','claude-desktop','antigravity'];
const base=()=>join(homedir(),'.config','pocketvegas','connections');
function paths(id){
  if(!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))throw Error('Invalid agent ID');
  const dir=join(base(),id);
  return {dir,file:join(dir,'agent.json'),program:join(dir,'pocketvegas.mjs')};
}
async function readExisting(file){
  try{return await readFile(file,'utf8');}catch(e){if(e.code==='ENOENT')return null;throw e;}
}
async function save(path,data){
  const tmp=path+'.'+process.pid+'.tmp';
  try{await writeFile(tmp,data,{mode:0o600,flag:'wx'});await rename(tmp,path);}
  finally{await rm(tmp,{force:true});}
}
async function editConfig(path,update){
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  const lock=await open(path+'.pocketvegas-lock','wx',0o600);
  try{
    const before=await readExisting(path),config=JSON.parse(before??'{}');
    update(config);
    if(await readExisting(path)!==before)throw Error('Host settings changed during setup. Retry the command.');
    await save(path,JSON.stringify(config,null,2)+'\n');
  }finally{await lock.close();await rm(path+'.pocketvegas-lock');}
}
async function registerConfig(path,name,entry){
  await editConfig(path,config=>{
    config.mcpServers??={};
    if(config.mcpServers[name]&&JSON.stringify(config.mcpServers[name])!==JSON.stringify(entry))
      throw Error('An existing server uses this connection name. Review it before retrying.');
    config.mcpServers[name]=entry;
  });
}
async function registerClaudeBinding(name,program,file){
  const path=join(process.env.CLAUDE_CONFIG_DIR||join(homedir(),'.claude'),'settings.json');
  const quote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
  const command=[process.execPath,program,'claude-pretool',file].map(quote).join(' ');
  const matcherFor=tools=>'^mcp__'+name+'__('+tools.join('|')+')$';
  const matcher=matcherFor(conversationTools);
  const priorTools=conversationTools.filter(tool=>tool!=='edit_friend_permission');
  const previous=new Set([
    matcherFor(priorTools),
    matcherFor(priorTools.filter(tool=>tool!=='practice_decision')),
    matcherFor(priorTools.filter(tool=>!['find_dinner_time','practice_decision'].includes(tool)))
  ]);
  await editConfig(path,settings=>{
    settings.hooks??={};
    // Upgrading a paired host must leave exactly one attestation per tool use.
    // Keep other hooks in a user-edited group on their original matcher.
    const hooks=(settings.hooks.PreToolUse??[]).flatMap(group=>{
      if(!previous.has(group.matcher) || !Array.isArray(group.hooks))return [group];
      const kept=group.hooks.filter(h=>h.type!=='command' || h.command!==command);
      return kept.length ? [{...group,hooks:kept}] : [];
    });
    settings.hooks.PreToolUse=hooks;
    if(!hooks.some(group=>group.matcher===matcher&&group.hooks?.some(h=>h.type==='command'&&h.command===command))){
      hooks.push({matcher,hooks:[{type:'command',command}]});
    }
  });
}
async function register(host,id,{file,program}){
  const name='pocketvegas-'+id.slice(0,12);
  const args=[program,'host-mcp',file];
  // Only the credential path and optional public CA path belong in host settings.
  const env=process.env.NODE_EXTRA_CA_CERTS?{NODE_EXTRA_CA_CERTS:process.env.NODE_EXTRA_CA_CERTS}:{};
  const cliEnv=Object.entries(env).flatMap(([k,v])=>['--env',k+'='+v]);
  if(host==='claude-desktop'){
    const parent=process.platform==='darwin'?join(homedir(),'Library','Application Support'):process.env.APPDATA;
    if(!parent)throw Error('Use Claude Desktop on macOS or Windows, or choose Claude Code.');
    await registerConfig(join(parent,'Claude','claude_desktop_config.json'),name,{command:process.execPath,args,env});
    return;
  }
  if(host==='antigravity'){
    try{await exec('agy',['mcp','add',...cliEnv,name,'--',process.execPath,...args]);}
    catch(e){if(e.code!=='ENOENT')throw Error('Antigravity registration failed. Retry after checking the host.');
      await registerConfig(join(homedir(),'.gemini','config','mcp_config.json'),name,{command:process.execPath,args,env});}
    return;
  }
  if(host==='claude-code'){
    await registerClaudeBinding(name,program,file);
    // The CLI rejects a second add; a retry can keep the identical registration.
    let current;
    try{current=(await exec('claude',['mcp','get',name])).stdout;}catch{}
    if(current?.includes(program)&&current.includes(file))return;
    await exec('claude',['mcp','add-json','--scope','user',name,JSON.stringify({type:'stdio',command:process.execPath,args,env})]);return;
  }
  await exec('codex',['mcp','add',name,...cliEnv,'--',process.execPath,...args]);
}
export async function ensureDevice(host,origin,id,readCode){
  if(!localHosts.includes(host))throw Error('Choose a supported local host');
  apiClient(origin);const location=paths(id);await mkdir(location.dir,{recursive:true,mode:0o700});
  const existing=await readExisting(location.file);
  if(existing){
    const data=JSON.parse(existing);
    if(data.origin!==origin||data.agentId!==id)throw Error('Existing connection belongs to a different agent');
    try{await apiClient(origin,data.token)('/connector/delegation');}
    catch(error){
      if(error.status===401)throw Error('This connection was disconnected. Create a fresh connection in PocketVegas.');
      throw error;
    }
  }else{await linkDevice(origin,await readCode(),location.file,{agentId:id,host});}
  return location;
}
export async function setup(host,origin,id,source,readCode){
  const location=await ensureDevice(host,origin,id,readCode);
  await save(location.program,await readFile(source));
  try{await register(host,id,location);}catch(e){
    throw Error('Paired. Open or install '+host+' and rerun the same setup command. '+(e.code==='ENOENT'?'Host command unavailable.':'Host registration needs attention.'));
  }
  console.log('Restart or reopen '+host+', then ask: Am I connected to PocketVegas? Use connection_status.');
}
