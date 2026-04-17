#!/usr/bin/env bash
#
# claude-bridge-mcp bootstrap — one-shot installer for a new machine.
#
# What it does:
#   1. Checks Node (>=18) and npx are present.
#   2. Prefetches @rahulonramp2807/claude-bridge-mcp into the npx cache.
#   3. Adds a 'claude-bridge' MCP server entry to Claude Desktop's config
#      (safely merged — existing entries are preserved, old file is backed up).
#   4. If the 'claude' CLI is present, registers the same server with Claude Code.
#   5. Ensures ~/.claude/bridge-inbox/ exists and drops a CLAUDE_DIRECTIVE.md
#      explaining the one-time session setup.
#   6. Points the user at the optional Google Drive sync setup if not yet done.
#
# Usage on a new machine (zero clone required):
#
#   curl -fsSL https://raw.githubusercontent.com/rahuljava2807/claude-code-bridge-mcp/main/scripts/bootstrap.sh | bash
#
# Or after cloning: bash scripts/bootstrap.sh
#
# Supported: macOS, Linux. Windows users: follow the README manually.

set -euo pipefail

PKG="@rahulonramp2807/claude-bridge-mcp"
SERVER_NAME="claude-bridge"
BIN_NAME="claude-code-bridge-mcp"

log()  { printf "\033[1;34m[bridge]\033[0m %s\n" "$*"; }
ok()   { printf "\033[1;32m[ ok  ]\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m[warn ]\033[0m %s\n" "$*"; }
err()  { printf "\033[1;31m[error]\033[0m %s\n" "$*" >&2; }

# --- OS detection ---
case "$(uname -s)" in
  Darwin) DESKTOP_DIR="$HOME/Library/Application Support/Claude" ;;
  Linux)  DESKTOP_DIR="$HOME/.config/Claude" ;;
  *)      err "Unsupported OS: $(uname -s). Follow the README manually."; exit 1 ;;
esac
DESKTOP_CFG="$DESKTOP_DIR/claude_desktop_config.json"

# --- Prerequisites ---
command -v node >/dev/null 2>&1 || { err "Node.js not found. Install from https://nodejs.org"; exit 1; }
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [[ "$NODE_MAJOR" -lt 18 ]]; then
  err "Node >=18 required, found $(node -v)"; exit 1
fi
command -v npx >/dev/null 2>&1 || { err "npx not found (it ships with Node)"; exit 1; }
ok "Node $(node -v), npx OK"

# --- Prefetch the package so Claude Desktop's first spawn isn't cold ---
log "Prefetching $PKG into the npx cache (first run only — may take a minute)..."
# --help is harmless; if the binary ignores it the worst case is a brief server start
# that we immediately kill. Redirect stdin from /dev/null so the MCP server doesn't block.
npx -y --package="$PKG" "$BIN_NAME" --help </dev/null >/dev/null 2>&1 &
NPX_PID=$!
sleep 4
kill "$NPX_PID" 2>/dev/null || true
wait "$NPX_PID" 2>/dev/null || true
ok "$PKG@$(npm view "$PKG" version 2>/dev/null || echo latest) cached"

# --- Claude Desktop config merge (safe via node, no jq dependency) ---
mkdir -p "$DESKTOP_DIR"
if [[ ! -f "$DESKTOP_CFG" ]]; then
  echo '{}' > "$DESKTOP_CFG"
  log "Created empty $DESKTOP_CFG"
fi

BACKUP="$DESKTOP_CFG.backup.$(date +%Y%m%d-%H%M%S)"
cp "$DESKTOP_CFG" "$BACKUP"
log "Backed up existing config → $BACKUP"

