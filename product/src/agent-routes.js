// Both transports call the same scoped operations inside a database transaction.
import { connectionStatus,delegation,friends } from './directory.js';
import { requests } from './requests.js';
import { Problem } from './input.js';

export function agentRoute(db,actor,method,path,body,timing){
  if(path==='/connector/status'&&method==='GET')return connectionStatus(db,actor);
  if(path==='/connector/delegation'&&method==='GET')return delegation(db,actor);
  const friend=/^\/friends(?:\/([^/]+)(?:\/(access|field))?)?$/.exec(path);
  if(friend)return friends(db,actor,method,friend[1],friend[2],body);
  if(path.startsWith('/receipts')||path.startsWith('/requests'))return requests(db,actor,method,path,body,timing);
  throw new Problem(404,'not_found');
}
