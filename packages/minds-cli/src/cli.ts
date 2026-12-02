#!/usr/bin/env node
/**
 * minds: the Minds command line.
 *
 *   minds init                      start a project with a local Mind (no account, no network)
 *   minds remember "text"           save a memory          minds recall "question"   search memory
 *   minds login                     use an org API key     minds use <mind-id>        point this project at a hosted Mind
 *   minds push                      copy local memories into the hosted Mind
 *   minds setup <client>            wire Minds into Claude Code, Cursor, Codex, Copilot, JetBrains, OpenClaw, Claude Desktop
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Minds, MindsError, VERSION, formatContext, type Memory } from '@onesi/minds';
import { LocalMind } from '@onesi/minds/local';

type Flags = Record<string, string | boolean>;
const HOME_CFG = join(process.env.MINDS_CONFIG_DIR ?? join(homedir(), '.config', 'minds'), 'config.json');

/** Flags that never take a value, so `minds delete --yes <id>` and `minds --json list` parse as meant. */
const BOOLEAN = new Set(['json', 'yes', 'wait', 'context', 'local', 'user', 'hosted', 'all', 'help', 'version', 'all-tools']);
function parse(argv: string[]) {
  const pos: string[] = []; const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const k = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (eq >= 0) flags[k] = a.slice(eq + 1);
      else if (BOOLEAN.has(k)) flags[k] = true;
      else if (argv[i + 1] !== undefined && (argv[i + 1] === '-' || !argv[i + 1].startsWith('--'))) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a === '-n' || a === '-t') { flags[a === '-n' ? 'limit' : 'tags'] = argv[++i]; }
    else pos.push(a);
  }
  return { pos, flags };
}

const readJson = (p: string) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; } };
const writeJson = (p: string, v: unknown, secret = false) => {
  mkdirSync(dirname(p), { recursive: true, ...(secret ? { mode: 0o700 } : {}) });
  // Secret files are created 0600 from the start (no window with umask permissions).
  writeFileSync(p, JSON.stringify(v, null, 2) + '\n', secret ? { mode: 0o600 } : {});
  if (secret) chmodSync(p, 0o600);
};

function findProject(start = process.cwd()): string | undefined {
  for (let d = resolve(start); ; d = dirname(d)) {
    if (existsSync(join(d, '.minds', 'config.json'))) return join(d, '.minds');
    if (dirname(d) === d) return undefined;
  }
}

function context(flags: Flags) {
  const home = readJson(HOME_CFG) as { apiKey?: string; baseUrl?: string; mind?: string };
  const projDir = typeof flags.dir === 'string' ? flags.dir : findProject();
  const proj = projDir ? readJson(join(projDir, 'config.json')) as { mode?: string; mind?: string } : {};
  const apiKey = process.env.MINDS_API_KEY ?? process.env.GENESIS_API_KEY ?? home.apiKey;
  const mind = (typeof flags.mind === 'string' ? flags.mind : undefined) ?? process.env.MINDS_MIND_ID ?? proj.mind ?? home.mind;
  const baseUrl = process.env.MINDS_BASE_URL ?? home.baseUrl;
  const local = flags.local === true || (proj.mode === 'local' && !flags.mind && !process.env.MINDS_MIND_ID);
  return { apiKey, mind, baseUrl, projDir, local };
}

function hosted(flags: Flags, needMind = false) {
  const c = context(flags);
  if (!c.apiKey) fail('Not logged in. Run `minds login` (or set MINDS_API_KEY), or `minds init` to work locally with no account.', 'API_KEY_REQUIRED');
  if (needMind && !c.mind) fail('No Mind chosen. Run `minds list`, then `minds use <mind-id>` (or pass --mind).', 'MIND_REQUIRED');
  return new Minds({ apiKey: c.apiKey, mind: c.mind, baseUrl: c.baseUrl, headers: { 'x-minds-client': `minds-cli/${VERSION}` } });
}

function store(flags: Flags) {
  const c = context(flags);
  if (c.local) return new LocalMind(c.projDir ?? '.minds');
  return hosted(flags, true);
}

