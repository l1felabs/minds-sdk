#!/usr/bin/env node
// `cogs`: the minds CLI under the command names on the Minds site (cogs memory search, cogs instances use, ...).
// A separate entry point, so the mode never depends on how a package manager's shim names argv[1].
(globalThis as { __MINDS_COGS__?: boolean }).__MINDS_COGS__ = true;
const { runCli } = await import('./cli.js');
runCli('cogs');
