import {
  findLatestSessionFile,
  findSessionFile,
  listSessionFiles,
  readSessionFile,
  type SessionMessage,
} from "./parser.js";
import { drainWatch, isWatching, startWatch } from "./watcher.js";
import { startAutoSync, writeContext } from "./context-writer.js";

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
