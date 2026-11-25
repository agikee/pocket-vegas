import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRoomInput, runDialogue } from './dialogue.mts';

test('only shared utterances reach the peer and dialogue returns no content', async () => {
  const input = parseRoomInput(Buffer.from(JSON.stringify({
    question: 'Which time works?', requester: 'Requester private note', recipient: 'Recipient private note',
    cutoff: new Date(Date.now() + 5000).toISOString(),
  })));
  const signal = new AbortController();
  let turns = 0;
  const result = await runDialogue(input, async messages => {
    const visible = JSON.stringify(messages);
    if (turns++ === 0) {
      assert.match(visible, /Requester private note/);
      assert.doesNotMatch(visible, /Recipient private note/);
      return 'Shared question';
    }
    assert.match(visible, /Shared question/);
    assert.match(visible, /Recipient private note/);
    assert.doesNotMatch(visible, /Requester private note/);
    signal.abort();
    return 'Discarded reply';
  }, signal.signal);
  assert.equal(turns, 2);
  assert.equal(result, undefined);
});

test('room input rejects extra fields, expired deadlines and oversized payloads', () => {
  const base = { question: 'Question?', requester: '', recipient: '', cutoff: new Date(Date.now() + 5000).toISOString() };
  for (const input of [
    { ...base, receipt: 'unexpected' },
    { ...base, cutoff: new Date(0).toISOString() },
    { ...base, requester: 'x'.repeat(2049) },
  ]) assert.throws(() => parseRoomInput(Buffer.from(JSON.stringify(input))));
});
