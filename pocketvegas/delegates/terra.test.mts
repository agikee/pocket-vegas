import assert from 'node:assert/strict';
import test from 'node:test';
import { runTerraSample } from './terra-sample.mts';

test('Terra alternates scoped prompts and credentials and requests no reasoning or response storage', async () => {
  let calls = 0;
  const turns = await runTerraSample({ requester: 'first', recipient: 'second' }, async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const maya = calls % 2 === 0;
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + (maya ? 'first' : 'second'));
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'gpt-6.1-terra');
    assert.deepEqual(body.reasoning, { effort: 'none' });
    assert.equal(body.store, false);
    assert.equal(body.tools, undefined);
    assert.equal(body.previous_response_id, undefined);
    assert.equal(body.input.length, 2 + calls);
    assert.equal(JSON.stringify(body.input).includes('job interview'), !maya);
    calls++;
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Turn ' + calls }] }] });
  });
  assert.equal(calls, 6);
  assert.deepEqual(turns.slice(0, 2), [{ speaker: 'Maya', text: 'Turn 1' }, { speaker: 'Alex', text: 'Turn 2' }]);
});