let JSON_OUT = false;
function out(value: unknown, human?: string) {
  if (JSON_OUT || human === undefined) process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  else process.stdout.write(human + '\n');
}
function fail(message: string, code = 'ERROR', status?: number): never {
  if (JSON_OUT) process.stderr.write(JSON.stringify({ error: { code, message, status } }) + '\n');
  else process.stderr.write(`minds: ${message}\n`);
  process.exit(code === 'USAGE' ? 2 : 1);
}

const list = (v: unknown) => typeof v === 'string' ? v.split(',').map(s => s.trim()).filter(Boolean) : undefined;
const kv = (v: unknown) => {
  const o: Record<string, string> = {};
  for (const part of (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [])) { const [k, ...r] = String(part).split('='); if (k) o[k] = r.join('='); }
  return o;
};

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const MCP_URL = 'https://mcp.minds.sh/mcp';
/** env style: 'shell' = ${VAR} (Claude Code), 'vscode' = ${env:VAR} (Cursor, VS Code), 'literal' = current values (clients without interpolation). */
function mcpEntry(kind: 'stdio' | 'http', user: boolean, style: 'shell' | 'vscode' | 'literal' = 'shell', flags: Flags = {}) {
  if (kind === 'http') return { type: 'http', url: MCP_URL };
  const c = context(flags);
  const ref = (n: 'MINDS_API_KEY' | 'MINDS_MIND_ID', v?: string) => style === 'shell' ? `\${${n}}` : style === 'vscode' ? `\${env:${n}}` : v;
  const env: Record<string, string> = {};
  for (const [n, v] of [['MINDS_API_KEY', c.apiKey], ['MINDS_MIND_ID', c.mind]] as const) { const x = ref(n, v); if (x) env[n] = x; }
  return { command: 'npx', args: ['-y', '@onesi/minds-mcp', ...(user ? ['--user'] : [])], ...(Object.keys(env).length ? { env } : {}) };
}
function mergeMcp(file: string, key: string, name: string, entry: unknown, secret = false) {
  const cfg = readJson(file) as Record<string, Record<string, unknown>>;
  cfg[key] = { ...(cfg[key] ?? {}), [name]: entry };
  writeJson(file, cfg, secret);
  return file;
}

const HELP = `minds ${VERSION}: memory for your agents (Minds, OneOS)

Start (no account):
  minds init                          create .minds/ here with a local Mind
  minds remember "text" [--tags a,b] [--type Decision] [--summary s]
  minds recall "question" [-n 10] [--tags a,b] [--since ISO] [--until ISO] [--context]
  minds get <id>   minds update <id> "new text"   minds forget <id> (local)

Hosted Minds (OneOS account):
  minds login [--key <org api key>]   save a key (or set MINDS_API_KEY)
  minds whoami                        check the key and list reachable Minds
  minds list | create <name> [--wait] | status <id> | start <id> | stop <id> | delete <id>
  minds use <mind-id>                 point this project at a hosted Mind
  minds push [--mind <id>]            copy the local Mind into the hosted one
  minds usage [--from ISO --to ISO]
  minds ops [search words]            every Minds operation (${'graph, analytics, forgetting, lineage...'})
  minds call <operation-id> [--path k=v] [--query k=v] [--body JSON|-]

Agents and editors:
  minds mcp [--user] [--local]        run the MCP server on stdio
  minds mcp-info [--user]             list the MCP tools
  minds setup <claude-code|cursor|codex|copilot|jetbrains|claude-desktop|openclaw> [--user] [--hosted]

Global: --json  --mind <id>  --local
The same CLI also answers as "cogs" (cogs login, cogs instances use, cogs memory search, cogs mcp setup-claude, cogs mcp info).
`;

/**
 * `cogs` is the same CLI under the command names on the Minds site (cogs login, cogs instances use,
 * cogs memory search, cogs mcp setup-claude, ...). Each cogs command maps onto a minds command.
 */
