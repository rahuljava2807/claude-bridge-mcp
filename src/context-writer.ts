import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  findLatestSessionFile,
  findSessionFile,
  readSessionFile,
  type SessionMessage,
  type SessionSummary,
} from "./parser.js";
import { driveSyncEnabled, uploadToBridgeSafe } from "./drive-sync.js";

export interface BridgeContextTarget {
  path: string;
  // When false, we do not mkdir the parent — writeFile will ENOENT and skip
  // silently. Used for the Drive-for-Desktop mount point, since creating the
  // phantom directory structure would litter ~/Library on machines that don't
  // have Drive for Desktop installed.
  ensureDir: boolean;
}

export const BRIDGE_CONTEXT_PATHS: BridgeContextTarget[] = [
  { path: join(homedir(), ".claude", "bridge-context.md"), ensureDir: true },
  { path: join(homedir(), "Documents", "claude-bridge-context.md"), ensureDir: true },
  {
    path: join(
      homedir(),
      "Library",
      "CloudStorage",
      "GoogleDrive-rahul.java@gmail.com",
      "My Drive",
      "claude-bridge-context.md",
    ),
    ensureDir: false,
  },
];

export interface WriteContextResult {
  session_id: string;
  project_path: string;
  message_count: number;
  last_updated: string;
  paths: string[];
  drive?: {
    enabled: boolean;
    uploaded: boolean;
    url?: string;
    file_id?: string;
    error?: string;
  };
}

export interface AutoSyncStatus {
  active: boolean;
  session_id?: string;
  interval_seconds: number;
  last_n: number;
  last_result?: WriteContextResult;
  last_error?: string;
}

function capitalize(label: string): string {
  return label.length === 0 ? label : label.charAt(0).toUpperCase() + label.slice(1);
}

function roleLabel(m: SessionMessage): string {
  return capitalize(m.role ?? m.type ?? "message");
}

function lastAssistantContent(messages: SessionMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" || m.type === "assistant") {
      const text = m.content?.trim();
      return text && text.length > 0 ? text : "_(empty assistant message)_";
    }
  }
  return "_(no assistant output yet)_";
}

function formatMessages(messages: SessionMessage[]): string {
  if (messages.length === 0) return "_(no messages)_";
  return messages
    .map((m) => {
      const header = `### ${roleLabel(m)} — ${m.timestamp}`;
      const body = m.content?.trim() || "_(empty)_";
      return `${header}\n\n${body}`;
    })
    .join("\n\n---\n\n");
}

function buildMarkdown(
  summary: SessionSummary,
  messages: SessionMessage[],
  updatedAt: string,
): string {
  const latest = lastAssistantContent(messages);
  const formatted = formatMessages(messages);
  return [
    "# Claude Code Bridge Context",
    `**Session:** ${summary.session_id}`,
    `**Project:** ${summary.project_path}`,
    `**Last Updated:** ${updatedAt}`,
    `**Messages:** ${messages.length}`,
    "",
    "## Latest Output",
    "",
    latest,
    "",
    "## Recent Conversation",
    "",
    formatted,
    "",
  ].join("\n");
}

export async function writeContext(
  options: { sessionId?: string; lastN?: number } = {},
): Promise<WriteContextResult> {
  const lastN = Math.max(1, options.lastN ?? 20);
  const summary = options.sessionId
    ? await findSessionFile(options.sessionId)
    : await findLatestSessionFile();
  if (!summary) {
    throw new Error(
      options.sessionId
        ? `Session not found: ${options.sessionId}`
        : "No Claude Code sessions found.",
    );
  }

  const all = await readSessionFile(summary.file_path);
  const recent = all.slice(-lastN);
  const updatedAt = new Date().toISOString();
  const markdown = buildMarkdown(summary, recent, updatedAt);

  const writtenPaths: string[] = [];
  for (const target of BRIDGE_CONTEXT_PATHS) {
    try {
      if (target.ensureDir) {
        await mkdir(dirname(target.path), { recursive: true });
      }
      await writeFile(target.path, markdown, "utf8");
      writtenPaths.push(target.path);
    } catch {
      // Destination may not exist (e.g. no ~/Documents, Drive for Desktop not
      // mounted). Keep going — as long as one path succeeded we still consider
      // the call useful.
    }
  }

  if (writtenPaths.length === 0) {
    throw new Error(
      `Failed to write bridge context to any of: ${BRIDGE_CONTEXT_PATHS.map((t) => t.path).join(", ")}`,
    );
  }

  const driveResult = await uploadToBridgeSafe(markdown);
  const drive: WriteContextResult["drive"] = "skipped" in driveResult
    ? {
        enabled: driveSyncEnabled(),
        uploaded: false,
        error: driveSyncEnabled() ? driveResult.reason : undefined,
      }
    : {
        enabled: true,
        uploaded: true,
        url: driveResult.url,
        file_id: driveResult.file_id,
      };

  return {
    session_id: summary.session_id,
    project_path: summary.project_path,
    message_count: recent.length,
    last_updated: updatedAt,
    paths: writtenPaths,
    drive,
  };
}

let autoSyncTimer: NodeJS.Timeout | null = null;
let autoSyncConfig: { sessionId?: string; lastN: number; intervalSeconds: number } | null = null;
let lastSyncResult: WriteContextResult | undefined;
let lastSyncError: string | undefined;

export async function startAutoSync(
  options: { sessionId?: string; lastN?: number; intervalSeconds?: number } = {},
): Promise<AutoSyncStatus> {
  stopAutoSync();
  const intervalSeconds = Math.max(5, options.intervalSeconds ?? 30);
  const lastN = Math.max(1, options.lastN ?? 20);
  autoSyncConfig = { sessionId: options.sessionId, lastN, intervalSeconds };

  const tick = async () => {
    try {
      lastSyncResult = await writeContext({
        sessionId: autoSyncConfig?.sessionId,
        lastN: autoSyncConfig?.lastN ?? lastN,
      });
      lastSyncError = undefined;
    } catch (err) {
      lastSyncError = err instanceof Error ? err.message : String(err);
    }
  };

  await tick();
  autoSyncTimer = setInterval(tick, intervalSeconds * 1000);
  if (typeof autoSyncTimer.unref === "function") autoSyncTimer.unref();

  return autoSyncStatus();
}

export function stopAutoSync(): void {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
  autoSyncConfig = null;
}

export function autoSyncStatus(): AutoSyncStatus {
  return {
    active: autoSyncTimer !== null,
    session_id: autoSyncConfig?.sessionId,
    interval_seconds: autoSyncConfig?.intervalSeconds ?? 30,
    last_n: autoSyncConfig?.lastN ?? 20,
    last_result: lastSyncResult,
    last_error: lastSyncError,
  };
}
