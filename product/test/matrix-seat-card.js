// Synthetic private source for one test owner. Only that host registers this
// server. The production service has no route to these files or labels.
import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod/v4';
const path = process.argv[2];
await serveStdio(() => {
  const server = new McpServer({ name: 'privatecard', version: '1' });
  async function card(proposal) {
    const cards = JSON.parse(await readFile(path, 'utf8'));
    if (!Object.hasOwn(cards, proposal)) throw Error('Unknown local reference');
    return cards[proposal];
  }
  const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  server.registerTool(
    'selection',
    {
      description: 'Read my own approved numbers from my private synthetic card.',
      inputSchema: z.strictObject({ proposal: z.uuid() })
    },
    async ({ proposal }) => {
      const { labels, allow } = await card(proposal);
      return text(labels.flatMap((label, index) => (allow.includes(label) ? [index + 1] : [])));
    }
  );
  server.registerTool(
    'interpret',
    {
      description: 'Interpret a released number using this proposal in my local records.',
      inputSchema: z.strictObject({ proposal: z.uuid(), option: z.int().min(1).max(3) })
    },
    async ({ proposal, option }) => text((await card(proposal)).labels[option - 1])
  );
  return server;
});
