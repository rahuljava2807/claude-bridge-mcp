import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SessionMessage {
  type?: string;
  role?: string;
  content: string;
  timestamp: string;
  raw: Record<string, unknown>;
}

export interface SessionSummary {
  session_id: string;
  project_path: string;
  file_path: string;
  last_updated: string;
  message_count: number;
}

export const CLAUDE_PROJECTS_ROOT = join(homedir(), ".claude", "projects");

function decodeProjectPath(projectHash: string): string {
  // Claude Code encodes project paths by replacing "/" with "-"
  return projectHash.startsWith("-") ? projectHash.replace(/-/g, "/") : projectHash;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
          if (typeof p.content === "string") return p.content;
          if (p.type === "tool_use") {
            return `[tool_use: ${String(p.name ?? "unknown")}]`;
          }
          if (p.type === "tool_result") {
            const inner = p.content;
            if (typeof inner === "string") return `[tool_result] ${inner}`;
            return `[tool_result]`;
          }
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    const c = content as Record<string, unknown>;
    if (typeof c.text === "string") return c.text;
  }
  return "";
}

export function parseJsonlLine(line: string): SessionMessage | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const message = (obj.message as Record<string, unknown> | undefined) ?? obj;
    const role =
      (typeof obj.role === "string" && obj.role) ||
      (typeof message.role === "string" && message.role) ||
      (typeof obj.type === "string" && obj.type) ||
      undefined;
    const rawContent = message.content ?? obj.content ?? "";
    const content = extractText(rawContent);
    const timestamp =
      (typeof obj.timestamp === "string" && obj.timestamp) ||
      (typeof obj.created_at === "string" && obj.created_at) ||
      new Date().toISOString();
    return {
      type: typeof obj.type === "string" ? obj.type : undefined,
      role: role || undefined,
      content,
      timestamp,
      raw: obj,
    };
  } catch {
    return null;
  }
}

export async function readSessionFile(filePath: string): Promise<SessionMessage[]> {
  const data = await readFile(filePath, "utf8");
  const out: SessionMessage[] = [];
  for (const line of data.split("\n")) {
    const msg = parseJsonlLine(line);
    if (msg) out.push(msg);
  }
  return out;
}

async function walkJsonlFiles(root: string): Promise<string[]> {
  const results: string[] = [];
  let topLevel: string[] = [];
  try {
    topLevel = await readdir(root);
  } catch {
    return results;
  }
  for (const entry of topLevel) {
    const projectDir = join(root, entry);
    let projectStat;
    try {
      projectStat = await stat(projectDir);
    } catch {
      continue;
    }
    if (!projectStat.isDirectory()) continue;

    const candidates: string[] = [];
    candidates.push(projectDir);
    const sessionsDir = join(projectDir, "sessions");
    try {
      const s = await stat(sessionsDir);
      if (s.isDirectory()) candidates.push(sessionsDir);
    } catch {
      // no sessions subdir — that's fine
    }

    for (const dir of candidates) {
      let files: string[] = [];
      try {
        files = await readdir(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (f.endsWith(".jsonl")) results.push(join(dir, f));
      }
    }
  }
  return results;
}

export async function listSessionFiles(root: string = CLAUDE_PROJECTS_ROOT): Promise<SessionSummary[]> {
  const files = await walkJsonlFiles(root);
  const summaries: SessionSummary[] = [];
  for (const file of files) {
    try {
      const s = await stat(file);
      const messages = await readSessionFile(file);
      const sessionId = file.split("/").pop()!.replace(/\.jsonl$/, "");
      const projectHash = file.replace(root + "/", "").split("/")[0];
      summaries.push({
        session_id: sessionId,
        project_path: decodeProjectPath(projectHash),
        file_path: file,
        last_updated: s.mtime.toISOString(),
        message_count: messages.length,
      });
    } catch {
      continue;
    }
  }
  summaries.sort((a, b) => b.last_updated.localeCompare(a.last_updated));
  return summaries;
}

export async function findSessionFile(
  sessionId: string,
  root: string = CLAUDE_PROJECTS_ROOT,
): Promise<SessionSummary | null> {
  const all = await listSessionFiles(root);
  return all.find((s) => s.session_id === sessionId) ?? null;
}

export async function findLatestSessionFile(
  root: string = CLAUDE_PROJECTS_ROOT,
): Promise<SessionSummary | null> {
  const all = await listSessionFiles(root);
  return all[0] ?? null;
}
