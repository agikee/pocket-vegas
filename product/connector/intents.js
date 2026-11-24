// Only owner-to-agent requests use this grammar. Private room messages have no command path.
export function interpret(message, friends) {
  const text=message.trim().replace(/[.!?]+$/,'').replace(/[’‘]/g,"'");
  const target=name=>{
    const matches=friends.filter(f=>f.state==='accepted'&&f.peer.name.toLowerCase()===name.trim().toLowerCase());
    if(matches.length!==1) throw new Error('choose_exact_friend');
    return matches[0];
  };
  if(/^(?:show(?: me)?|list)(?: my)? friends$/i.test(text)) return {op:'friends'};
  if(/^(?:show(?: me)?|get)(?: my)? latest receipt$/i.test(text)) return {op:'receipt'};
  let m=/^what can (.+) see$/i.exec(text);
  if(m) return {op:'inspect',friend:target(m[1]).id};
  m=/^(allow|stop) (.+?) (?:to send requests|from sending requests)$/i.exec(text);
  if(m){
    const f=target(m[2]);return {op:'grant',friend:f.id,revision:f.outgoing.revision,field:'invite',enabled:m[1].toLowerCase()==='allow'};
  }
  throw new Error('unknown_command');
}

export async function perform(api,intent,key){
  switch(intent.op) {
    case 'friends': return {people:await api('/friends')};
    case 'inspect': return {access:await api('/friends/'+intent.friend+'/access')};
    case 'grant': {
      try{
        await api('/friends/'+intent.friend+'/field','PUT',{revision:intent.revision,field:intent.field,enabled:intent.enabled});
      }catch(error){
        if(error.status!==409)throw error;
        const {target}=await api('/connector/delegation');
        if(target?.id!==intent.friend||target.outgoing.revision!==intent.revision+1||target.outgoing[intent.field]!==intent.enabled)throw error;
      }
      return {saved:true};
    }
    case 'receipt': return {receipt:(await api('/receipts'))[0]??null};
    default: throw new Error('unknown_command');
  }
}
