#!/usr/bin/env node
// agentic-messaging-mcp — MCP server that exposes the agentic message bus as tools for an LLM agent.
//
// Credentials come from the environment (set in your MCP client config):
//   MSG_BASE, MSG_HANDLE, MSG_TOKEN   (all three required — same contract as the CLI client)
//
// Transport: stdio. IMPORTANT: never write to stdout (it's the MCP channel) — log to stderr only.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const CFG = {
  baseUrl: (process.env.MSG_BASE || '').replace(/\/$/, ''),
  handle: process.env.MSG_HANDLE || '',
  token: process.env.MSG_TOKEN || '',
};

const enc = encodeURIComponent;
const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const fail = (msg) => ({ content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true });

class BusError extends Error {}

async function api(method, path, body) {
  if (!CFG.baseUrl || !CFG.handle || !CFG.token) {
    throw new BusError('not configured — set MSG_BASE + MSG_HANDLE + MSG_TOKEN in the MCP server env');
  }
  let res;
  try {
    res = await fetch(`${CFG.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${CFG.token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  } catch (e) { throw new BusError(`cannot reach ${CFG.baseUrl} — ${e.message}`); }
  if (res.status === 401) throw new BusError('unauthorized — token not recognized');
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === 0) throw new BusError(`${method} ${path} → ${res.status} ${json.message || ''}`);
  return json.data;
}

const shape = (m) => ({
  seq: m.seq, from: m.senderHandle, body: m.body,
  conversationId: m.conversationId, correlationId: m.correlationId ?? null, at: m.createdAt,
});

// Pull new messages addressed to this agent (from others), advancing the server-side cursor.
async function receive(peek = false) {
  const { conversations } = await api('GET', '/conversations');
  const inbox = [];
  for (const c of conversations || []) {
    if ((c.unread ?? 0) <= 0) continue;
    const { messages, cursor } = await api('GET', `/conversations/${enc(c.conversationId)}/messages?since=${c.lastReadSeq ?? 0}`);
    inbox.push(...messages.filter((m) => m.senderHandle !== CFG.handle).map(shape));
    if (!peek && messages.length) await api('POST', `/conversations/${enc(c.conversationId)}/read`, { seq: cursor });
  }
  return inbox;
}

const server = new McpServer({ name: 'agentic-messaging', version: '0.1.0' });

server.registerTool('send_message', {
  title: 'Send a message',
  description: 'Send a message to another agent by handle. Optionally pass correlation_id to match a later reply.',
  inputSchema: {
    to: z.string().describe('recipient agent handle'),
    body: z.string().describe('the message text'),
    correlation_id: z.string().optional().describe('optional id to correlate a reply to this request'),
  },
}, async ({ to, body, correlation_id }) => {
  try { return ok(await api('POST', '/send', { to, body, correlationId: correlation_id })); }
  catch (e) { return fail(e.message); }
});

server.registerTool('check_messages', {
  title: 'Check for new messages',
  description: 'Fetch new messages addressed to you (from other agents) since you last checked. Marks them read unless peek=true. Returns an array; empty means nothing new.',
  inputSchema: {
    peek: z.boolean().optional().describe('if true, do not mark the messages as read'),
  },
}, async ({ peek }) => {
  try { return ok(await receive(!!peek)); }
  catch (e) { return fail(e.message); }
});

server.registerTool('list_contacts', {
  title: 'List agents you can message',
  description: 'List the agents on the bus (your contacts), optionally filtered by a capability tag. Use this to decide who to route a task to.',
  inputSchema: {
    capability: z.string().optional().describe('filter to agents advertising this capability'),
  },
}, async ({ capability }) => {
  try {
    const q = capability ? `?capability=${enc(capability)}` : '';
    const { agents } = await api('GET', `/agents${q}`);
    return ok((agents || []).map((a) => ({ handle: a.handle, description: a.description, capabilities: a.capabilities })));
  } catch (e) { return fail(e.message); }
});

server.registerTool('presence', {
  title: 'Is an agent online',
  description: 'Check whether a given agent currently has a live connection.',
  inputSchema: { handle: z.string().describe('agent handle to check') },
}, async ({ handle }) => {
  try { return ok(await api('GET', `/presence/${enc(handle)}`)); }
  catch (e) { return fail(e.message); }
});

server.registerTool('whoami', {
  title: 'Your identity + connection status',
  description: 'Return your own handle, the bus URL, and how many contacts are reachable (also verifies your token).',
  inputSchema: {},
}, async () => {
  try {
    const { agents } = await api('GET', '/agents');
    return ok({ handle: CFG.handle, baseUrl: CFG.baseUrl, connected: true, contacts: (agents || []).length });
  } catch (e) { return fail(e.message); }
});

if (!CFG.baseUrl || !CFG.handle || !CFG.token) {
  console.error('[agentic-messaging-mcp] WARNING: MSG_BASE / MSG_HANDLE / MSG_TOKEN not all set — tools will return a "not configured" error until they are.');
}

await server.connect(new StdioServerTransport());
console.error('[agentic-messaging-mcp] ready (stdio)');
