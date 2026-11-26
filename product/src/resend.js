// Only the API receives the sending credential. A lost acknowledgement can
// mean Resend already delivered the message; retry the identical payload.
export function resendMailer({apiKey,from,transport=fetch}) {
  if(!apiKey?.trim() || !/^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+\.[^\s@<>,;:"\\]+$/.test(from||''))return null;
  return async function send({to,subject,text,idempotencyKey}){
    const body=JSON.stringify({from:'PocketVegas <'+from+'>',to:[to],subject,text});
    for(let attempt=0;attempt<2;attempt++){
      try{
        const response=await transport('https://api.resend.com/emails',{
          method:'POST',redirect:'error',signal:AbortSignal.timeout(3500),
          headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json','Idempotency-Key':idempotencyKey},body,
        });
        if(response.ok && typeof (await response.json())?.id==='string')return 'accepted';
        if(response.status===429||response.status===409)return 'uncertain';
        if(response.status>=400&&response.status<500&&response.status!==408)return attempt===0?'rejected':'uncertain';
      }catch{ /* Treat connection loss and truncated acknowledgements alike. */ }
    }
    return 'uncertain';
  };
}
