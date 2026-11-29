// The owner runs this launcher outside the personal agent. Only a disposable
// MCP socket, the host runtime and an empty workspace enter the Linux mount
// namespace. A new launcher independently salts every native chat binding.
import {spawn,execFile} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {tmpdir,homedir} from 'node:os';
import {join,dirname,delimiter} from 'node:path';
import {access,open,mkdir,mkdtemp,realpath,writeFile,rm} from 'node:fs/promises';
import {promisify} from 'node:util';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {ensureDevice} from './setup.js';
import {agentApi} from './client.js';
import {serve} from './mcp.js';
import {conversationTools,nativeChatNamespace} from './chat-identity.js';

const exec=promisify(execFile);
const bubblewrap='/usr/bin/bwrap';
async function executable(name){
  for(const dir of (process.env.PATH??'').split(delimiter).filter(Boolean)){
    const file=join(dir,name);
    try{await access(file,1);return await realpath(file);}catch{/* Try the next installed directory. */}
  }
  throw Error('Install the '+name+' CLI on this Linux host first.');
}
const pipeRelay=`const net=require('node:net');
const hook=process.argv[2]==='hook';
const sock=net.connect(hook?'/pv/run/hook':'/pv/run/mcp');
sock.on('error',()=>process.exit(1));
process.stdin.pipe(sock);sock.pipe(process.stdout);`;
async function confinedArgs(paths){
  const args=['--unshare-all','--share-net','--die-with-parent','--new-session','--cap-drop','ALL',
    '--clearenv','--setenv','HOME','/user','--setenv','PATH','/pv:/usr/local/bin:/usr/bin:/bin',
    '--setenv','TERM',process.env.TERM||'xterm','--proc','/proc','--dev','/dev','--tmpfs','/tmp'];
  for(const path of ['/usr','/lib','/lib64','/bin','/etc/ssl','/etc/resolv.conf','/etc/hosts','/etc/nsswitch.conf','/etc/ld.so.cache']){
    try{await access(path);args.push('--ro-bind',path,path);}catch{/* Distribution-specific path. */}
  }
  args.push('--dir','/pv','--ro-bind',paths.host,'/pv/host','--ro-bind',process.execPath,'/pv/node',
    '--ro-bind',paths.runtime,'/pv/run','--tmpfs','/user','--tmpfs','/work','--chdir','/work');
  return args;
}
function listen(path,handler){
  const server=createServer(handler);
  server.listen(path);
  return once(server,'listening').then(()=>server);
}
export async function protectedChat(host,origin,id,readCode){
  if(process.platform!=='linux'||!['codex','claude-code'].includes(host))throw Error('Protected chat requires Linux, bubblewrap, and Codex or Claude Code.');
  await access(bubblewrap,1).catch(()=>{throw Error('Install the Linux bubblewrap package to open a protected chat.');});
  const binary=await executable(host==='codex'?'codex':'claude');
  const paths=await ensureDevice(host,origin,id,readCode);
  const api=await agentApi(paths.file);
  const base=await mkdtemp(join(tmpdir(),'pv-protected-'));
  const runtime=join(base,'run'),probe=join(base,'private-check');
  const servers=[],connections=new Set(),stopped=new AbortController();
  let heartbeat,hostProcess,serving,login;
  try{
    await mkdir(runtime,{mode:0o700});
    await writeFile(probe,randomBytes(24),{mode:0o600});
    await writeFile(join(runtime,'relay.cjs'),pipeRelay,{mode:0o400});
    // Only this host's model login can be copied. Histories, tools, hooks,
    // PocketVegas credentials, and the owner's actual home stay outside.
    const auth=host==='codex'?'.codex/auth.json':'.claude/.credentials.json';
    try{login=await open(join(homedir(),auth),'r');}
    catch(error){if(error.code!=='ENOENT')throw error;}
    const args=await confinedArgs({host:binary,runtime});
    const check=`const fs=require('fs');if(!fs.existsSync('/pv/run/relay.cjs'))process.exit(2);
      for(const p of process.argv.slice(1)){try{fs.openSync(p,'r');process.exit(3)}catch(e){if(!['EACCES','ENOENT','ENOTDIR','EPERM'].includes(e.code))process.exit(4)}}`;
    await exec(bubblewrap,[...args,'/pv/node','-e',check,paths.file,probe,dirname(paths.file),'/proc/1/root'+paths.file],{timeout:10000})
      .catch(()=>{throw Error('The Linux isolation check failed. Check bubblewrap/user namespace support and the installed Node runtime.');});
    const key=randomBytes(32).toString('base64url'), attestations=new Map();
    const name='pocketvegas-'+id.slice(0,12);
    function identity(tool,ctx){
      const meta=ctx?.mcpReq?._meta;
      if(host==='codex')return nativeChatNamespace(key,host,meta?.threadId);
      const use=meta?.['claudecode/toolUseId'],entry=attestations.get(use);
      attestations.delete(use);
      if(!entry||entry.tool!==tool||Date.now()-entry.when>120000)throw Object.assign(Error('chat_binding_required'),{status:403});
      return nativeChatNamespace(key,host,entry.session,entry.agent);
    }
    const track=s=>{connections.add(s);s.once('error',()=>s.destroy());s.once('close',()=>connections.delete(s));};
    if(host==='claude-code'){
      servers.push(await listen(join(runtime,'hook'),socket=>{
        track(socket);let length=0;const parts=[];
        socket.setTimeout(2000,()=>socket.destroy());socket.on('data',b=>{length+=b.length;if(length>65536)socket.destroy();else parts.push(b);});
        socket.on('end',()=>{
          try{
            const e=JSON.parse(Buffer.concat(parts));
            const tool=conversationTools.find(t=>e.tool_name==='mcp__'+name+'__'+t);
            if(e.hook_event_name!=='PreToolUse'||!tool||typeof e.tool_use_id!=='string'||e.tool_use_id.length>256)return;
            for(const [k,v] of attestations)if(Date.now()-v.when>120000)attestations.delete(k);
            if(attestations.size<256)attestations.set(e.tool_use_id,{tool,session:e.session_id,agent:e.agent_id??null,when:Date.now()});
          }catch{/* An invalid attestation cannot authorize a tool. */}
        });
      }));
    }
    let used=false;
    servers.push(await listen(join(runtime,'mcp'),socket=>{
      track(socket);if(used){socket.destroy();return;}used=true;
      serving=serve(api,paths.file,{identityFor:identity,transport:new StdioServerTransport(socket,socket)});
      serving.catch(()=>socket.destroy());
    }));
    const cliArgs=[];
    if(host==='codex'){
      cliArgs.push('-c','mcp_servers.'+name+'.command="/pv/node"','-c','mcp_servers.'+name+'.args=["/pv/run/relay.cjs"]');
    }else{
      await writeFile(join(runtime,'mcp.json'),JSON.stringify({mcpServers:{[name]:{command:'/pv/node',args:['/pv/run/relay.cjs']}}}));
      await writeFile(join(runtime,'settings.json'),JSON.stringify({hooks:{PreToolUse:[{matcher:'^mcp__'+name+'__',hooks:[{type:'command',command:'/pv/node /pv/run/relay.cjs hook'}]}]}}));
      cliArgs.push('--strict-mcp-config','--mcp-config','/pv/run/mcp.json','--settings','/pv/run/settings.json');
    }
    const report=()=>api('/connector/isolation','PUT',{verified:true});
    await report();heartbeat=setInterval(()=>report().catch(()=>{}),45000);heartbeat.unref();
    // --file consumes this descriptor during namespace creation. The login and
    // anything the agent writes disappear with its tmpfs, including on SIGKILL.
    const loginArgs=login?['--dir','/user/'+dirname(auth),'--perms','0600','--file','3','/user/'+auth]:[];
    hostProcess=spawn(bubblewrap,[...args,...loginArgs,'/pv/host',...cliArgs],{
      stdio:login?['inherit','inherit','inherit',login.fd]:'inherit',signal:stopped.signal});
    if(login){await login.close();login=null;}
    const [status]=await once(hostProcess,'exit');
    if(status!==0)throw Error('The protected agent closed without a successful exit.');
  }finally{
    clearInterval(heartbeat);await login?.close();
    for(const socket of connections)socket.destroy();
    for(const s of servers)s.close();
    if(serving)await (await serving.catch(()=>null))?.close();
    if(hostProcess&&hostProcess.exitCode===null&&!hostProcess.signalCode)stopped.abort();
    await rm(base,{recursive:true,force:true});
  }
}
