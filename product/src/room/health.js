import { verifyOperator } from '../signup-health.js';

export async function roomHealth(pool, token, authorization) {
  verifyOperator(token, authorization);
  try {
    const {rows:[state]} = await pool.query('SELECT * FROM pv.room_operator_health()');
    const checks = {worker:state.worker_ready, liveProcessor:state.live_worker_ready,
      queue:state.queue_ready, completions:state.completion_ready, budget:state.reserved<state.turn_limit};
    const ready = Object.values(checks).every(Boolean);
    return {status:ready?200:503,data:{ready,checks,
      totals:{completed:Number(state.completed),failed:Number(state.failed),missed:Number(state.missed)},
      budget:{reserved:state.reserved,dailyTurns:state.turn_limit}}};
  } catch {
    return {status:503,data:{ready:false,checks:{database:false}}};
  }
}
