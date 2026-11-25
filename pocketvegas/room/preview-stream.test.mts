import assert from 'node:assert/strict';
import test from 'node:test';
import { newPreview, applyPreviewEvent } from '../../deploy/smoke-room/preview-events.mts';
import { streamPublicTurn } from './local-model.mts';

test('public text is visible before the model finishes, even across split SSE frames', async t => {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
  t.mock.method(globalThis, 'fetch', async () => new Response(stream));
  const encoder = new TextEncoder();
  const first = Promise.withResolvers<void>();
  const chat = newPreview();
  applyPreviewEvent(chat, { type: 'start', turn: 0 });
  const completion = streamPublicTurn([], AbortSignal.timeout(3000), text => {
    applyPreviewEvent(chat, { type: 'text', turn: 0, text });
    first.resolve();
  });
  const frame = encoder.encode('data: {"choices":[{"delta":{"content":"Hi 👋"}}]}\r\n\r\n');
  output.enqueue(frame.slice(0, frame.indexOf(0xf0) + 1));
  output.enqueue(frame.slice(frame.indexOf(0xf0) + 1));
  await first.promise;
  assert.deepEqual(chat.turns, [{ speaker: 'maya', text: 'Hi 👋' }]);
  assert.equal(chat.writing, true);
  output.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":" Alex"}}]}\n\ndata: [DONE]\n\n'));
  output.close();
  assert.equal(await completion, 'Hi 👋 Alex');
  applyPreviewEvent(chat, { type: 'end', turn: 0 });
  assert.equal(chat.writing, false);
  assert.throws(() => applyPreviewEvent(chat, { type: 'text', turn: 0, text: 'late' }));
  applyPreviewEvent(chat, { type: 'start', turn: 1 });
  assert.equal(chat.turns[1]?.speaker, 'alex');
});

test('an interrupted inference stream cannot complete a public turn', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
  await assert.rejects(streamPublicTurn([], new AbortController().signal, () => {}), /Incomplete inference stream/);
});

test('the final Hermes response determines the recorded turn, including when the provider buffered the stream', () => {
  const chat = newPreview();
  applyPreviewEvent(chat, { type: 'start', turn: 0 });
  applyPreviewEvent(chat, { type: 'end', turn: 0, text: 'What is the title?' });
  applyPreviewEvent(chat, { type: 'start', turn: 1 });
  applyPreviewEvent(chat, { type: 'text', turn: 1, text: 'Partial reply' });
  applyPreviewEvent(chat, { type: 'end', turn: 1, text: 'The title is Copper Finch 123456.' });
  assert.deepEqual(chat.turns.at(-1), { speaker: 'alex', text: 'The title is Copper Finch 123456.' });
  assert.equal(chat.writing, false);
});
