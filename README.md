# claude-code-bridge-mcp

[![npm version](https://img.shields.io/npm/v/claude-code-bridge-mcp.svg)](https://www.npmjs.com/package/claude-code-bridge-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)

> MCP server that pipes Claude Code session output directly into Claude Chat — no more copy-paste between tools.

`claude-code-bridge-mcp` is a Model Context Protocol (MCP) server that reads Claude Code's local session logs from `~/.claude/projects/<project-hash>/` and exposes them as tools to any MCP-compatible client (Claude Desktop, Claude Chat, Cursor, etc.). Run Claude Code in your terminal and pull its latest output into Claude Chat with a single tool call.

## Features

- **`get_latest_output`** — grab the most recent assistant message from any (or the most-recent) Claude Code session.
- **`list_sessions`** — enumerate all local sessions with project path, message count, and timestamps.
- **`get_session_context`** — fetch the last N messages from a session for context injection.
- **`watch_session`** — poll a session file every 2 seconds and drain new messages on demand.
- **`write_context`** _(v2)_ — snapshot the last N messages into `~/.claude/bridge-context.md` and `~/Documents/claude-bridge-context.md` as clean markdown.
- **`start_auto_sync`** _(v2)_ — keep that markdown snapshot live: rewrites both files every 30 seconds (configurable) so a synced folder stays current without manual calls.

## What's new in v2 — Google Drive bridge

Claude **Projects** can't talk to an MCP server directly, but it *can* read files from a connected Google Drive. v2 closes that loop:

```
Claude Code → claude-bridge-mcp.write_context → ~/Documents/claude-bridge-context.md
             → Google Drive sync → Projects Claude reads via Drive connector
```

No more copy-paste, and it works inside Projects too.

**Workflow:**

1. Make `~/Documents` (or any subfolder holding `claude-bridge-context.md`) part of your Google Drive sync.
2. Add this MCP server to Claude Desktop, Claude Code, or any MCP client.
3. In that client, call `start_auto_sync` once — it returns immediately and keeps the markdown fresh in the background.
4. In a Claude Project, add Google Drive as a source and point it at `claude-bridge-context.md`. Ask Projects Claude what Claude Code is up to — it reads the live file.

## Installation

```bash
git clone https://github.com/rahuljava2807/claude-code-bridge-mcp.git
cd claude-code-bridge-mcp
npm install
npm run build
```

### Add it to Claude Desktop

Edit `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "claude-bridge": {
      "command": "node",
      "args": ["/absolute/path/to/claude-code-bridge-mcp/dist/index.js"]
    }
  }
}
```

Restart Claude Desktop. The `claude-bridge` tools will appear in the tool picker.

## Usage

Typical workflow:

1. Run `claude` in a terminal to start a Claude Code session and do some work.
2. In Claude Chat, ask:
   > "Use `list_sessions` to find my most recent Claude Code session, then call `get_latest_output` on it and summarize what Claude Code just did."
3. For continuous streaming during a long-running Claude Code task, call `watch_session` repeatedly — each call returns only new messages since the last call.

### Example tool call

```jsonc
// get_latest_output with no arguments → uses the most recently updated session
{
  "content": "I've refactored the auth middleware to use Fluid Compute...",
  "timestamp": "2026-04-16T15:32:11.441Z",
  "session_id": "01HZ...",
  "project_path": "/Users/you/code/my-app"
}
```

## Claude Code log format

Sessions are stored as JSONL at:

```
~/.claude/projects/<project-hash>/<session-id>.jsonl
~/.claude/projects/<project-hash>/sessions/<session-id>.jsonl
```

Each line is one JSON event with fields like `type`, `role`, `content`, and `timestamp`. The parser tolerates variations in shape and extracts assistant text from both string and content-block payloads.

## Development

```bash
npm run dev      # tsc --watch
npm run build    # compile to dist/
npm start        # run the compiled server over stdio
```

## License

MIT — see [LICENSE](./LICENSE).
