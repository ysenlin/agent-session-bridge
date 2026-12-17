#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SessionAdapter, safeError } from '../src/sessions.js';

function parseCli(argv) {
  const [sessionId, ...rest] = argv;
  let message;
  let delivery = 'when_idle';
  let model;
  let allowTools;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--message') message = rest[++i];
    else if (arg === '--delivery') delivery = rest[++i];
    else if (arg === '--model') model = rest[++i];
    else if (arg === '--no-allow-tools') allowTools = false;
    else if (arg === '--allow-tools') {
      const next = rest[i + 1];
      if (next === 'true' || next === 'false') { allowTools = next === 'true'; i++; }
      else allowTools = true;
    }
    else throw new Error(`Unknown option: ${arg}`);
  }
  return {
    sessionId: typeof sessionId === 'string' ? sessionId.trim().replace(/^(?:antigravity|conversation):\/\//i, '') : '',
    message,
    delivery,
    model,
    allowTools,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const { sessionId, message, delivery, model, allowTools } = parseCli(process.argv.slice(2));
    if (!sessionId || !message) {
      console.error(JSON.stringify({ code: 'INVALID_ARGUMENT', message: 'Usage: antigravity-send.mjs <session_id|antigravity://id> --message <text> [--delivery when_idle|interrupt] [--model <id>] [--allow-tools|--no-allow-tools]' }));
      process.exitCode = 1;
    } else {
      const adapter = new SessionAdapter({ allowWrites: true });
      const result = await adapter.send({
        request_id: randomUUID(),
        session_id: sessionId,
        message,
        delivery,
        ...(model !== undefined ? { model } : {}),
        ...(allowTools !== undefined ? { allow_tools: allowTools } : {}),
      });
      console.log(JSON.stringify({ status: result.status, session_id: result.session_id, model: result.model, delivery: result.delivery, retry_allowed: false }, null, 2));
    }
  } catch (error) {
    console.error(JSON.stringify(safeError(error)));
    process.exitCode = 1;
  }
}
