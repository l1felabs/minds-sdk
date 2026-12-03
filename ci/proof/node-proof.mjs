// Live proof for the npm packages, run in a clean directory after installing them.
// Env: MINDS_API_KEY, MINDS_MIND_ID, PROOF_TAG. Prints one JSON line per check; exits 1 on any failure.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Minds, MindsError, VERSION } from '@onesi/minds';
import { LocalMind } from '@onesi/minds/local';
import { mindsTools, mindsMiddleware } from '@onesi/minds-ai';
import { createRequire } from 'node:module';

const tag = process.env.PROOF_TAG ?? `proof-${Date.now()}`;
const mind = process.env.MINDS_MIND_ID;
const results = [];
const check = async (name, fn) => {
  const t0 = Date.now();
  try { const detail = await fn(); results.push({ name, ok: true, ms: Date.now() - t0, detail }); console.log(JSON.stringify({ check: name, ok: true, ms: Date.now() - t0, detail })); }
  catch (e) { results.push({ name, ok: false }); console.log(JSON.stringify({ check: name, ok: false, error: e instanceof MindsError ? { status: e.status, code: e.code, message: e.message, request_id: e.requestId } : String(e?.stack ?? e) })); }
};
const until = async (fn, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('not found before timeout'); await new Promise(r => setTimeout(r, 1500)); } };
const minds = new Minds();

await check('sdk.version', async () => ({ version: VERSION, cjs: createRequire(import.meta.url)('@onesi/minds').VERSION }));
await check('sdk.mind_ready', async () => { const m = await minds.minds.get(mind); if (m.status !== 'ready') throw new Error(`mind ${mind} is ${m.status}`); return { mind, status: m.status, org: m.organization_id }; });
let stored;
await check('sdk.remember', async () => { stored = await minds.remember(`${tag}: the SDK proof remembers that the Minds release train leaves Tuesdays at 14:00 UTC.`, { tags: [tag, 'sdk'], type: 'Knowledge' }); return stored; });
await check('sdk.recall', async () => { const row = await until(async () => (await minds.recall(`${tag} release train Tuesdays`, { limit: 20 })).find(r => r.content.includes(tag) && r.tags.includes('sdk'))); return { found: row.id, content: row.content.slice(0, 80) }; });
await check('sdk.get_memory', async () => { const m = await minds.memories.get(stored.id); if (!m.content.includes(tag)) throw new Error('content mismatch'); return { id: stored.id }; });
await check('sdk.update_memory', async () => { await minds.memories.update(stored.id, { content: `${tag}: updated, the release train now leaves Wednesdays at 15:00 UTC.` }); const m = await minds.memories.get(stored.id); if (!m.content.includes('Wednesdays')) throw new Error('update not read back'); return { id: stored.id }; });
await check('sdk.error_code_surfaced', async () => { try { await minds.call('minds_getMind', { path: { mind_id: '00000000-0000-4000-8000-000000000000' } }); throw new Error('expected a refusal'); } catch (e) { if (!(e instanceof MindsError) || !e.code || e.code.startsWith('TRANSPORT')) throw e; return { status: e.status, code: e.code }; } });
await check('sdk.delete_without_options_no_crash', async () => { try { await minds.minds.delete('00000000-0000-4000-8000-000000000000', { expectedGeneration: 1 }); } catch (e) { if (!(e instanceof MindsError)) throw e; return { status: e.status, code: e.code }; } return { status: 202 }; });

await check('ai.tools', async () => { const t = mindsTools({ tags: [tag] }); const r = await t.remember.execute({ content: `${tag}: the Vercel AI tool remembers that Riley prefers email.` }, { toolCallId: '1', messages: [] }); const out = await until(async () => { const x = await t.recall.execute({ query: `${tag} Riley prefers email` }, { toolCallId: '2', messages: [] }); return x.memories.includes('Riley prefers email') ? x : undefined; }); return { saved: r.id, recalled: out.count }; });
await check('ai.middleware', async () => { const mw = mindsMiddleware({ tags: [tag] }); const p = await mw.transformParams({ params: { prompt: [{ role: 'user', content: [{ type: 'text', text: `${tag} how does Riley like to be contacted?` }] }] } }); if (p.prompt[0].role !== 'system' || !p.prompt[0].content.includes('Riley prefers email')) throw new Error('memory not injected'); return { injected_chars: p.prompt[0].content.length }; });

