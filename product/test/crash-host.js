import { database } from '../src/db.js';
import { runNextRoom } from '../src/room/supervisor.js';
const pool=database('room');let guest;
await runNextRoom(pool,{onSpawn:pid=>{guest=pid;},provider:()=>{
 process.send({guest});return {completion:new Promise(()=>{})};
}});
await pool.end();
