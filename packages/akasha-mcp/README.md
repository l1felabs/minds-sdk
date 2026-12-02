# akasha-mcp

The akasha-mcp bridge connects any MCP client (Claude Desktop, Cursor, VS Code, JetBrains) to a Mind. It runs the same server as [@onesi/minds-mcp](https://www.npmjs.com/package/@onesi/minds-mcp).

```json
{ "mcpServers": { "akasha": { "command": "npx", "args": ["-y", "akasha-mcp"], "env": { "AKASHA_TOKEN": "<org API key>", "AKASHA_MIND": "<mind id>" } } } }
```

`AKASHA_URL` defaults to https://os.one.ml/api. Add `--user` for the end-user server (one Mind, memory tools only). Sign-in instead of a key: https://mcp.minds.sh/mcp.

Apache-2.0. © L1fe AI, Inc.