export function cogsToMinds(argv: string[]): string[] | { unavailable: string } {
  const [a, b, ...rest] = argv;
  const two = `${a ?? ''} ${b ?? ''}`.trim();
  switch (two) {
    case 'memory search': case 'memory retrieval-hybrid': case 'memory recall': case 'memory query': return ['recall', ...rest];
    case 'memory add': case 'memory remember': case 'memory store': return ['remember', ...rest];
    case 'memory get': return ['get', ...rest];
    case 'memory update': return ['update', ...rest];
    case 'instances use': return ['use', ...rest];
    case 'instances add': return rest.length >= 2 ? ['use', ...rest.slice(1)] : ['use', ...rest];
    case 'instances list': case 'instances ls': return ['list', ...rest];
    case 'instances create': return ['create', ...rest];
    case 'mcp setup-claude': return ['setup', 'claude-desktop', ...rest];
    case 'mcp setup-claude-code': return ['setup', 'claude-code', ...rest];
    case 'mcp setup-cursor': return ['setup', 'cursor', ...rest];
    case 'mcp setup': return ['setup', ...rest];
    case 'mcp info': return ['mcp-info', ...rest];
    case 'mcp serve': case 'mcp run': return ['mcp', ...rest];
  }
  if (a === 'storage' || a === 'control-room' || a === 'volumes') return { unavailable: `cogs ${two}` };
  return argv;
}

