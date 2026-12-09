import { readFile } from 'node:fs/promises';

const urlFile = process.env.AGY_MCP_URL_FILE;
if (!urlFile) throw new Error('AGY_MCP_URL_FILE is required');
const mcpUrl = (await readFile(urlFile, 'utf8')).trim();
if (!mcpUrl) throw new Error('MCP URL file is empty');
const parsedUrl = new URL(mcpUrl);
if (parsedUrl.hostname !== '127.0.0.1' || parsedUrl.protocol !== 'http:') throw new Error('MCP URL must be HTTP loopback');
process.env.NO_PROXY = [process.env.NO_PROXY, '127.0.0.1'].filter(Boolean).join(',');
process.env.no_proxy = [process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');

const inFlight = new Set<Promise<void>>();
function emit(value: unknown): void { process.stdout.write(JSON.stringify(value) + '\n'); }
async function forward(line: string): Promise<void> {
  let message: Record<string, unknown>;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const notification = typeof message.method === 'string' && message.method.startsWith('notifications/');
  try {
    const response = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: line, redirect: 'error' });
    const body = await response.text();
    if (!response.ok) throw new Error('MCP HTTP ' + response.status + (body ? ': ' + body.slice(0, 1000) : ''));
    if (notification || !hasId) return;
    if (response.status === 202 || !body.trim()) throw new Error('MCP response was empty');
    emit(JSON.parse(body));
  } catch (error) {
    if (hasId && !notification) emit({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
  }
}
const decoder = new TextDecoder();
let buffer = '';
function enqueue(line: string): void {
  const trimmed = line.trim(); if (!trimmed) return;
  const task = forward(trimmed); inFlight.add(task); void task.finally(() => inFlight.delete(task));
}
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let at: number;
  while ((at = buffer.indexOf('\n')) !== -1) { enqueue(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
}
buffer += decoder.decode(); enqueue(buffer);
await Promise.allSettled(inFlight);
