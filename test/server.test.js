import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from '../src/server.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SessionAdapter } from '../src/sessions.js';
import { fileURLToPath } from 'node:url';

test('official SDK roundtrip lists tools, handles calls and returns sanitized errors', async () => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'synthetic-test', version: '1' });
  const server = createServer(new SessionAdapter({ discovery: async () => { throw new Error('synthetic-secret'); } }));
  await server.connect(serverSide); await client.connect(clientSide);
  try {
    const listed = await client.listTools(); assert.equal(listed.tools.length, 10);
    assert.equal(listed.tools.find(tool => tool.name === 'antigravity_list_models').annotations.readOnlyHint, true);
    assert.equal(listed.tools.find(tool => tool.name === 'antigravity_create_project').annotations.readOnlyHint, false);
    assert.equal(listed.tools.find(tool => tool.name === 'antigravity_create_session').annotations.readOnlyHint, false);
    const invalid = await client.callTool({ name: 'antigravity_list_sessions', arguments: { initial_prompt: 'No' } });
    assert.equal(invalid.isError, true); assert.equal(invalid.structuredContent.error.code, 'INVALID_ARGUMENT');
    const failed = await client.callTool({ name: 'antigravity_list_sessions', arguments: {} });
    assert.equal(failed.isError, true); assert.doesNotMatch(JSON.stringify(failed), /synthetic-secret/);
    const disabled = await client.callTool({ name: 'antigravity_create_session', arguments: { request_id: '11111111-1111-4111-8111-111111111111', title: 'Synthetic' } });
    assert.equal(disabled.structuredContent.error.code, 'WRITES_DISABLED');
    const send = await client.callTool({ name: 'antigravity_send_message', arguments: {
      request_id: '22222222-2222-4222-8222-222222222222', session_id: 'synthetic-session', message: 'Hello',
    } });
    assert.equal(send.structuredContent.error.code, 'WRITES_DISABLED');
    const reply = await client.callTool({ name: 'antigravity_get_reply', arguments: { session_id: 'synthetic-session' } });
    assert.equal(reply.structuredContent.error.code, 'INVALID_ARGUMENT');
    assert.equal(listed.tools.find(tool => tool.name === 'antigravity_get_reply').annotations.readOnlyHint, true);
    const unknown = await client.callTool({ name: 'constructor', arguments: {} });
    assert.equal(unknown.structuredContent.error.code, 'UNKNOWN_TOOL');
  } finally { await client.close(); await server.close(); }
});

test('real stdio handshake and tool listing use clean protocol stdout', async () => {
  const client = new Client({ name: 'synthetic-stdio', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.js', import.meta.url))], stderr: 'pipe' });
  await client.connect(transport);
  try { assert.equal((await client.listTools()).tools.length, 10); }
  finally { await client.close(); }
});
