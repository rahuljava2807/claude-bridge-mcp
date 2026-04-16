# claude-bridge-mcp

[![npm version](https://img.shields.io/npm/v/claude-bridge-mcp.svg)](https://www.npmjs.com/package/claude-bridge-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org)

> MCP server that pipes Claude Code session output directly into Claude Chat — no more copy-paste between tools.

`claude-bridge-mcp` is a Model Context Protocol (MCP) server that reads Claude Code's local session logs from `~/.claude/projects/<project-hash>/` and exposes them as tools to any MCP-compatible client (Claude Desktop, Claude Chat, Cursor, etc.). Run Claude Code in your terminal and pull its latest output into Claude Chat with a single tool call.

## Features

- **`get_latest_output`** — grab the most recent assistant message from any (or the most-recent) Claude Code session.
- **`list_sessions`** — enumerate all local sessions with project path, message count, and timestamps.
- **`get_session_context`** — fetch the last N messages from a session for context injection.
- **`watch_session`** — poll a session file every 2 seconds and drain new messages on demand.

## Installation

```bash
git clone https://github.com/rahuldeshmukh/claude-bridge-mcp.git
cd claude-bridge-mcp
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
      "args": ["/absolute/path/to/claude-bridge-mcp/dist/index.js"]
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
