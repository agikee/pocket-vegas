import { readFile,mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { perform } from './intents.js';

export function apiClient(origin,token) {
  const url=new URL(origin);
  if(url.origin!==origin||!(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname)))throw new Error('Use an HTTPS service or loopback development origin');
  return async(path,method='GET',body)=>{
    if(!/^\/[a-zA-Z0-9/?=_&:.%+-]+$/.test(path)||path.startsWith('//')||path.includes('..'))throw new Error('Invalid API route');
    const res=await fetch(origin+'/api/v1'+path,{method,redirect:'error',headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(8000)});
    const result=await res.json();if(!res.ok) throw Object.assign(new Error(result.error),{status:res.status});return result;
  };
}
export async function linkDevice(origin,code,file,expected={}) {
  await mkdir(dirname(file),{recursive:true,mode:0o700});
  // Reserve the private destination first so a retry cannot overwrite a different connection.
  const {open,unlink}=await import('node:fs/promises');
  const out=await open(file,'wx',0o600);
  try{
    const pair=await apiClient(origin)('/pair','POST',{code,...expected});
    await out.writeFile(JSON.stringify({origin,agentId:pair.agent.id,token:pair.token})+'\n');
    await out.sync();return {name:pair.agent.name,id:pair.agent.id};
  }catch(error){await unlink(file);throw error;}finally{await out.close();}
}
export async function agentApi(file) {
  const {stat}=await import('node:fs/promises');
  if((await stat(file)).mode&0o077)throw new Error('Agent credential file must be private (chmod 600)');
  const {origin,token,agentId}=JSON.parse(await readFile(file,'utf8'));
  const api=apiClient(origin,token);
  return Object.defineProperty(api,'pairedAudience',{value:Object.freeze({origin,agentId})});
}
export async function poll(api) {
  const jobs=await api('/connector/inbox');
  let completed=0;
  for(const job of jobs) {
    let outcome='done',reference=null;
    try{
      const result=await perform(api,job.intent,job.id);reference=result.request?.id??result.receipt?.id??null;
    }catch(error){
      if(!error.status || error.status===429 || error.status>=500) continue;
      outcome=error.status===409?'conflict':error.status===403?'denied':'unavailable';
    }
    await api('/connector/inbox/'+job.id,'PUT',{outcome,reference});
    completed++;
  }
  return completed;
}