BRIDGE_CFG_PATH="$DESKTOP_CFG" BRIDGE_NAME="$SERVER_NAME" BRIDGE_PKG="$PKG" node <<'NODE'
const fs = require("fs");
const cfgPath = process.env.BRIDGE_CFG_PATH;
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8") || "{}");
} catch (e) {
  console.error("[error] existing config is not valid JSON:", e.message);
  process.exit(1);
}
cfg.mcpServers = cfg.mcpServers || {};
cfg.mcpServers[process.env.BRIDGE_NAME] = {
  command: "npx",
  args: ["-y", process.env.BRIDGE_PKG],
};
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
NODE
ok "Added '$SERVER_NAME' to Claude Desktop config"

# --- Claude Code registration (optional — only if claude CLI is on PATH) ---
if command -v claude >/dev/null 2>&1; then
  # idempotent: remove any previous entry, then add fresh
  claude mcp remove "$SERVER_NAME" >/dev/null 2>&1 || true
  if claude mcp add "$SERVER_NAME" -- npx -y "$PKG" >/dev/null 2>&1; then
    ok "Registered '$SERVER_NAME' with Claude Code CLI"
  else
    warn "claude mcp add failed — you can register manually later"
  fi
else
  warn "'claude' CLI not found — skipped Claude Code registration."
  warn "Install from https://claude.com/claude-code, then run:"
  warn "   claude mcp add $SERVER_NAME -- npx -y $PKG"
fi

# --- Bridge inbox + session directive ---
mkdir -p "$HOME/.claude/bridge-inbox"
DIRECTIVE="$HOME/.claude/bridge-inbox/CLAUDE_DIRECTIVE.md"
cat > "$DIRECTIVE" <<'MD'
# Claude Bridge — per-session setup directive

Paste the block below into your Claude Code terminal **once per session**, or
add it to a project's `CLAUDE.md` so every session picks it up automatically:

---

> Before each response, check the file at
> `~/.claude/bridge-inbox/<YOUR_SESSION_ID>.txt`. If it exists and is
> non-empty, read its contents, delete the file, and treat those contents as
> your next user instruction. My session ID is visible in the `bridge-status`
> line at the top of this transcript, or via `list_sessions` on the
> claude-bridge MCP.

---

After pasting it once, any `send_to_session` call from Projects Claude (or any
other MCP client) gets picked up on the very next turn here. No copy-paste.

Bonus: run `/remote-control` in the terminal first for a live browser view at
`claude.ai/code/session_<id>` — the URL is echoed in every `send_to_session`
response.
MD
ok "Wrote session directive → $DIRECTIVE"

# --- Drive sync pointer (optional, no OAuth driven from here) ---
GCRED="$HOME/.claude/bridge-google-credentials.json"
if [[ -f "$GCRED" ]]; then
  ok "Drive OAuth credentials present at $GCRED — run 'setup_drive_sync' after restart"
else
  warn "Optional: Google Drive direct sync not configured. To enable later:"
  cat <<EOF
    1. https://console.cloud.google.com → new project → enable Drive API
    2. Create OAuth client ID (type: Desktop app) → download JSON as:
       $GCRED
    3. In your claude_desktop_config.json, add to the claude-bridge entry:
         "env": { "GOOGLE_DRIVE_ENABLED": "true" }
    4. Relaunch Claude Desktop, then call 'setup_drive_sync' from any MCP client.
EOF
fi

cat <<EOF

$(printf '\033[1;32m✓ DONE\033[0m') — claude-bridge-mcp is wired up on this machine.

Next steps:
  1. Quit + relaunch Claude Desktop.
  2. In any chat, verify with: "list my recent Claude Code sessions"
     (should invoke the list_sessions tool.)
  3. Open the Claude Code terminal you want to dispatch to; optionally run
     /remote-control for the live browser view, then paste the directive from:
       $DIRECTIVE
  4. From Projects Claude: call send_to_session with that session_id — done.

Config backup:   $BACKUP
Undo install:    remove the "$SERVER_NAME" key from $DESKTOP_CFG
Docs:            https://github.com/rahuljava2807/claude-code-bridge-mcp
Roadmap (v3):    https://github.com/rahuljava2807/claude-code-bridge-mcp/issues/1

EOF
