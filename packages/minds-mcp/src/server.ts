#!/usr/bin/env node
/**
 * @onesi/minds-mcp: Model Context Protocol servers for Minds (stdio).
 *
 *   minds-mcp                 account server: memory, Mind lifecycle, usage, and every Minds operation
 *   minds-mcp --user          end-user server: remember / recall / get / update on ONE Mind only
 *   minds-mcp --user --local  end-user server on a local Mind in ./.minds (no account, no network)
 *   minds-mcp --all-tools     account server that also lists every Minds operation as its own tool
 *
 * Env: MINDS_API_KEY (org API key), MINDS_MIND_ID (default / pinned Mind), MINDS_BASE_URL.
 * The hosted, OAuth version of the account server is https://mcp.minds.sh/mcp.
 */
import { createInterface } from 'node:readline';
import { Minds, MindsError, OPERATIONS, VERSION, formatContext, type Memory } from '@onesi/minds';
import { LocalMind } from '@onesi/minds/local';

type Json = Record<string, unknown>;
interface Tool { name: string; description: string; inputSchema: Json; annotations?: Json; run: (args: Json) => Promise<unknown> }

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`minds-mcp ${VERSION}\n\nUsage: minds-mcp [--user] [--local [dir]] [--all-tools] [--mind <id>]\n\nEnv: MINDS_API_KEY, MINDS_MIND_ID, MINDS_BASE_URL\n`);
  process.exit(0);
}
if (argv.includes('--version')) { process.stdout.write(`${VERSION}\n`); process.exit(0); }
const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '') : undefined; };
const userMode = argv.includes('--user');
const localDir = flag('--local');
const pinnedMind = flag('--mind') || process.env.MINDS_MIND_ID;
const allTools = argv.includes('--all-tools');

const hosted = localDir === undefined ? new Minds({ mind: pinnedMind, headers: { 'x-minds-client': `minds-mcp/${VERSION}${userMode ? ' user' : ''}` } }) : undefined;
const local = localDir !== undefined ? new LocalMind(localDir || '.minds') : undefined;
const store = (local ?? hosted)!;

const str = (description: string, extra: Json = {}) => ({ type: 'string', description, ...extra });
const mindArg = userMode ? {} : { mind: str('Mind id (defaults to MINDS_MIND_ID).') };
const tagsSchema = { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 16, description: 'Labels such as project or person names.' };
const eventTypes = ['Conversation', 'Command', 'Query', 'Document', 'Error', 'Success', 'Learning', 'Decision', 'Action', 'Context', 'Knowledge'];
const mindOf = (a: Json) => (userMode ? pinnedMind : (a.mind as string | undefined)) ?? pinnedMind;
const RO = { readOnlyHint: true, openWorldHint: true };
const WR = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DEL = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const memoryTools: Tool[] = [
  { name: 'remember', annotations: WR,
    description: 'Save a durable memory: a fact, decision, preference or event worth recalling later. Write one self-contained idea per call, with names and dates.',
    inputSchema: { type: 'object', required: ['content'], additionalProperties: false, properties: { content: str('What to remember (up to 16,000 characters).', { minLength: 1, maxLength: 16000 }), type: { type: 'string', enum: eventTypes }, summary: str('Optional one-line summary.', { maxLength: 2000 }), tags: tagsSchema, timestamp: str('When it happened, ISO 8601 (default now).'), ...mindArg } },
    run: async a => store.remember(a.content as string, { mind: mindOf(a), type: a.type as never, summary: a.summary as string | undefined, tags: a.tags as string[] | undefined, timestamp: a.timestamp as string | undefined }) },
  { name: 'recall', annotations: RO,
    description: 'Search memory for what is relevant to a question. Returns dated memories, most relevant first. Call this before answering anything that may depend on earlier work, people or decisions.',
    inputSchema: { type: 'object', required: ['query'], additionalProperties: false, properties: { query: str('What you need to know, in plain words.', { minLength: 1, maxLength: 1000 }), limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 }, tags: tagsSchema, since: str('Only memories at or after this ISO time.'), until: str('Only memories at or before this ISO time (point-in-time recall).'), ...mindArg } },
    run: async a => { const rows = await store.recall(a.query as string, { mind: mindOf(a), limit: a.limit as number | undefined, tags: a.tags as string[] | undefined, since: a.since as string | undefined, until: a.until as string | undefined }); return { count: rows.length, context: formatContext(rows as Memory[]), memories: rows }; } },
  { name: 'get_memory', annotations: RO, description: 'Read one memory by the storage id that remember returned.',
    inputSchema: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: str('Storage id.'), ...mindArg } },
    run: async a => store.memories.get(a.id as string, { mind: mindOf(a) } as never) },
  { name: 'update_memory', annotations: WR, description: 'Replace a memory\'s content in place when a fact has changed (keeps one note per idea instead of piling up stale copies).',
    inputSchema: { type: 'object', required: ['id', 'content'], additionalProperties: false, properties: { id: str('Storage id that remember returned.'), content: str('New content.', { minLength: 1, maxLength: 16000 }), ...mindArg } },
    run: async a => store.memories.update(a.id as string, { content: a.content as string }, { mind: mindOf(a) } as never) },
];
if (local) memoryTools.push({ name: 'forget', annotations: DEL, description: 'Delete one memory for good.', inputSchema: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: str('Storage id.') } }, run: async a => local.memories.delete(a.id as string) });

