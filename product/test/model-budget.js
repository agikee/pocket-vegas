// A conservative upper estimate for a single synthetic room at the listed rate ceilings.
// The public check verifies the installed model and limits before approving its only room.
export function roomCheckBudget(model, configured) {
  const rates = {
    'gpt-6.1-terra': [2, 10],
    'claude-haiku-5-5': [1, 5],
  }[model];
  if (!rates) throw Error('Review pricing for this model before running a live room check');
  // Across four turns there are 0+1+2+3 prior messages. A code unit takes at
  // most six bytes in the JSON text; reserve 2048 more tokens per turn for framing and the synthetic position.
  const inputCeiling = 6 * 2400 * 6 + 4 * 2048;
  const outputCeiling = 4 * 160;
  const estimate = (inputCeiling * rates[0] + outputCeiling * rates[1]) / 1e6;
  const budget = Number(configured);
  if (!Number.isFinite(budget) || budget < estimate) throw Error('Set PV_CHECK_MAX_USD to at least '+estimate+' for one synthetic room');
  return {budget, estimate};
}
