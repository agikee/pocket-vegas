// Disposable review with paired agents and two synthetic results.
import { writeFile,unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { enrolled } from './enrolled.js';
import { decide } from '../src/worker.js';
import { runNextRoom } from '../src/room/supervisor.js';
import { productRoot } from '../src/db.js';
const cleanup=[],t={after(fn){cleanup.unshift(fn);}};
let stopping=false;
process.on('SIGTERM',()=>{stopping=true;});process.on('SIGINT',()=>{stopping=true;});
try{
 const x=await enrolled(t,{intakeSeconds:3600,decisionSeconds:3,releaseSeconds:3.2});
 const {id}=await x.propose();await x.approve(id);
 const other=await x.propose({accepted:[]});await x.approve(other.id);
 await x.propose();
 const file=join(productRoot,'.local/design-review-decisions.json');
 await writeFile(file,JSON.stringify({origin:x.api.origin,owners:[x.ownerA,x.ownerB].map(({email,password})=>({email,password}))}),{flag:'wx',mode:0o600});
 cleanup.unshift(()=>unlink(file));
 console.log('Design review environment ready at '+x.api.origin);
 const work=[()=>decide(x.pools.decision),()=>runNextRoom(x.pools.room,{provider:()=>({completion:Promise.resolve('Reviewed.')})})];
 await Promise.all(work.map(async tick=>{while(!stopping){await tick();await delay(150);}}));
}finally{for(const finish of cleanup)await finish();}