const mcp = (args, calls) => new Promise((resolve, reject) => {
  const child = spawn('npx', ['--no-install', 'minds-mcp', ...args], { env: process.env });
  let buf = ''; const replies = new Map();
  child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { const m = JSON.parse(line); replies.set(m.id, m); if (replies.size === calls.length) { child.kill(); resolve(replies); } } } });
  child.on('error', reject); setTimeout(() => { child.kill(); reject(new Error(`MCP timeout; got ${replies.size}/${calls.length}`)); }, 60000);
  calls.forEach((c, i) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...c }) + '\n'));
});
await check('mcp.account', async () => {
  const r = await mcp([], [{ method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { method: 'tools/list' },
    { method: 'tools/call', params: { name: 'remember', arguments: { content: `${tag}: the account MCP remembers that the Q4 plan is due 15 Dec.`, tags: [tag, 'mcp'] } } },
    { method: 'tools/call', params: { name: 'get_mind', arguments: { mind_id: mind } } },
    { method: 'tools/call', params: { name: 'delete_mind', arguments: { mind_id: '00000000-0000-4000-8000-000000000000', expected_generation: 1 } } }]);
  const tools = r.get(2).result.tools.map(t => t.name); const saved = r.get(3).result; const del = r.get(5).result;
  if (saved.isError) throw new Error(JSON.stringify(saved)); if (!del.isError || !del.structuredContent.error.code) throw new Error('delete refusal not surfaced');
  return { tools: tools.length, saved: saved.structuredContent.id, mind_status: r.get(4).result.structuredContent.status, delete_refusal: del.structuredContent.error.code };
});
await check('mcp.user', async () => {
  const row = await until(async () => { const r = await mcp(['--user'], [{ method: 'initialize', params: {} }, { method: 'tools/list' }, { method: 'tools/call', params: { name: 'recall', arguments: { query: `${tag} Q4 plan due` } } }]);
    const tools = r.get(2).result.tools.map(t => t.name); if (tools.includes('list_minds')) throw new Error('user server exposes account tools');
    return r.get(3).result.structuredContent.memories.find(m => m.content.includes('Q4 plan')) ? { tools } : undefined; });
  return row;
});
const cli = (...a) => execFileSync('npx', ['--no-install', 'minds', ...a], { encoding: 'utf8', env: process.env });
await check('cli.hosted', async () => { const s = JSON.parse(cli('remember', `${tag}: the CLI remembers that the staging database is Postgres 17.`, '--tags', `${tag},cli`, '--json')); const rows = await until(async () => { const x = JSON.parse(cli('recall', `${tag} staging database Postgres`, '--json')); return x.find(m => m.content.includes('Postgres 17')) ? x : undefined; }); return { saved: s.id, recalled: rows.length }; });
await check('cli.no_account_init', async () => { const dir = mkdtempSync(join(tmpdir(), 'minds-noacct-')); const env = { ...process.env, MINDS_API_KEY: '', GENESIS_API_KEY: '', MINDS_MIND_ID: '', MINDS_CONFIG_DIR: join(dir, 'cfg') };
  const bin = join(process.cwd(), 'node_modules', '.bin', 'minds');
  const run = (...a) => execFileSync(bin, a, { encoding: 'utf8', env, cwd: dir });
  run('init', '--json'); run('remember', 'No-account note: we deploy with Cloud Build.'); const rows = JSON.parse(run('recall', 'how do we deploy', '--json')); if (!rows[0]?.content.includes('Cloud Build')) throw new Error('local recall failed'); return { local_rows: rows.length }; });
await check('local.sdk', async () => { const l = new LocalMind(mkdtempSync(join(tmpdir(), 'lm-'))); await l.remember('Billing moved to Postgres in March', { tags: ['decision'] }); await l.remember('Lunch was pizza'); const r = await l.recall('billing database'); if (r.length !== 1) throw new Error(JSON.stringify(r)); return { ok: 1 }; });

if (!process.env.PROOF_SKIP_MINDS_SDK_TS) await check('site_names.minds_sdk_typescript', async () => { const { Minds: M2 } = await import('@minds-sdk/typescript'); const cjs = createRequire(import.meta.url)('@minds-sdk/typescript');
  const rows = await new M2().recall(`${tag} release train`, { limit: 20 }); if (!rows.some(r => r.content.includes(tag))) throw new Error('recall via @minds-sdk/typescript found nothing'); return { rows: rows.length, cjs: typeof cjs.Minds }; });
if (!process.env.PROOF_SKIP_AKASHA_MCP) await check('site_names.akasha_mcp', async () => {
  const env = { ...process.env, AKASHA_TOKEN: process.env.MINDS_API_KEY, AKASHA_MIND: mind, MINDS_API_KEY: '', MINDS_MIND_ID: '' };
  const r = await new Promise((resolve, reject) => { const child = spawn('npx', ['--no-install', 'akasha-mcp', '--user'], { env }); let buf = '';
    child.stdout.on('data', d => { buf += d; const line = buf.split('\n').find(l => l.includes('"id":2')); if (line) { child.kill(); resolve(JSON.parse(line)); } });
    child.on('error', reject); setTimeout(() => { child.kill(); reject(new Error('akasha-mcp timeout')); }, 60000);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'recall', arguments: { query: `${tag} Q4 plan due` } } }) + '\n'); });
  if (r.result.isError) throw new Error(JSON.stringify(r.result)); return { count: r.result.structuredContent.count }; });
