import {
  findLatestSessionFile,
  findSessionFile,
  listSessionFiles,
  readSessionFile,
  type SessionMessage,
} from "./parser.js";
import { drainWatch, isWatching, startWatch } from "./watcher.js";
import { startAutoSync, writeContext } from "./context-writer.js";
import { sendToSession } from "./session-writer.js";
import {
  CREDENTIALS_PATH,
  driveSyncEnabled,
  runInteractiveAuthorization,
  uploadToBridge,
} from "./drive-sync.js";

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function textResult(value: unknown): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}

function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

function lastAssistant(messages: SessionMessage[]): SessionMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" || m.type === "assistant") return m;
  }
  return null;
}

export const toolDefinitions = [
  {
    name: "get_latest_output",
    description:
      "Read the most recent assistant message from a Claude Code session log. If session_id is omitted, the most recently updated session is used.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session id. Defaults to the most recently modified session.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_sessions",
    description: "List all recent Claude Code sessions with metadata, sorted by most recently updated.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_session_context",
    description: "Return the last N messages from a session for full context injection. Defaults to 10.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session id to read." },
        last_n: { type: "number", description: "Number of most recent messages to return (default 10)." },
      },
      required: ["session_id"],
      additionalProperties: false,
    },
  },
  {
    name: "watch_session",
    description:
      "Start watching a session file (polls every 2s). On subsequent calls for the same session, returns any new messages that appeared since the last call.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session id to watch." },
      },
      required: ["session_id"],
      additionalProperties: false,
    },
  },
  {
    name: "write_context",
    description:
      "Write the last N messages of a Claude Code session to ~/.claude/bridge-context.md and ~/Documents/claude-bridge-context.md as formatted markdown. If session_id is omitted, uses the most recently updated session. Designed to pair with a Google Drive-synced ~/Documents so Projects Claude can read live Claude Code output via its Drive connector.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session id. Defaults to the most recently modified session.",
        },
        last_n: {
          type: "number",
          description: "Number of most recent messages to include (default 20).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "start_auto_sync",
    description:
      "Start a background loop that rewrites ~/.claude/bridge-context.md and ~/Documents/claude-bridge-context.md every N seconds (default 30) with the latest session output. Call again to restart with new options. The loop runs inside this MCP server process and stops when the server exits.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session id to pin. Defaults to whichever session is most recent at each tick.",
        },
        last_n: {
          type: "number",
          description: "Number of most recent messages to include each tick (default 20).",
        },
        interval_seconds: {
          type: "number",
          description: "Polling interval in seconds (default 30, minimum 5).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "send_to_session",
    description:
      "Queue a prompt for a Claude Code session via ~/.claude/bridge-inbox/<session_id>.txt (cooperative dispatch). Overwrites any pending prompt for that session so the inbox always holds only the latest instruction. Also writes a human-readable receipt to ~/.claude/bridge-inbox/latest.md. Returns a setup_instruction string that the user pastes into their Claude Code terminal once per session; after that, Claude Code will check the inbox before each response, act on whatever is there, and delete it. If /remote-control is active on the target session, remote_control_url is included so the user can watch responses live. Use dry_run=true to preview without writing.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Target session UUID. Get from list_sessions.",
        },
        prompt: {
          type: "string",
          description: "The user message to inject into the session.",
        },
        dry_run: {
          type: "boolean",
          description: "If true, return what would be written without writing. Default false.",
        },
      },
      required: ["session_id", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "setup_drive_sync",
    description:
      "Authorize Google Drive upload for the bridge context. Opens a browser consent screen using OAuth credentials at ~/.claude/bridge-google-credentials.json, stores the refresh token at ~/.claude/bridge-google-token.json, then performs an initial upload of the current bridge context as a Google Doc named 'claude-bridge-context'. Requires GOOGLE_DRIVE_ENABLED=true in the server environment for auto-sync to actually push.",
    inputSchema: {
      type: "object",
      properties: {
        open_browser: {
          type: "boolean",
          description: "Auto-open the consent URL in the default browser (default true).",
        },
        timeout_seconds: {
          type: "number",
          description: "How long to wait for the consent redirect before giving up (default 300).",
        },
      },
      additionalProperties: false,
    },
  },
] as const;

