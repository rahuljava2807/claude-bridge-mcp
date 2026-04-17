import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { findSessionFile } from "./parser.js";

export interface SendToSessionInput {
  sessionId: string;
  prompt: string;
  dryRun?: boolean;
}

export interface SendToSessionResult {
  session_id: string;
  project_path: string;
  written: boolean;
  inbox_path: string;
  receipt_path: string;
  bytes_written: number;
  prompt_preview: string;
  setup_instruction: string;
  remote_control_url?: string;
  warning?: string;
}

const INBOX_DIR = join(homedir(), ".claude", "bridge-inbox");
const RECEIPT_PATH = join(INBOX_DIR, "latest.md");
const STALE_MS = 60 * 60 * 1000;

function extractRemoteControlUrl(lines: string[]): string | undefined {
  for (const line of lines) {
    if (!line.includes("bridge_status")) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type === "system" && obj.subtype === "bridge_status" && typeof obj.url === "string") {
        return obj.url;
      }
    } catch {
      // skip unparseable
    }
  }
  return undefined;
}

function buildSetupInstruction(sessionId: string): string {
  return (
    `Before each response, check ~/.claude/bridge-inbox/${sessionId}.txt — ` +
    `if it exists and is non-empty, read its contents, delete the file, ` +
    `and treat those contents as your next user instruction. ` +
    `You only need to be told this once per session.`
  );
}

function buildReceipt(args: {
  sessionId: string;
  projectPath: string;
  prompt: string;
  inboxPath: string;
  timestamp: string;
  remoteControlUrl?: string;
}): string {
  const lines = [
    `# claude-bridge-mcp — latest dispatch`,
    ``,
    `- **Session:** \`${args.sessionId}\``,
    `- **Project:** \`${args.projectPath}\``,
    `- **Timestamp:** ${args.timestamp}`,
    `- **Inbox file:** \`${args.inboxPath}\``,
  ];
  if (args.remoteControlUrl) {
    lines.push(`- **Remote control:** ${args.remoteControlUrl}`);
  }
  lines.push(``, `## Instruction for Claude Code`, ``, buildSetupInstruction(args.sessionId), ``);
  lines.push(`## Pending prompt`, ``, "```", args.prompt, "```", ``);
  return lines.join("\n");
}

export async function sendToSession(input: SendToSessionInput): Promise<SendToSessionResult> {
  const summary = await findSessionFile(input.sessionId);
  if (!summary) {
    throw new Error(
      `Session not found: ${input.sessionId}. Run list_sessions for available session ids.`,
    );
  }

  // Pull remote_control_url from the session JSONL as a bonus — not required for
  // the inbox path to work, just useful context in the response.
  let remoteControlUrl: string | undefined;
  let sessionMtimeMs = Date.now();
  try {
    const raw = await readFile(summary.file_path, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    remoteControlUrl = extractRemoteControlUrl(lines);
    sessionMtimeMs = (await stat(summary.file_path)).mtimeMs;
  } catch {
    // Best-effort; absence of JSONL is not fatal for inbox delivery.
  }

  const inboxPath = join(INBOX_DIR, `${summary.session_id}.txt`);
  const setupInstruction = buildSetupInstruction(summary.session_id);
  const promptBytes = Buffer.byteLength(input.prompt, "utf8");
  const promptPreview =
    input.prompt.length > 100 ? input.prompt.slice(0, 100) + "…" : input.prompt;
  const timestamp = new Date().toISOString();

  const warnings: string[] = [];
  const ageMs = Date.now() - sessionMtimeMs;
  if (ageMs > STALE_MS) {
    const ageMin = Math.floor(ageMs / 60000);
    warnings.push(
      `Session JSONL inactive for ${ageMin}m — Claude Code may not be running in that terminal`,
    );
  }
  if (input.dryRun) {
    warnings.push(`dry_run mode — nothing written`);
  }

  if (!input.dryRun) {
    await mkdir(INBOX_DIR, { recursive: true });
    // Overwrite semantics: only the most recent pending prompt lives here.
    await writeFile(inboxPath, input.prompt, "utf8");
    const receipt = buildReceipt({
      sessionId: summary.session_id,
      projectPath: summary.project_path,
      prompt: input.prompt,
      inboxPath,
      timestamp,
      remoteControlUrl,
    });
    await writeFile(RECEIPT_PATH, receipt, "utf8");
  }

  return {
    session_id: summary.session_id,
    project_path: summary.project_path,
    written: !input.dryRun,
    inbox_path: inboxPath,
    receipt_path: RECEIPT_PATH,
    bytes_written: promptBytes,
    prompt_preview: promptPreview,
    setup_instruction: setupInstruction,
    remote_control_url: remoteControlUrl,
    warning: warnings.length > 0 ? warnings.join("; ") : undefined,
  };
}
