import { database } from '../src/db.js';
import { uuid } from '../src/input.js';

async function main(args) {
  const [action, owner] = args;
  if (args.length !== 2 || !['suspend','reinstate'].includes(action)) {
    throw new Error('Usage: node bin/moderate-owner.js suspend|reinstate OWNER_UUID');
  }
  const id = uuid(owner);
  const pool = database('admin');
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const {rows:[{changed}]} = await pool.query('SELECT pv.set_owner_suspension($1,$2) AS changed',
          [id, action === 'suspend']);
        if (changed === null) throw new Error('Owner ID was not found');
        const state = action === 'suspend' ? 'suspended' : 'active';
        console.log(changed ? 'Owner is now '+state : 'Owner is already '+state);
        return;
      } catch (error) {
        if (attempt >= 3 || !['40P01','40001'].includes(error.code)) throw error;
      }
    }
  } finally {
    await pool.end();
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.code ? 'Moderation failed ('+error.code+')' : error.message);
  process.exitCode = 1;
});
