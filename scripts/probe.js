import { SessionAdapter, safeError } from '../src/sessions.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

// No identifiers, titles, paths, tokens, or raw process arguments leave this probe.
try {
  const adapter = new SessionAdapter();
  const connection = await adapter.connect();
  const summaries = Object.values(await adapter.allSummaries(connection));
  const projects = await adapter.projects();
  const models = await adapter.models();
  const client = new Client({ name: 'antigravity-readonly-probe', version: '0.1.0' });
  let mcpTools; let mcpTotal;
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../src/server.js', import.meta.url))], stderr: 'pipe' }));
    mcpTools = (await client.listTools()).tools.length;
    const listed = await client.callTool({ name: 'antigravity_list_sessions', arguments: { limit: 1 } });
    if (listed.isError) throw new Error('MCP read failed');
    mcpTotal = listed.structuredContent.total;
  } finally { await client.close(); }
  console.log(JSON.stringify({ desktop_version: connection.version, authentication: 'verified',
    summaries: summaries.length, top_level: summaries.filter(item => item.top_level).length,
    sidebar_candidates: summaries.filter(item => item.sidebar_candidate).length,
    projects_scope: projects.scope, projects_read: projects.projects.length,
    enabled_models: models.total, mcp_tools: mcpTools,
    mcp_list_total: mcpTotal, mutations: 0 }, null, 2));
} catch (error) { console.error(JSON.stringify(safeError(error))); process.exitCode = 1; }
