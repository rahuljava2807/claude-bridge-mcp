import chokidar, { type FSWatcher } from "chokidar";
import { stat } from "node:fs/promises";
import { readSessionFile, type SessionMessage } from "./parser.js";

interface WatchState {
  filePath: string;
  watcher: FSWatcher;
  lastSize: number;
  lastMessageCount: number;
  pending: SessionMessage[];
}

const watchers = new Map<string, WatchState>();

export async function startWatch(sessionId: string, filePath: string): Promise<void> {
  if (watchers.has(sessionId)) return;
  const initialMessages = await readSessionFile(filePath).catch(() => []);
  const initialStat = await stat(filePath).catch(() => null);

  const watcher = chokidar.watch(filePath, {
    persistent: true,
    usePolling: true,
    interval: 2000,
    ignoreInitial: true,
  });

  const state: WatchState = {
    filePath,
    watcher,
    lastSize: initialStat?.size ?? 0,
    lastMessageCount: initialMessages.length,
    pending: [],
  };

  watcher.on("change", async () => {
    try {
      const messages = await readSessionFile(filePath);
      if (messages.length > state.lastMessageCount) {
        const fresh = messages.slice(state.lastMessageCount);
        state.pending.push(...fresh);
        state.lastMessageCount = messages.length;
      }
    } catch {
      // transient read error — try again on next event
    }
  });

  watchers.set(sessionId, state);
}

export function drainWatch(sessionId: string): SessionMessage[] {
  const state = watchers.get(sessionId);
  if (!state) return [];
  const out = state.pending;
  state.pending = [];
  return out;
}

export async function stopWatch(sessionId: string): Promise<void> {
  const state = watchers.get(sessionId);
  if (!state) return;
  await state.watcher.close();
  watchers.delete(sessionId);
}

export function isWatching(sessionId: string): boolean {
  return watchers.has(sessionId);
}

export async function closeAllWatchers(): Promise<void> {
  await Promise.all([...watchers.values()].map((s) => s.watcher.close()));
  watchers.clear();
}
