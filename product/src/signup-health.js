import {createHash,timingSafeEqual} from 'node:crypto';
import {ensure} from './input.js';
const hash=value=>createHash('sha256').update(value).digest();

export function verifyOperator(configuredToken,authorization){
  ensure(typeof configuredToken==='string'&&configuredToken.length>=32&&
    timingSafeEqual(hash('Bearer '+configuredToken),hash(authorization||'')),404,'not_found');
}
export async function signupHealth(pool,verification,configuredToken,authorization){
  verifyOperator(configuredToken,authorization);
  const checks={database:false,schema:false,sender:verification?(verification.send?'configured':'missing'):'development'};
  let delivery=null;
  try{
    await pool.query('SELECT 1');
    checks.database=true;
    const {rows:[result]}=await pool.query(`SELECT h.*,
      to_regprocedure('pv.take_auth_attempt(text[],integer[])') IS NOT NULL AS auth_limits_ready
      FROM pv.signup_operator_health() h`);
    checks.schema=result.current_schema&&result.auth_limits_ready;
    delivery={lastAccepted:result.last_accepted,lastUncertain:result.last_uncertain,lastRejected:result.last_rejected};
  }catch{ /* Older schemas and unavailable databases are reported without SQL or credentials. */ }
  const ready=checks.database&&checks.schema&&checks.sender!=='missing';
  return {status:ready?200:503,data:{ready,checks,delivery}};
}
