---
name: minds-memory
description: Long-term memory with Minds (OneOS). Use at the start of a task to recall project context and earlier decisions, and whenever a durable fact, decision or preference should be remembered for later sessions.
metadata: {"openclaw": {"emoji": "🧠", "requires": {"anyBins": ["minds", "npx"]}, "install": [{"id": "npm", "kind": "node", "package": "@onesi/minds-cli", "bins": ["minds"], "label": "Install the minds CLI (npm)"}]}}
---

# Minds memory

Minds is long-term memory for you and your agents (OneOS). Use it so work carries across sessions, tools and teammates.

## When to recall
- At the start of a task, recall what is known about the project, the people involved and earlier decisions.
- Before answering anything that may depend on earlier work ("what did we decide", "how do we deploy", "who owns X").
- Recall with plain words: `recall("how do we release the API")`. Newer memories beat older ones when they disagree.

## When to remember
- A decision and its reason, a preference, a convention, a fix that took effort, a fact about the codebase or a person.
- One self-contained note per idea, with names and dates, so it reads well months later: "2 Dec 2026: billing moved to Postgres 17 because ...".
- When a fact changes, update the existing memory (update_memory) instead of adding a contradicting one.
- Never store secrets, passwords, tokens or private keys.

## Tools
- MCP: `remember`, `recall`, `get_memory`, `update_memory` (plus `list_minds`, `create_mind`, `find_operations`, `call_operation` on the account server).
- CLI (no account needed to start): `npx -y @onesi/minds-cli init`, then `minds remember "..."`, `minds recall "..."`.

## Commands (OpenClaw runs these in its shell)
- `minds recall "<question>" --json` returns the matching memories.
- `minds remember "<one self-contained note>" --tags <a,b>` saves one.
- No account: `minds init` once in the workspace keeps memory in `.minds/`. With an account: `minds login --key <org key>`, `minds use <mind-id>`, then `minds push` to move local memories up.