await check('site_names.cogs_cli', async () => { const rows = JSON.parse(execFileSync('npx', ['--no-install', 'cogs', 'memory', 'search', `${tag} staging database`, '--json'], { encoding: 'utf8', env: process.env }));
  if (!rows.some(m => m.content.includes('Postgres 17'))) throw new Error('cogs memory search found nothing'); return { rows: rows.length }; });

// Delete through each surface: every check makes its own Mind, deletes it, and reads it back as deleted.
const readBackDeleted = async (id) => until(async () => { const g = await minds.minds.get(id); return g.status === 'deleted' ? g : undefined; }, 120000);
if (process.env.PROOF_DELETE === '1') {
  await check('sdk.delete_mind', async () => {
    const c = await minds.minds.create(`Sandbox sdk-proof-sdk-${process.env.BUILD_ID?.slice(0, 8) ?? Date.now()}`, { wait: true });
    if (c.status !== 'ready') throw new Error(`created Mind is ${c.status}`);
    const d = await minds.minds.delete(c.mind_id, { idempotencyKey: globalThis.crypto.randomUUID().toUpperCase() });
    const g = await readBackDeleted(c.mind_id);
    return { mind: c.mind_id, created: c.status, delete_answer: d.desired_state, uppercase_key: true, read_back: g.status, at: g.updated_at };
  });
  await check('cli.delete_mind', async () => {
    const c = JSON.parse(cli('create', `Sandbox sdk-proof-cli-${process.env.BUILD_ID?.slice(0, 8) ?? Date.now()}`, '--wait', '--json'));
    if (c.status !== 'ready') throw new Error(`created Mind is ${c.status}`);
    const d = JSON.parse(cli('delete', c.mind_id, '--yes', '--json'));
    const g = await readBackDeleted(c.mind_id);
    return { mind: c.mind_id, created: c.status, delete_answer: d.desired_state, read_back: g.status, at: g.updated_at };
  });
  await check('mcp.delete_mind', async () => {
    const created = await mcp([], [{ method: 'initialize', params: {} }, { method: 'tools/call', params: { name: 'create_mind', arguments: { name: `Sandbox sdk-proof-mcp-${process.env.BUILD_ID?.slice(0, 8) ?? Date.now()}`, wait: true } } }]);
    const c = created.get(2).result; if (c.isError) throw new Error(JSON.stringify(c.structuredContent));
    const id = c.structuredContent.mind_id;
    const deleted = await mcp([], [{ method: 'initialize', params: {} }, { method: 'tools/call', params: { name: 'delete_mind', arguments: { mind_id: id } } }]);
    const d = deleted.get(2).result; if (d.isError) throw new Error(JSON.stringify(d.structuredContent));
    const g = await until(async () => { const r = await mcp([], [{ method: 'initialize', params: {} }, { method: 'tools/call', params: { name: 'get_mind', arguments: { mind_id: id } } }]); const x = r.get(2).result.structuredContent; return x.status === 'deleted' ? x : undefined; }, 120000);
    return { mind: id, created: c.structuredContent.status, delete_answer: d.structuredContent.desired_state, read_back: g.status, at: g.updated_at };
  });
}

const failed = results.filter(r => !r.ok);
console.log(JSON.stringify({ summary: { passed: results.length - failed.length, failed: failed.map(f => f.name), tag, mind } }));
process.exit(failed.length ? 1 : 0);
