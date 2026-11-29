import {setTimeout as delay} from 'node:timers/promises';

const venues=['Juniper Kitchen','Cedar Café','Harbor Noodles'];
export async function practiceDecision(chat){
  const {id}=await chat.startPractice();
  // One MCP call normally returns the released choice. Repeating it after
  // an interrupted transport recovers the same scoped request and receipt.
  const end=Date.now()+14000;
  for(const wait of [0,9000,1000,2000,2000]){
    if(wait)await delay(Math.max(0,Math.min(wait,end-Date.now())));
    const [receipt]=await chat.run(id,'/receipts');
    if(receipt){
      const result={practice:true,receipt};
      if(receipt.outcome==='agreed')result.dinnerSpot=venues[receipt.option-1];
      else result.next='This practice decision ended without a choice. Start a new practice chat to try again.';
      return result;
    }
    const [request]=await chat.run(id,'/requests');
    if(request && ['withdrawn','declined','expired'].includes(request.status))return {id,practice:true,status:request.status,next:'This practice request is closed. Start a new practice chat to try again.'};
  }
  return {id,practice:true,status:'awaiting_receipt',next:'Ask me to check the practice decision again in this chat.'};
}
