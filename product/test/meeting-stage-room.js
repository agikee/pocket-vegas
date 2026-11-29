// Streamed over stdin inside the private staging room container. The live
// supervisor, role, guest launcher and guest code are the shipping versions.
import assert from 'node:assert/strict';
import {database,verifyRole} from '/app/src/db.js';
import {runNextRoom} from '/app/src/room/supervisor.js';

const [agreed,declined,marker]=process.argv.slice(2);
assert.ok(!(process.env.PV_OPENAI_API_KEY||process.env.PV_ANTHROPIC_API_KEY));
for(const id of [agreed,declined])assert.match(id,/^[0-9a-f-]{36}$/);
assert.match(marker,/^room-[a-f0-9-]{36}$/);
const pool=database('room'),pending=new Set([agreed,declined]);
await verifyRole(pool,'room');

// Take the ordinary claim inside a transaction. Roll it back if the queue
// head belongs to another staging exercise, before any input or guest is read.
const scopedPool={async connect(){
  const db=await pool.connect();
  return {
    on:db.on.bind(db),removeListener:db.removeListener.bind(db),release:db.release.bind(db),
    async query(sql,args){
      if(sql!=='SELECT * FROM pv.claim_room_v3($1)')return db.query(sql,args);
      await db.query('BEGIN');
      try{
        const result=await db.query(sql,args);
        assert.ok(result.rows.length===1 && pending.has(result.rows[0].id),'Expected only the two synthetic meeting jobs');
        await db.query('COMMIT');return result;
      }catch(error){await db.query('ROLLBACK');throw error;}
    }
  };
}};
let guests=0,turns=0;
const firstGuest=Promise.withResolvers();
const bothAtFirstTurn=Promise.withResolvers();
const waiting=new Set();
async function exercise(){
  let id,count=0,reason;
  await runNextRoom(scopedPool,{
    onClaim:claimed=>{id=claimed;},
    onSpawn:()=>{guests++;firstGuest.resolve();},
    provider:input=>{
      const data=JSON.parse(input[1].content);
      const privateReply=marker+'/'+id;
      assert.deepEqual(Object.keys(data).sort(),['conversation','position']);
      assert.deepEqual(data.position,{optionCount:1,accepted:(id===declined && count%2===1)?[]:[1]});
      // A different sentinel in each room reveals crossed or reused histories.
      assert.deepEqual(data.conversation,Array.from({length:count},(_,i)=>({speaker:i%2?'B':'A',message:privateReply})));
      if(count===0){
        waiting.add(id);
        if(waiting.size===2)bothAtFirstTurn.resolve();
      }
      count++;turns++;
      return {completion:bothAtFirstTurn.promise.then(()=>privateReply)};
    },
    onMetrics:m=>{reason=m.reason;}
  });
  assert.equal(reason,'completed');assert.equal(count,4);assert.ok(pending.delete(id));
}
try{
  const first=exercise();
  await Promise.race([firstGuest.promise,first]);
  await Promise.all([first,exercise()]);
  assert.equal(pending.size,0);assert.equal(guests,2);assert.equal(turns,8);
  console.log(JSON.stringify({guests,turns,overlappingRooms:waiting.size}));
}finally{await pool.end();}