const gen = (a: Json) => (a.expected_generation === undefined ? {} : { expectedGeneration: a.expected_generation as number });
const genProp = { expected_generation: { type: 'integer', minimum: 1, description: 'Optional: the generation you read (default: read it now).' } };
const mindIdReq = { type: 'object', required: ['mind_id'], additionalProperties: false, properties: { mind_id: str('Mind id.'), ...genProp } };

const accountTools = (m: Minds): Tool[] => [
  { name: 'list_minds', annotations: RO, description: 'List the Minds in this organization with their status.', inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 100 }, after: str('Cursor from next_cursor.') } }, run: a => m.minds.list({ limit: a.limit as number | undefined, after: a.after as string | undefined }) },
  { name: 'get_mind', annotations: RO, description: 'Read one Mind (status, plan, services, generation).', inputSchema: { type: 'object', required: ['mind_id'], additionalProperties: false, properties: { mind_id: str('Mind id.') } }, run: a => m.minds.get(a.mind_id as string) },
  { name: 'create_mind', annotations: WR, description: 'Create a Mind. Free plan gives one F1 Mind; wait=true returns once it is ready.', inputSchema: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: str('Name, up to 80 characters.'), plan: { type: 'string', enum: ['free', 'pro'] }, profile_id: { type: 'string', enum: ['F1', 'D1', 'D2'] }, services: { type: 'array', items: { type: 'string' } }, wait: { type: 'boolean', default: false } } }, run: a => m.minds.create(a.name as string, { plan: a.plan as never, profileId: a.profile_id as never, services: a.services as string[] | undefined, wait: a.wait as boolean | undefined }) },
  { name: 'resume_mind', annotations: WR, description: 'Start a stopped Mind.', inputSchema: mindIdReq, run: a => m.minds.resume(a.mind_id as string, gen(a)) },
  { name: 'stop_mind', annotations: WR, description: 'Stop a running Mind (its data is kept).', inputSchema: mindIdReq, run: a => m.minds.stop(a.mind_id as string, gen(a)) },
  { name: 'delete_mind', annotations: DEL, description: 'Delete a Mind. Only the key that created it or an org owner may (403 MIND_DELETE_NOT_OWNER otherwise). Its data is archived.', inputSchema: mindIdReq, run: a => m.minds.delete(a.mind_id as string, gen(a)) },
  { name: 'resize_mind', annotations: WR, description: 'Move a Pro Mind to another profile (needs minds:manage).', inputSchema: { type: 'object', required: ['mind_id', 'profile_id'], additionalProperties: false, properties: { mind_id: str('Mind id.'), profile_id: { type: 'string', enum: ['F1', 'D1', 'D2'] }, ...genProp } }, run: a => m.minds.resize(a.mind_id as string, a.profile_id as never, gen(a)) },
  { name: 'minds_usage', annotations: RO, description: 'Minds usage for this project (default: last 24 hours).', inputSchema: { type: 'object', additionalProperties: false, properties: { from: str('ISO start.'), to: str('ISO end.') } }, run: a => m.minds.usage({ from: a.from as string | undefined, to: a.to as string | undefined }) },
  { name: 'list_profiles', annotations: RO, description: 'Mind sizes (F1/D1/D2) and where each is offered.', inputSchema: { type: 'object', additionalProperties: false, properties: {} }, run: () => m.minds.profiles() },
  { name: 'find_operations', annotations: RO, description: `Search the ${OPERATIONS.length} Minds operations (graph, analytics, key-value, forgetting, lineage, cognitive memory, scaling, agent groups...). Returns ids to use with call_operation.`, inputSchema: { type: 'object', additionalProperties: false, properties: { search: str('Words to match, e.g. "graph cypher" or "forgetting request".') } }, run: async a => m.operations(a.search as string | undefined).map(o => ({ id: o.id, method: o.method, path: o.path, summary: o.summary, params: o.params.map(p => `${p.in}:${p.name}${p.required ? '*' : ''}`), body: !!o.body })) },
  { name: 'call_operation', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, description: 'Call any Minds operation by id (from find_operations). path/query/body follow the operation; {mind_id} defaults to MINDS_MIND_ID.', inputSchema: { type: 'object', required: ['operation_id'], additionalProperties: false, properties: { operation_id: str('Operation id, e.g. minds_engineKnowledgeGraphPostGraphCypher.'), path: { type: 'object' }, query: { type: 'object' }, body: {}, idempotency_key: str('UUID4 for lifecycle writes.') } }, run: a => m.call(a.operation_id as string, { path: a.path as never, query: a.query as never, body: a.body, ...(a.idempotency_key ? { headers: { 'idempotency-key': a.idempotency_key as string } } : {}) }) },
];