export async function main(argv: string[] = process.argv.slice(2), mode: 'minds' | 'cogs' = 'minds') {
  const parsed = parse(argv);
  const flags = parsed.flags;
  let pos = parsed.pos;
  JSON_OUT = flags.json === true;
  if (mode === 'cogs') {
    const mapped = cogsToMinds(pos);
    if (!Array.isArray(mapped)) fail(`${mapped.unavailable} is not available yet: Minds backups, volumes and the control room are not in the public API. Run \`minds ops\` for what is.`, 'NOT_AVAILABLE');
    pos = mapped;
  }
  // `minds mcp info` is the same as `minds mcp-info`, whatever flags surround it.
  if (pos[0] === 'mcp' && pos[1] === 'info') pos = ['mcp-info', ...pos.slice(2)];
  const [cmd, ...args] = pos;
  if (flags.version || cmd === 'version') return out({ version: VERSION }, VERSION);
  if (!cmd || flags.help || cmd === 'help') return void process.stdout.write(HELP);

  switch (cmd) {
    case 'init': {
      const dir = typeof flags.dir === 'string' ? flags.dir : '.minds';
      const cfgPath = join(dir, 'config.json');
      const existing = readJson(cfgPath);
      const cfg = { mode: existing.mind ? 'hosted' : 'local', ...existing, createdAt: existing.createdAt ?? new Date().toISOString(), project: existing.project ?? (typeof flags.name === 'string' ? flags.name : resolve('.').split('/').pop()) };
      writeJson(cfgPath, cfg); new LocalMind(dir);
      const gi = join(dir, '.gitignore'); if (!existsSync(gi)) writeFileSync(gi, 'memories.jsonl\n');
      return out({ ok: true, dir: resolve(dir), mode: cfg.mode, project: cfg.project },
        `Created a local Mind in ${resolve(dir)} (no account needed).\nTry: minds remember "We ship on Fridays" && minds recall "when do we ship?"\nLater: minds login, minds create "${cfg.project}" --wait, minds use <id>, minds push`);
    }
    case 'remember': {
      const text = args.join(' ') || (await readStdin()).trim();
      if (!text) fail('Nothing to remember: pass text or pipe it in.', 'USAGE');
      const r = await store(flags).remember(text, { tags: list(flags.tags), type: flags.type as never, summary: flags.summary as string | undefined, timestamp: flags.at as string | undefined, id: flags.id as string | undefined });
      return out(r, `Remembered ${r.id}`);
    }
    case 'recall': case 'search': {
      const q = args.join(' ');
      if (!q) fail('Pass a question: minds recall "what did we decide about billing?"', 'USAGE');
      const rows = await store(flags).recall(q, { limit: flags.limit ? Number(flags.limit) : undefined, tags: list(flags.tags), since: flags.since as string | undefined, until: flags.until as string | undefined }) as (Memory & { storage_id?: string })[];
      if (flags.context) return out({ context: formatContext(rows) }, formatContext(rows));
      return out(rows, rows.length ? rows.map(r => `${String(r.timestamp).slice(0, 10)}  ${r.content}${r.tags?.length ? `  [${r.tags.join(', ')}]` : ''}`).join('\n') : 'No matching memories.');
    }
    case 'get': if (!args[0]) fail('Usage: minds get <id>', 'USAGE'); return out(await store(flags).memories.get(args[0], {} as never));
    case 'update': {
      const text = args.slice(1).join(' ') || (await readStdin()).trim();
      if (!args[0] || !text) fail('Usage: minds update <id> "new text"', 'USAGE');
      return out(await store(flags).memories.update(args[0], { content: text }, {} as never), 'Updated.');
    }
    case 'forget': {
      const s = store(flags);
      if (!(s instanceof LocalMind)) fail('Hosted memories are removed through forgetting requests: minds ops forgetting', 'USAGE');
      return out(await s.memories.delete(args[0]), `Forgot ${args[0]}`);
    }
    case 'login': {
      const key = typeof flags.key === 'string' ? flags.key : process.env.MINDS_API_KEY ?? (await readStdin()).trim();
      if (!key) fail('Pass --key <org api key> (create one at https://os.one.ml > API keys with minds:read and minds:write), or pipe it in.', 'USAGE');
      const m = new Minds({ apiKey: key, baseUrl: process.env.MINDS_BASE_URL });
      const l = await m.minds.list({ limit: 100 });
      const prev = readJson(HOME_CFG);
      writeJson(HOME_CFG, { ...prev, apiKey: key }, true);
      return out({ ok: true, minds: l.items.filter(x => x.status !== 'deleted').length }, `Logged in. ${l.items.filter(x => x.status !== 'deleted').length} Mind(s) reachable. Key saved to ${HOME_CFG} (mode 600).`);
    }
    case 'logout': { const prev = readJson(HOME_CFG); delete prev.apiKey; writeJson(HOME_CFG, prev, true); return out({ ok: true }, 'Logged out.'); }
    case 'whoami': {
      const l = await hosted(flags).minds.list({ limit: 100 });
      const live = l.items.filter(x => x.status !== 'deleted');
      return out({ organization_id: live[0]?.organization_id ?? l.items[0]?.organization_id, minds: live.length }, `Organization ${live[0]?.organization_id ?? l.items[0]?.organization_id ?? '(no Minds yet)'}; ${live.length} Mind(s).`);
    }
    case 'list': case 'ls': {
      const l = await hosted(flags).minds.list({ limit: 100 });
      const rows = flags.all ? l.items : l.items.filter(x => x.status !== 'deleted');
      return out(rows, rows.length ? rows.map(m => `${m.mind_id}  ${m.status.padEnd(10)} ${m.plan.padEnd(5)} ${m.name}`).join('\n') : 'No Minds yet. minds create "my-project" --wait');
    }
    case 'create': {
      const name = args.join(' ') || (typeof flags.name === 'string' ? flags.name : '');
      if (!name) fail('Usage: minds create <name> [--wait] [--plan free|pro]', 'USAGE');
      const m = await hosted(flags).minds.create(name, { plan: flags.plan as never, profileId: flags.profile as never, services: list(flags.services), wait: flags.wait === true });
      return out(m, `Mind ${m.mind_id} is ${m.status}. Use it here: minds use ${m.mind_id}`);
    }
    case 'status': return out(await hosted(flags).minds.get(args[0] ?? context(flags).mind ?? fail('Usage: minds status <mind-id>', 'USAGE')));
    case 'start': case 'resume': if (!args[0]) fail('Usage: minds start <mind-id>', 'USAGE'); return out(await hosted(flags).minds.resume(args[0]), `Starting ${args[0]}.`);
    case 'stop': if (!args[0]) fail('Usage: minds stop <mind-id>', 'USAGE'); return out(await hosted(flags).minds.stop(args[0]), `Stopping ${args[0]}.`);
    case 'delete': {
      if (!args[0]) fail('Usage: minds delete <mind-id> --yes', 'USAGE');
      if (!flags.yes) fail(`This deletes Mind ${args[0]} (data archived). Re-run with --yes to confirm.`, 'USAGE');
      return out(await hosted(flags).minds.delete(args[0]), `Deleting ${args[0]}.`);
    }
    case 'use': {
      if (!args[0]) fail('Usage: minds use <mind-id>', 'USAGE');
      const m = await hosted(flags).minds.get(args[0]);
      const dir = context(flags).projDir ?? '.minds';
      const cfgPath = join(dir, 'config.json');
      writeJson(cfgPath, { ...readJson(cfgPath), mode: 'hosted', mind: m.mind_id });
      return out({ ok: true, mind: m.mind_id, status: m.status }, `This project now uses Mind ${m.mind_id} (${m.name}, ${m.status}).`);
    }
    case 'push': {
      const c = context(flags);
      const local = new LocalMind(c.projDir ?? '.minds');
      const client = hosted({ ...flags, local: false }, true);
      const done = await local.pushToHosted(client, { mind: c.mind, onProgress: (n, t) => { if (!JSON_OUT) process.stderr.write(`\r${n}/${t}`); } });
      if (!JSON_OUT) process.stderr.write('\n');
      return out({ pushed: done.length, mind: c.mind }, done.length ? `Pushed ${done.length} new memories into ${c.mind}.` : `Nothing new to push into ${c.mind}.`);
    }
    case 'usage': return out(await hosted(flags).minds.usage({ from: flags.from as string | undefined, to: flags.to as string | undefined }));
    case 'ops': case 'operations': {
      const ops = new Minds({ apiKey: 'x' }).operations(args.join(' '));
      return out(ops, ops.map(o => `${o.id.padEnd(64)} ${o.method.padEnd(6)} ${o.summary}`).join('\n'));
    }
    case 'call': {
      if (!args[0]) fail('Usage: minds call <operation-id> [--path k=v] [--query k=v] [--body JSON|-]', 'USAGE');
      let body: unknown = undefined;
      if (typeof flags.body === 'string') body = JSON.parse(flags.body === '-' ? await readStdin() : flags.body);
      const c = hosted(flags);
      return out(await c.call(args[0], { path: { ...(context(flags).mind ? { mind_id: context(flags).mind! } : {}), ...kv(flags.path) }, query: kv(flags.query), body, ...(flags['idempotency-key'] ? { headers: { 'idempotency-key': String(flags['idempotency-key']) } } : {}) }));
    }
    case 'mcp': {
      const require = createRequire(import.meta.url);
      const bin = join(dirname(require.resolve('@onesi/minds-mcp/package.json')), 'dist', 'server.js');
      const c = context(flags);
      const extra = [...(flags.user ? ['--user'] : []), ...(c.local ? ['--local', c.projDir ?? '.minds'] : []), ...(flags['all-tools'] ? ['--all-tools'] : [])];
      const child = spawn(process.execPath, [bin, ...extra], { stdio: 'inherit', env: { ...process.env, ...(c.apiKey ? { MINDS_API_KEY: c.apiKey } : {}), ...(c.mind ? { MINDS_MIND_ID: c.mind } : {}), ...(c.baseUrl ? { MINDS_BASE_URL: c.baseUrl } : {}) } });
      return void child.on('exit', code => process.exit(code ?? 0));
    }
    case 'mcp-info': {
      const require = createRequire(import.meta.url);
      const bin = join(dirname(require.resolve('@onesi/minds-mcp/package.json')), 'dist', 'server.js');
      const c = context(flags);
      const extra = [...(flags.user ? ['--user'] : []), ...(c.local ? ['--local', c.projDir ?? '.minds'] : [])];
      const child = spawn(process.execPath, [bin, ...extra], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, MINDS_API_KEY: c.apiKey ?? 'not-needed-for-listing' } });
      let buf = '';
      const tools = await new Promise<{ name: string; description: string }[]>((resolveTools, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error('The MCP server did not list its tools within 20 s.')); }, 20_000);
        const done = (fn: () => void) => { clearTimeout(timer); fn(); };
        child.stdout.on('data', d => {
          buf += d;
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            if (!line.trim()) continue;
            try { const msg = JSON.parse(line); if (msg.id === 1) { child.kill(); done(() => msg.result?.tools ? resolveTools(msg.result.tools) : reject(new Error(`MCP server answered: ${JSON.stringify(msg.error ?? msg)}`))); } }
            catch (e) { child.kill(); done(() => reject(e)); }
          }
        });
        child.on('error', e => done(() => reject(e)));
        child.on('exit', code => done(() => reject(new Error(`The MCP server exited (code ${code}) before listing its tools.`))));
        child.stdin.on('error', () => { /* the exit handler reports a server that died */ });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
      });
      return out({ server: flags.user ? 'minds-user' : 'minds', hosted: MCP_URL, tools: tools.map(t => t.name) },
        `MCP server: minds-mcp${flags.user ? ' --user' : ''} (stdio), hosted: ${MCP_URL}\n${tools.map(t => `  ${t.name.padEnd(18)} ${t.description.split('. ')[0]}`).join('\n')}`);
    }
    case 'setup': {
      const client = args[0];
      const kind = flags.hosted ? 'http' : 'stdio';
      const user = flags.user === true;
      const entry = mcpEntry(kind, user, 'shell', flags);
      const name = user ? 'minds-memory' : 'minds';
      let file: string;
      switch (client) {
        case 'claude-code': file = mergeMcp('.mcp.json', 'mcpServers', name, entry); break;
        case 'cursor': file = mergeMcp(join('.cursor', 'mcp.json'), 'mcpServers', name, mcpEntry(kind, user, 'vscode', flags)); break;
        case 'copilot': case 'vscode': file = mergeMcp(join('.vscode', 'mcp.json'), 'servers', name, kind === 'http' ? entry : { type: 'stdio', ...mcpEntry(kind, user, 'vscode', flags) }); break;
        case 'jetbrains': case 'junie': file = mergeMcp(join('.junie', 'mcp', 'mcp.json'), 'mcpServers', name, kind === 'http' ? entry : { command: 'npx', args: ['-y', '@onesi/minds-mcp', ...(user ? ['--user'] : [])] }); break;
        case 'claude-desktop': {
          const p = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
            : process.platform === 'win32' ? join(process.env.APPDATA ?? homedir(), 'Claude', 'claude_desktop_config.json') : join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
          file = mergeMcp(p, 'mcpServers', name, mcpEntry('stdio', user, 'literal', flags), true); break;
        }
        case 'codex': {
          file = join(homedir(), '.codex', 'config.toml');
          const prev = existsSync(file) ? readFileSync(file, 'utf8') : '';
          if (!prev.includes(`[mcp_servers.${name}]`)) {
            mkdirSync(dirname(file), { recursive: true });
            const block = kind === 'http' ? `\n[mcp_servers.${name}]\nurl = "${MCP_URL}"\n`
              : `\n[mcp_servers.${name}]\ncommand = "npx"\nargs = ["-y", "@onesi/minds-mcp"${user ? ', "--user"' : ''}]\nenv_vars = ["MINDS_API_KEY", "MINDS_MIND_ID"]\n`;
            writeFileSync(file, prev + block);
          }
          break;
        }
        case 'openclaw': file = mergeMcp(join(homedir(), '.openclaw', 'openclaw.json'), 'mcpServers', name, mcpEntry(kind, user, 'literal', flags), true); break;
        default: fail('Usage: minds setup <claude-code|cursor|codex|copilot|jetbrains|claude-desktop|openclaw> [--user] [--hosted]', 'USAGE');
      }
      return out({ ok: true, client, file: resolve(file), server: name, transport: kind }, `Added the "${name}" MCP server to ${resolve(file)}.${kind === 'stdio' ? ' It reads MINDS_API_KEY and MINDS_MIND_ID from your environment' + (['jetbrains', 'junie'].includes(client) ? ' (set them in the IDE\'s environment; no key is written into the project).' : '.') : ' Sign in when your client opens the OAuth page.'}`);
    }
    default: fail(`Unknown command "${cmd}". Run minds --help.`, 'USAGE');
  }
}

export function runCli(mode: 'minds' | 'cogs') {
  main(process.argv.slice(2), mode).catch(e => {
    if (e instanceof MindsError) fail(e.message, e.code, e.status);
    fail((e as Error)?.message ?? String(e));
  });
}

// Run when executed as the minds bin (not when imported by the cogs entry point).
if (!(globalThis as { __MINDS_COGS__?: boolean }).__MINDS_COGS__) runCli('minds');
