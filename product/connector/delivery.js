import { mkdir,open,readFile,link,unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// This is the original agent's memory. Its only write accepts the typed release
// projection. A retry after a crash between durable storage and ACK is harmless.
export async function receiptSink(file){
 const {agentId}=JSON.parse(await readFile(file,'utf8'));
 const folder=join(file+'.receipts',agentId);
 await mkdir(folder,{recursive:true,mode:0o700});
 return async record=>{
   if(!/^[a-f0-9-]{36}$/.test(record.id)||!['agreed','no_agreement','unavailable'].includes(record.outcome))throw Error('Invalid receipt');
   const {id,friend,proposal,option,outcome}=record;
   const target=join(folder,id+'.json'),temp=join(folder,randomUUID()+'.tmp');
   const out=await open(temp,'wx',0o600);
   try{
     await out.writeFile(JSON.stringify({id,friend,proposal,option,outcome})+'\n');await out.sync();
     await out.close();try{await link(temp,target);}catch(error){if(error.code!=='EEXIST')throw error;}
     const dir=await open(folder,'r');try{await dir.sync();}finally{await dir.close();}
   }finally{await out.close();await unlink(temp);}
 };
}
export async function deliver(api,receive){
 const inbox=await api('/connector/deliveries');
 for(const receipt of inbox){
   await receive(receipt);
   await api('/connector/deliveries/'+receipt.id,'PUT',{});
 }
 return inbox.length;
}
