// Calls one tool of the MCP server over stdio and prints the result. Handy for trying
// the tools by hand, exactly as an agent harness would call them:
//
//   node scripts/mcp-call.mjs list_runs
//   node scripts/mcp-call.mjs start_run '{"script":"examples/export-invoice.ts"}'
//   node scripts/mcp-call.mjs wait_for_run '{"run":"<id>"}'
//
// Image content is saved next to the working directory's scratch folder and its path printed.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [tool, json] = process.argv.slice(2);
if (!tool) {
  console.error('Usage: node scripts/mcp-call.mjs <tool> [json arguments]');
  process.exit(1);
}
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, [join(root, 'packages', 'debugger', 'bin', 'selfheal.mjs'), 'mcp'], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'inherit'] });
let buffer = '';
const waiting = new Map();
child.stdout.setEncoding('utf8').on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  }
});
const request = (id, method, params) =>
  new Promise((resolve) => {
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-call', version: '0' } });
child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
if (tool === '--list') {
  const listed = await request(2, 'tools/list');
  for (const item of listed.result.tools) console.log(`${item.name}\n    ${item.description}\n`);
} else {
  const response = await request(2, 'tools/call', { name: tool, arguments: json ? JSON.parse(json) : {} });
  if (response.error) console.error(`error ${response.error.code}: ${response.error.message}`);
  else {
    if (response.result.isError) console.log('[tool reported an error]');
    let images = 0;
    for (const part of response.result.content) {
      if (part.type === 'text') console.log(part.text);
      else if (part.type === 'image') {
        const dir = join(process.cwd(), '.chaos', 'mcp-call');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `image-${Date.now()}-${images++}.jpg`);
        writeFileSync(file, Buffer.from(part.data, 'base64'));
        console.log(`\n[image saved to ${file}]`);
      }
    }
  }
}
child.stdin.end();
child.kill();
