import { request } from 'node:https';
import { roomPolicy } from './policy.js';
import { modelProvider } from '../model-provider.js';

const transports = {
  openai: {
    url: 'https://api.openai.com/v1/responses',
    headers: key => ({Authorization: 'Bearer ' + key}),
    payload: (model, input) => ({model, reasoning: {effort: 'none'}, store: false, max_output_tokens: 160, input}),
    textBlocks: reply => reply.output.filter(item => item.type === 'message')
      .flatMap(item => item.content).filter(block => block.type === 'output_text'),
  },
  anthropic: {
    url: 'https://api.anthropic.com/v1/messages',
    headers: key => ({'x-api-key': key, 'anthropic-version': '2023-06-01'}),
    payload: (model, [instruction, turn]) => ({
      model, max_tokens: 160, thinking: {type: 'disabled'}, output_config: {effort: 'low'},
      system: instruction.content, messages: [turn],
    }),
    textBlocks(reply) {
      if (reply.type !== 'message' || reply.role !== 'assistant' || reply.stop_reason !== 'end_turn') {
        throw Error('Incomplete provider turn');
      }
      return reply.content.filter(block => block.type === 'text');
    },
  },
};

export function createGateway(provider = modelProvider, send = request, key = process.env[provider.keyEnv]) {
  const transport = transports[provider.id];
  async function dispatch(input, {signal}) {
    if (!key?.trim()) throw Error('Provider credential unavailable');
    signal.throwIfAborted();
    const body = JSON.stringify(transport.payload(provider.model, input));
    const headers = {...transport.headers(key), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)};

    // Keep the owners' authorization locks until the request is handed to the socket.
    const dispatched = Promise.withResolvers();
    const completion = new Promise((resolve, reject) => {
      const req = send(transport.url, {method: 'POST', signal, headers}, res => {
        const parts = [];
        let length = 0;
        res.on('error', reject);
        res.on('data', part => {
          length += part.length;
          if (length > 128000) res.destroy(Error('Provider response exceeds limit'));
          else parts.push(part);
        });
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw Error();
            const blocks = transport.textBlocks(JSON.parse(Buffer.concat(parts)));
            if (!blocks.length || blocks.some(block => typeof block.text !== 'string')) throw Error();
            const text = blocks.map(block => block.text).join(' ');
            if (!text.trim()) throw Error();
            resolve(text.slice(0, roomPolicy.maxReplyChars));
          } catch {
            reject(Error('Provider reply unavailable'));
          }
        });
      });
      req.once('error', reject);
      req.once('finish', dispatched.resolve);
      req.setTimeout(10000, () => req.destroy(Error('Provider timed out')));
      req.end(body);
    });
    completion.catch(dispatched.reject);
    await dispatched.promise;
    return {completion};
  }
  return Object.assign(dispatch, {externalModel:true});
}
