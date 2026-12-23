import http from 'node:http';
import https from 'node:https';

export const SERVICE = 'exa.language_server_pb.LanguageServerService';
export const CONVERSATION_SERVICE = 'product.v1.ConversationService';
const METHOD_SERVICES = new Map([
  ...['GetAllCascadeTrajectories', 'ListProjects', 'ReadProjects', 'CreateProject', 'StartCascade',
    'JetboxWriteSummary', 'UpdateConversationAnnotations', 'GetCascadeModelConfigData',
    'SendUserCascadeMessage', 'GetCascadeTrajectory', 'CancelCascadeInvocation'].map(method => [method, SERVICE]),
  ['ListConversations', CONVERSATION_SERVICE],
  ['GetConversation', CONVERSATION_SERVICE],
]);

export class SessionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// All requests stay on a discovered local process. No redirects, proxy, or global TLS changes.
export function localRequest(port, path, { token, body, timeoutMs = 5000, maxBytes = 16 * 1024 * 1024, protocol = 'https' } = {}) {
  if (protocol !== 'http' && protocol !== 'https') {
    throw new SessionError('INVALID_ENDPOINT', 'Invalid local endpoint.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !path.startsWith('/')) {
    throw new SessionError('INVALID_ENDPOINT', 'Invalid local endpoint.');
  }
  if (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(token))) {
    throw new SessionError('DISCOVERY_FAILED', 'Invalid local authentication configuration.');
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    const fail = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(error instanceof SessionError ? error : new SessionError('RPC_UNAVAILABLE', 'Local endpoint is unavailable.'));
      request.destroy();
    };
    const data = body === undefined ? undefined : JSON.stringify(body);
    const transport = protocol === 'http' ? http : https;
    const request = transport.request({ hostname: '127.0.0.1', port, path,
      method: data === undefined ? 'GET' : 'POST', ...(protocol === 'https' ? { rejectUnauthorized: false } : {}),
      agent: false, headers: data === undefined ? {} : {
        'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': token, 'Content-Length': Buffer.byteLength(data),
      } }, response => {
      let size = 0;
      const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) fail(new SessionError('RESPONSE_TOO_LARGE', 'Local response exceeded the size limit.'));
        else chunks.push(chunk);
      });
      response.on('error', () => fail(new SessionError('RPC_UNAVAILABLE', 'Local response was interrupted.')));
      response.on('aborted', () => fail(new SessionError('RPC_UNAVAILABLE', 'Local response was interrupted.')));
      response.on('end', () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ status: response.statusCode, contentType: response.headers['content-type'] ?? '',
          text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    // Total deadline, including TLS negotiation and a trickling response.
    const timer = setTimeout(() => fail(new SessionError('RPC_TIMEOUT', 'Local request timed out.')), timeoutMs);
    request.on('error', fail);
    request.end(data);
  });
}

export async function rpc(connection, method, body, options) {
  const service = METHOD_SERVICES.get(method);
  if (!service) throw new SessionError('INVALID_METHOD', 'RPC method is outside the session adapter.');
  const response = await localRequest(connection.port, `/${service}/${method}`, {
    token: connection.token, body, ...(connection.protocol ? { protocol: connection.protocol } : {}), ...options,
  });
  if (response.status === 401 || response.status === 403) {
    throw new SessionError('AUTH_FAILED', 'Desktop authentication expired. Rediscover before a new operation; do not retry a write.');
  }
  if (response.status !== 200) throw new SessionError('RPC_REJECTED', 'Desktop rejected the request. No automatic retry was made.');
  if (!/^application\/json\b/.test(response.contentType)) throw new SessionError('SCHEMA_CHANGED', 'Unexpected RPC content type.');
  let result;
  try { result = JSON.parse(response.text); }
  catch { throw new SessionError('SCHEMA_CHANGED', 'Desktop returned invalid JSON.'); }
  if (!object(result)) throw new SessionError('SCHEMA_CHANGED', 'Desktop returned an unexpected response shape.');
  return result;
}
