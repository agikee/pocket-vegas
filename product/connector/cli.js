import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import {background} from './background.js';
import { randomUUID } from 'node:crypto';
import { linkDevice,agentApi,poll } from './client.js';
import { receiptSink,deliver } from './delivery.js';
import { interpret,perform } from './intents.js';
let file=resolve(process.env.PV_AGENT_FILE||resolve(homedir(),'.config/pocketvegas/agent.json'));
const [cmd,...args]=process.argv.slice(2);
try {
  async function readCode(){
    process.stderr.write('Paste the one-time PocketVegas pairing code, then press Enter.\n');
    const {createInterface}=await import('node:readline/promises');
    const {Writable}=await import('node:stream');
    const terminal=Boolean(process.stdin.isTTY);
    const output=terminal?new Writable({write(_chunk,_encoding,next){next();}}):undefined;
    const input=createInterface({input:process.stdin,terminal,output});
    try{for await(const line of input)return line.trim();}finally{input.close();if(terminal)process.stderr.write('\n');}
    throw Error('A pairing code is required');
  }
  if(cmd==='protected-chat'){
    const {protectedChat}=await import('./protected-chat.js');
    await protectedChat(args[0],args[1],args[2],readCode);
  }else if(cmd==='setup'){
    const {setup}=await import('./setup.js');
    await setup(args[0],args[1],args[2],fileURLToPath(import.meta.url),readCode);
  }else if(cmd==='delegate-configure'||cmd==='delegate-source'){
    if(args.length<2 || cmd==='delegate-configure'&&args.length!==2)throw Error('Provide the connection file and the absolute local profile file or provider command.');
    const {configureDelegate}=await import('./profile.js');
    console.log(JSON.stringify(await configureDelegate(resolve(args[0]),resolve(args[1]),cmd==='delegate-source'?args.slice(2):undefined)));
  }else if(cmd==='claude-pretool'){
    if(args.length!==1)throw Error('Missing connection file');
    const chunks=[];
    let size=0;
    for await(const chunk of process.stdin){
      size+=chunk.length;
      if(size>1024*1024)throw Error('Invalid host attestation');
      chunks.push(chunk);
    }
    const {attestClaudeCall}=await import('./chat-identity.js');
    await attestClaudeCall(resolve(args[0]),JSON.parse(Buffer.concat(chunks)));
  }else if(cmd==='pair'){
    console.log('Linked '+(await linkDevice(args[0],await readCode(),file)).name);
  }else{
    if(['host-mcp','chat-mcp','meetings-configure','meetings-listen','meetings-receive-in','meetings-chat','meetings-status'].includes(cmd)){
      if(!args[0])throw Error('Provide the path to this connection’s agent.json');
      file=resolve(args[0]);
    }
    if(cmd==='desktop-extension'){
      const {ensureDevice}=await import('./setup.js');
      file=(await ensureDevice('claude-desktop',process.env.PV_ORIGIN,process.env.PV_AGENT_ID,()=>process.env.PV_PAIRING_CODE)).file;
      delete process.env.PV_PAIRING_CODE;
    }
    const api=await agentApi(file);
    if((cmd==='serve'||cmd?.startsWith('meetings-'))&&(await api('/notice')).mode==='onboarding')
      throw Error('Background delivery and meetings are unavailable in the onboarding pilot. Use the MCP connection for friends and settings.');
    if(cmd?.startsWith('meetings-') || (cmd==='chat' && /^(?:find a time for dinner|schedule\s+(?:a\s+)?meeting)\b/i.test(args.join(' ').trim()))){
      const {meetingHost,parseMeetingSentence}=await import('./meetings.js');
      const meetings=meetingHost(api,file);
      if(cmd==='meetings-configure'){
        if(!args[1])throw Error('Provide your private owner-host settings file.');
        console.log(JSON.stringify(await meetings.configure(resolve(args[1]))));
      }else if(cmd==='meetings-receive-in'){
        const {getPrivate}=await import('./private-record.js');
        const {nativeChatNamespace}=await import('./chat-identity.js');
        const {createChatBinding}=await import('./conversation.js');
        const {host}=await api('/connector/status'),{token}=await getPrivate(file);
        const chat=createChatBinding(api,file,nativeChatNamespace(token,host,args[1]));
        await meetingHost(api,file,{chat}).receiveDinners();
        console.log('Future dinner requests will go to this chat.');
      }else if(cmd==='meetings-chat'||cmd==='chat'){
        const message=cmd==='chat'?args:args.slice(1);
        console.log(JSON.stringify(await meetings.schedule(parseMeetingSentence(message.join(' ')))));
      }else if(cmd==='meetings-status'){
        console.log(JSON.stringify(await meetings.status({person:args.slice(1).join(' ')||undefined})));
      }else if(cmd==='meetings-listen'){
        await background(()=>meetings.tick());
      }else throw Error('Unknown meeting command');
    }else if(cmd==='serve'){
      const {meetingHost}=await import('./meetings.js');
      const meetings=meetingHost(api,file);
      const receive=await receiptSink(file);
      await background(async()=>{
        const active=await meetings.tick();
        const commands=await poll(api);
        const receipts=await deliver(api,receive);
        return active || commands+receipts>0;
      });
    }else if(cmd==='chat'){
      let intent;
      try{intent=interpret(args.join(' '),[]);}catch(error){if(error.message!=='choose_exact_friend')throw error;
        let directory;
        try{directory=await api('/friends');}catch(e){if(e.status!==403)throw e;const {target}=await api('/connector/delegation');directory=target?[target]:[];}
        intent=interpret(args.join(' '),directory);}
      if(intent.op==='receipt')throw Error('chat_binding_required');
      const result=await perform(api,intent,randomUUID());console.log(JSON.stringify(result,null,2));
    }else if(['mcp','host-mcp','desktop-extension','chat-mcp'].includes(cmd)){
      const dedicated=cmd==='chat-mcp';
      if(dedicated && !(args.length===1 || args.length===3 && args[1]==='--receive' && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(args[2])))
        throw Error('Use chat-mcp FILE [--receive REQUEST_ID]');
      const {serve}=await import('./mcp.js');
      await serve(api,file,{dedicated,receiveId:dedicated?args[2]:undefined});
    }else throw new Error('Use pair ORIGIN, serve, mcp, or chat MESSAGE');
  }
}catch(error){console.error(error.message);process.exitCode=1;}