export async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    switch (name) {
      case "get_latest_output":
        return await getLatestOutput(args.session_id as string | undefined);
      case "list_sessions":
        return await handleListSessions();
      case "get_session_context":
        return await getSessionContext(
          args.session_id as string,
          typeof args.last_n === "number" ? args.last_n : 10,
        );
      case "watch_session":
        return await handleWatchSession(args.session_id as string);
      case "write_context":
        return await handleWriteContext(
          args.session_id as string | undefined,
          typeof args.last_n === "number" ? args.last_n : undefined,
        );
      case "start_auto_sync":
        return await handleStartAutoSync(
          args.session_id as string | undefined,
          typeof args.last_n === "number" ? args.last_n : undefined,
          typeof args.interval_seconds === "number" ? args.interval_seconds : undefined,
        );
      case "send_to_session":
        return await handleSendToSession(
          args.session_id as string,
          args.prompt as string,
          args.dry_run === undefined ? false : Boolean(args.dry_run),
        );
      case "setup_drive_sync":
        return await handleSetupDriveSync(
          args.open_browser === undefined ? true : Boolean(args.open_browser),
          typeof args.timeout_seconds === "number" ? args.timeout_seconds : undefined,
        );
      default:
        return errorResult(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}

async function getLatestOutput(sessionId?: string): Promise<ToolResult> {
  const summary = sessionId ? await findSessionFile(sessionId) : await findLatestSessionFile();
  if (!summary) return errorResult("No session found.");
  const messages = await readSessionFile(summary.file_path);
  const latest = lastAssistant(messages);
  if (!latest) return errorResult(`No assistant messages in session ${summary.session_id}.`);
  return textResult({
    content: latest.content,
    timestamp: latest.timestamp,
    session_id: summary.session_id,
    project_path: summary.project_path,
  });
}

async function handleListSessions(): Promise<ToolResult> {
  const sessions = await listSessionFiles();
  return textResult(
    sessions.map(({ session_id, project_path, last_updated, message_count }) => ({
      session_id,
      project_path,
      last_updated,
      message_count,
    })),
  );
}

async function getSessionContext(sessionId: string, lastN: number): Promise<ToolResult> {
  if (!sessionId) return errorResult("session_id is required.");
  const summary = await findSessionFile(sessionId);
  if (!summary) return errorResult(`Session not found: ${sessionId}`);
  const messages = await readSessionFile(summary.file_path);
  const slice = messages.slice(-Math.max(1, lastN));
  return textResult({
    session_id: summary.session_id,
    project_path: summary.project_path,
    total_messages: messages.length,
    returned: slice.length,
    messages: slice.map((m) => ({
      role: m.role,
      type: m.type,
      timestamp: m.timestamp,
      content: m.content,
    })),
  });
}

async function handleWriteContext(
  sessionId: string | undefined,
  lastN: number | undefined,
): Promise<ToolResult> {
  const result = await writeContext({ sessionId, lastN });
  return textResult(result);
}

async function handleStartAutoSync(
  sessionId: string | undefined,
  lastN: number | undefined,
  intervalSeconds: number | undefined,
): Promise<ToolResult> {
  const status = await startAutoSync({ sessionId, lastN, intervalSeconds });
  return textResult({
    message: `Auto-sync started. Bridge context will refresh every ${status.interval_seconds}s.`,
    ...status,
  });
}

async function handleSendToSession(
  sessionId: string,
  prompt: string,
  dryRun: boolean,
): Promise<ToolResult> {
  if (!sessionId) return errorResult("session_id is required.");
  if (!prompt) return errorResult("prompt is required.");
  const result = await sendToSession({ sessionId, prompt, dryRun });
  return textResult(result);
}

async function handleSetupDriveSync(
  openBrowser: boolean,
  timeoutSeconds: number | undefined,
): Promise<ToolResult> {
  const authz = await runInteractiveAuthorization({
    openBrowser,
    timeoutMs: timeoutSeconds ? timeoutSeconds * 1000 : undefined,
  });

  // Force an initial upload so the setup call is verifiable end-to-end, even if
  // GOOGLE_DRIVE_ENABLED is unset. The ongoing auto-sync still respects the env var.
  try {
    const { readFile } = await import("node:fs/promises");
    const { writeContext, BRIDGE_CONTEXT_PATHS } = await import("./context-writer.js");
    await writeContext({});
    const md = await readFile(BRIDGE_CONTEXT_PATHS[0].path, "utf8");
    const direct = await uploadToBridge(md);
    return textResult({
      authorized: authz.authorized,
      message: authz.message,
      drive: { uploaded: true, url: direct.url, file_id: direct.file_id, created: direct.created },
      credentials_path: CREDENTIALS_PATH,
      drive_sync_enabled_env: driveSyncEnabled(),
      hint: driveSyncEnabled()
        ? undefined
        : "Set GOOGLE_DRIVE_ENABLED=true in the server environment so the auto-sync loop also pushes to Drive.",
    });
  } catch (err) {
    return textResult({
      authorized: authz.authorized,
      message: authz.message,
      initial_upload_error: err instanceof Error ? err.message : String(err),
      credentials_path: CREDENTIALS_PATH,
      drive_sync_enabled_env: driveSyncEnabled(),
    });
  }
}

async function handleWatchSession(sessionId: string): Promise<ToolResult> {
  if (!sessionId) return errorResult("session_id is required.");
  const summary = await findSessionFile(sessionId);
  if (!summary) return errorResult(`Session not found: ${sessionId}`);

  const wasWatching = isWatching(sessionId);
  if (!wasWatching) await startWatch(sessionId, summary.file_path);

  const newMessages = drainWatch(sessionId);
  return textResult({
    session_id: sessionId,
    project_path: summary.project_path,
    watching: true,
    started: !wasWatching,
    new_message_count: newMessages.length,
    new_messages: newMessages.map((m) => ({
      role: m.role,
      type: m.type,
      timestamp: m.timestamp,
      content: m.content,
    })),
  });
}