const perOperationTools = (m: Minds): Tool[] => OPERATIONS.map(o => ({
  name: o.id.slice(0, 64), description: `${o.method} ${o.path}: ${o.summary}`, annotations: o.method === 'GET' ? RO : o.method === 'DELETE' ? DEL : WR,
  inputSchema: { type: 'object', additionalProperties: false, properties: { path: { type: 'object', description: o.params.filter(p => p.in === 'path').map(p => p.name).join(', ') }, query: { type: 'object', description: o.params.filter(p => p.in === 'query').map(p => p.name).join(', ') }, ...(o.body ? { body: {} } : {}), idempotency_key: str('UUID4 when the operation needs one.') } },
  run: (a: Json) => m.call(o.id, { path: a.path as never, query: a.query as never, body: a.body, ...(a.idempotency_key ? { headers: { 'idempotency-key': a.idempotency_key as string } } : {}) }),
}));

const tools: Tool[] = [...memoryTools, ...(!userMode && hosted ? accountTools(hosted) : []), ...(allTools && !userMode && hosted ? perOperationTools(hosted) : [])];
const byName = new Map(tools.map(t => [t.name, t]));

const instructions = userMode
  ? 'Long-term memory for this person. Recall before answering anything that may depend on earlier conversations; remember durable facts, decisions and preferences as one self-contained note each; update a note when a fact changes.'
  : 'Minds is the OneOS memory service. Use remember/recall for memory, the *_mind tools for Mind lifecycle, and find_operations + call_operation for graph, analytics, key-value, forgetting and the other Minds engines.';

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];
function send(msg: Json) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function errorResult(e: unknown) {
  const err = e instanceof MindsError ? { status: e.status, code: e.code, message: e.message, request_id: e.requestId, outcome: e.outcome }
    : { code: (e as { code?: string })?.code ?? 'ERROR', message: (e as Error)?.message ?? String(e) };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: err }) }], structuredContent: { error: err } };
}

async function handle(msg: Json) {
  const { id, method, params = {} } = msg as { id?: number | string; method: string; params?: Json };
  const reply = (result: unknown) => id !== undefined && send({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return reply({ protocolVersion: SUPPORTED.includes(params.protocolVersion as string) ? params.protocolVersion : SUPPORTED[0], capabilities: { tools: { listChanged: false } },
        serverInfo: { name: userMode ? 'minds-user' : 'minds', title: userMode ? 'Minds memory' : 'Minds', version: VERSION }, instructions });
    case 'notifications/initialized': case 'notifications/cancelled': return;
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: tools.map(({ run: _r, ...t }) => t) });
    case 'tools/call': {
      const tool = byName.get(params.name as string);
      if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool ${String(params.name)}` } });
      try {
        const out = await tool.run((params.arguments as Json) ?? {});
        const structured = out && typeof out === 'object' && !Array.isArray(out) ? out : { result: out ?? null };
        return reply({ content: [{ type: 'text', text: JSON.stringify(out ?? null) }], structuredContent: structured });
      } catch (e) { return reply(errorResult(e)); }
    }
    default:
      if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg: Json;
  try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  void handle(msg).catch(e => send({ jsonrpc: '2.0', id: (msg as { id?: number }).id ?? null, error: { code: -32603, message: String((e as Error)?.message ?? e) } }));
});
