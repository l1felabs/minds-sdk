# Minds for Claude Code

Minds gives Claude Code long-term memory that lasts across sessions, projects and teammates. At the start of a task Claude recalls what is already known about the project, the people involved and earlier decisions. When something durable comes up (a decision and its reason, a convention, a fix that took effort), Claude remembers it as one self-contained note.

## Install

```
/plugin marketplace add l1felabs/minds-sdk
/plugin install minds@minds
```

The first time a Minds tool runs, Claude Code opens a sign-in page for your One account (OAuth). Your memories live in your own Mind, and you can see, export and delete them at https://os.one.ml.

## What you get

- MCP server `minds` (https://mcp.minds.sh/mcp): `remember`, `recall`, `get_memory`, `update_memory`.
- Skill `minds-memory`: when to recall and what is worth remembering.
- Commands `/minds:remember <note>` and `/minds:recall <question>`.

To use an organization API key instead of signing in, run `npx -y @onesi/minds-cli setup claude-code` in your project.

Privacy: https://one.ml/privacy
