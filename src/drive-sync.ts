import { createServer, type Server as HttpServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { google, drive_v3 } from "googleapis";
import { OAuth2Client, Credentials } from "google-auth-library";

export const BRIDGE_DRIVE_FILE_NAME = "claude-bridge-context";
export const CREDENTIALS_PATH = join(homedir(), ".claude", "bridge-google-credentials.json");
export const TOKEN_PATH = join(homedir(), ".claude", "bridge-google-token.json");

const SCOPES = ["https://www.googleapis.com/auth/drive.file"];
const DOC_MIME = "application/vnd.google-apps.document";
const UPLOAD_MIME = "text/markdown";

export function driveSyncEnabled(): boolean {
  return process.env.GOOGLE_DRIVE_ENABLED === "true";
}

interface InstalledCredentials {
  client_id: string;
  client_secret: string;
  redirect_uris?: string[];
}

interface CredentialsFile {
  installed?: InstalledCredentials;
  web?: InstalledCredentials;
}

async function readJson<T>(path: string): Promise<T> {
  const raw = await readFile(path, "utf8");
  return JSON.parse(raw) as T;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2), "utf8");
}

async function loadInstalledCredentials(): Promise<InstalledCredentials> {
  let file: CredentialsFile;
  try {
    file = await readJson<CredentialsFile>(CREDENTIALS_PATH);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to read OAuth credentials at ${CREDENTIALS_PATH}: ${msg}. ` +
        `Create a Desktop OAuth client in Google Cloud Console and save the JSON to that path.`,
    );
  }
  const creds = file.installed ?? file.web;
  if (!creds?.client_id || !creds?.client_secret) {
    throw new Error(
      `Credentials at ${CREDENTIALS_PATH} are missing client_id/client_secret. ` +
        `Expected a Google Cloud "Desktop app" OAuth client JSON.`,
    );
  }
  return creds;
}

function buildOAuthClient(creds: InstalledCredentials, redirectUri: string): OAuth2Client {
  return new google.auth.OAuth2(creds.client_id, creds.client_secret, redirectUri);
}

async function loadSavedToken(): Promise<Credentials | null> {
  try {
    return await readJson<Credentials>(TOKEN_PATH);
  } catch {
    return null;
  }
}

async function saveToken(token: Credentials): Promise<void> {
  await writeJson(TOKEN_PATH, token);
}

function attachTokenPersistence(client: OAuth2Client): void {
  client.on("tokens", (tokens) => {
    // When the access token is refreshed, persist the merged credentials so
    // the next process start can use them without another refresh.
    const merged: Credentials = { ...(client.credentials ?? {}), ...tokens };
    saveToken(merged).catch(() => {
      // Non-fatal: token will still work in-memory for this process.
    });
  });
}

export async function getAuthorizedClient(): Promise<OAuth2Client> {
  const creds = await loadInstalledCredentials();
  const redirect = creds.redirect_uris?.[0] ?? "http://localhost";
  const client = buildOAuthClient(creds, redirect);
  const token = await loadSavedToken();
  if (!token) {
    throw new Error(
      `No saved Google Drive token. Run the setup_drive_sync tool once to authorize.`,
    );
  }
  client.setCredentials(token);
  attachTokenPersistence(client);
  return client;
}

function openInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).unref();
  } catch {
    // Ignore — caller logs the URL so the user can open it manually.
  }
}

export interface AuthorizeResult {
  authorized: boolean;
  authUrl?: string;
  message: string;
}

export async function runInteractiveAuthorization(
  options: { openBrowser?: boolean; timeoutMs?: number } = {},
): Promise<AuthorizeResult> {
  const creds = await loadInstalledCredentials();
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  return await new Promise<AuthorizeResult>((resolve, reject) => {
    let server: HttpServer | null = null;
    let settled = false;

    const finish = (result: AuthorizeResult | Error) => {
      if (settled) return;
      settled = true;
      if (server) server.close();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://localhost`);
        const code = url.searchParams.get("code");
        const err = url.searchParams.get("error");
        if (err) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`Authorization error: ${err}`);
          finish(new Error(`Google returned error: ${err}`));
          return;
        }
        if (!code) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("Missing authorization code.");
          return;
        }
        const port = (server!.address() as AddressInfo).port;
        const redirectUri = `http://localhost:${port}`;
        const client = buildOAuthClient(creds, redirectUri);
        const { tokens } = await client.getToken(code);
        await saveToken(tokens);
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body style=\"font-family:system-ui;padding:40px\">" +
            "<h2>claude-bridge-mcp authorized</h2>" +
            "<p>You can close this tab and return to Claude Code.</p>" +
            "</body></html>",
        );
        finish({ authorized: true, message: "Google Drive authorization saved." });
      } catch (e) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Token exchange failed.");
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });

    server.on("error", (e) => finish(e));

    server.listen(0, "127.0.0.1", () => {
      const port = (server!.address() as AddressInfo).port;
      const redirectUri = `http://localhost:${port}`;
      const client = buildOAuthClient(creds, redirectUri);
      const authUrl = client.generateAuthUrl({
        access_type: "offline",
        prompt: "consent",
        scope: SCOPES,
      });
      if (options.openBrowser !== false) openInBrowser(authUrl);
      // Emit a friendly message but don't settle yet — we wait for the redirect.
      process.stderr.write(`claude-bridge-mcp: open this URL to authorize Google Drive:\n${authUrl}\n`);
    });

    setTimeout(
      () => finish(new Error(`Authorization timed out after ${Math.round(timeoutMs / 1000)}s.`)),
      timeoutMs,
    );
  });
}

let cachedFileId: string | null = null;

async function findBridgeFile(drive: drive_v3.Drive): Promise<string | null> {
  if (cachedFileId) return cachedFileId;
  const res = await drive.files.list({
    q: `name='${BRIDGE_DRIVE_FILE_NAME}' and mimeType='${DOC_MIME}' and trashed=false`,
    fields: "files(id, name)",
    spaces: "drive",
    pageSize: 1,
  });
  const id = res.data.files?.[0]?.id ?? null;
  cachedFileId = id;
  return id;
}

export interface DriveUploadResult {
  file_id: string;
  url: string;
  created: boolean;
}

export async function uploadToBridge(content: string): Promise<DriveUploadResult> {
  const auth = await getAuthorizedClient();
  const drive = google.drive({ version: "v3", auth });
  const existingId = await findBridgeFile(drive);
  const media = {
    mimeType: UPLOAD_MIME,
    body: Readable.from([content]),
  };

  if (existingId) {
    await drive.files.update({
      fileId: existingId,
      media,
    });
    return {
      file_id: existingId,
      url: `https://docs.google.com/document/d/${existingId}/edit`,
      created: false,
    };
  }

  const res = await drive.files.create({
    requestBody: {
      name: BRIDGE_DRIVE_FILE_NAME,
      mimeType: DOC_MIME,
    },
    media,
    fields: "id",
  });
  const id = res.data.id;
  if (!id) throw new Error("Drive did not return a file id after create.");
  cachedFileId = id;
  return {
    file_id: id,
    url: `https://docs.google.com/document/d/${id}/edit`,
    created: true,
  };
}

export async function uploadToBridgeSafe(
  content: string,
): Promise<DriveUploadResult | { skipped: true; reason: string }> {
  if (!driveSyncEnabled()) return { skipped: true, reason: "GOOGLE_DRIVE_ENABLED not set" };
  try {
    return await uploadToBridge(content);
  } catch (err) {
    return { skipped: true, reason: err instanceof Error ? err.message : String(err) };
  }
}
