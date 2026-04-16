import {
  findLatestSessionFile,
  findSessionFile,
  listSessionFiles,
  readSessionFile,
  type SessionMessage,
} from "./parser.js";
import { drainWatch, isWatching, startWatch } from "./watcher.js";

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
