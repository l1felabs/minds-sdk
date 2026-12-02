#!/usr/bin/env node
// akasha-mcp: the Minds MCP server under the name the Minds site uses.
// AKASHA_URL   -> the gateway (default https://os.one.ml/api)
// AKASHA_TOKEN -> organization API key (minds:read / minds:write)
// AKASHA_MIND  -> the Mind to use (also accepted: AKASHA_MIND_ID)
// AKASHA_CAPABILITY is accepted for compatibility; the gateway authorizes each call from the key's own scopes.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
const env = { ...process.env };
if (env.AKASHA_URL && !env.MINDS_BASE_URL) env.MINDS_BASE_URL = env.AKASHA_URL;
if (env.AKASHA_TOKEN && !env.MINDS_API_KEY) env.MINDS_API_KEY = env.AKASHA_TOKEN;
const mind = env.AKASHA_MIND ?? env.AKASHA_MIND_ID;
if (mind && !env.MINDS_MIND_ID) env.MINDS_MIND_ID = mind;
const require = createRequire(import.meta.url);
const server = join(dirname(require.resolve('@onesi/minds-mcp/package.json')), 'dist', 'server.js');
const child = spawn(process.execPath, [server, ...process.argv.slice(2)], { stdio: 'inherit', env });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 + ({ SIGINT: 2, SIGTERM: 15, SIGKILL: 9 }[signal] ?? 1) : 0)));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
