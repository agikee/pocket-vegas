import { request } from 'node:https';
import { roomPolicy } from './policy.js';
export const model=roomPolicy.model;
// Resolve the outer promise only once the authorized request has been handed
// to the socket. The caller holds both owners' authority locks until then.
export function openAI(input,{signal},send=request,key=process.env.PV_OPENAI_API_KEY){
  if(!key)throw Error('Provider credential unavailable');
  const body=JSON.stringify({model,reasoning:{effort:'none'},store:false,max_output_tokens:160,input});
  let sent,failed;
  const dispatched=new Promise((ok,no)=>{sent=ok;failed=no;});
  const completion=new Promise((resolve,reject)=>{
    const req=send('https://api.openai.com/v1/responses',{method:'POST',signal,
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{
      const parts=[];let length=0;
      res.on('error',reject);res.on('data',part=>{length+=part.length;if(length>128000)res.destroy(Error('Provider response exceeds limit'));else parts.push(part);});
      res.on('end',()=>{
        try{
          if(res.statusCode!==200)throw Error('Provider declined request');
          const json=JSON.parse(Buffer.concat(parts));
          const text=json.output?.filter(x=>x.type==='message').flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join(' ');
          if(!text||typeof text!=='string')throw Error('Provider returned no message');
          resolve(text.slice(0,2400));
        }catch{reject(Error('Provider reply unavailable'));}
      });
    });
    req.setTimeout(10000,()=>req.destroy(Error('Provider timed out')));
    req.on('error',e=>{failed(e);reject(e);});req.once('finish',sent);req.end(body);
  });
  completion.catch(()=>{});
  return dispatched.then(()=>({completion}));
}
