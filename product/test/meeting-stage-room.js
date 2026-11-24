// Streamed over stdin inside the private staging room container. The live
// supervisor, role, guest launcher and guest code are the shipping versions.
import assert from 'node:assert/strict';
import {database,verifyRole} from '/app/src/db.js';
import {runNextRoom} from '/app/src/room/supervisor.js';

const [agreed,declined,marker]=process.argv.slice(2);
assert.ok(!process.env.PV_OPENAI_API_KEY);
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
      if(sql!=='SELECT * FROM pv.claim_room_v1()')return db.query(sql,args);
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
try{
  while(pending.size){
    let id,count=0,reason;
    await runNextRoom(scopedPool,{
      onClaim:claimed=>{id=claimed;},
      onSpawn:()=>{guests++;},
      provider:input=>{
        const data=JSON.parse(input[1].content);
        assert.deepEqual(Object.keys(data).sort(),['conversation','position']);
        assert.deepEqual(data.position,{optionCount:1,accepted:(id===declined && count%2===1)?[]:[1]});
        assert.deepEqual(data.conversation,Array.from({length:count},(_,i)=>({speaker:i%2?'B':'A',message:marker})));
        count++;turns++;
        return {completion:Promise.resolve(marker)};
      },
      onMetrics:m=>{reason=m.reason;}
    });
    assert.equal(reason,'completed');
    assert.equal(count,4);
    assert.ok(pending.delete(id));
  }
  assert.equal(guests,2);assert.equal(turns,8);
  console.log(JSON.stringify({guests,turns}));
}finally{await pool.end();}
