/**
 * Private browser-local Watchlist & saved peer comparisons (#20).
 *
 * Stored ONLY in `localStorage` on this device — NEVER transmitted in URLs,
 * public APIs, share cards, or telemetry. Supports explicit add/remove,
 * JSON export/import, clear, and offline last-observed summary caching.
 */
import { normalizeUsername } from "./username.ts";

export const WATCHLIST_STORAGE_KEY = "cadence:private-watchlist:v1";
const MAX_WATCHLIST_ITEMS = 30;

export type WatchlistEntry = {
  username: string;
  addedAt: string;
  note?: string;
  lastObserved?: {
    total12m: number;
    score12m: number;
    streak: number;
    observedAt: string;
  } | null;
};

export type WatchlistDocument = {
  version: 1;
  updatedAt: string;
  entries: WatchlistEntry[];
};

type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

function resolveStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readWatchlist(storageOverride?: StorageLike | null): WatchlistEntry[] {
  const storage = resolveStorage(storageOverride);
  if (!storage) return [];
  try {
    const raw = storage.getItem(WATCHLIST_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<WatchlistDocument>;
    if (!Array.isArray(parsed.entries)) return [];
    return parsed.entries
      .filter((e): e is WatchlistEntry => Boolean(e && typeof e.username === "string"))
      .slice(0, MAX_WATCHLIST_ITEMS);
  } catch {
    return [];
  }
}

function writeWatchlist(entries: WatchlistEntry[], storageOverride?: StorageLike | null): void {
  const storage = resolveStorage(storageOverride);
  if (!storage) return;
  const doc: WatchlistDocument = {
    version: 1,
    updatedAt: new Date().toISOString(),
    entries: entries.slice(0, MAX_WATCHLIST_ITEMS),
  };
  try {
    storage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify(doc));
  } catch {
    // Ignore storage quota errors
  }
}

export function addWatchlistUser(
  rawUsername: string,
  opts?: {
    note?: string;
    lastObserved?: WatchlistEntry["lastObserved"];
    storage?: StorageLike | null;
  },
): { ok: boolean; entries: WatchlistEntry[]; error?: string } {
  const username = normalizeUsername(rawUsername);
  if (!username) {
    return { ok: false, entries: readWatchlist(opts?.storage), error: "Invalid GitHub username." };
  }
  const current = readWatchlist(opts?.storage);
  const lower = username.toLowerCase();
  const existingIdx = current.findIndex((e) => e.username.toLowerCase() === lower);
  if (existingIdx >= 0) {
    const next = [...current];
    next[existingIdx] = {
      ...next[existingIdx]!,
      username,
      note: opts?.note ?? next[existingIdx]!.note,
      lastObserved: opts?.lastObserved ?? next[existingIdx]!.lastObserved,
    };
    writeWatchlist(next, opts?.storage);
    return { ok: true, entries: next };
  }
  if (current.length >= MAX_WATCHLIST_ITEMS) {
    return {
      ok: false,
      entries: current,
      error: `Private watchlist is capped at ${MAX_WATCHLIST_ITEMS} profiles.`,
    };
  }
  const next: WatchlistEntry[] = [
    ...current,
    {
      username,
      addedAt: new Date().toISOString(),
      note: opts?.note,
      lastObserved: opts?.lastObserved ?? null,
    },
  ];
  writeWatchlist(next, opts?.storage);
  return { ok: true, entries: next };
}

export function removeWatchlistUser(
  username: string,
  storageOverride?: StorageLike | null,
): WatchlistEntry[] {
  const lower = username.trim().toLowerCase();
  const next = readWatchlist(storageOverride).filter(
    (e) => e.username.toLowerCase() !== lower,
  );
  writeWatchlist(next, storageOverride);
  return next;
}

export function clearWatchlist(storageOverride?: StorageLike | null): void {
  const storage = resolveStorage(storageOverride);
  if (!storage) return;
  try {
    storage.removeItem(WATCHLIST_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function exportWatchlistJson(storageOverride?: StorageLike | null): string {
  const doc: WatchlistDocument = {
    version: 1,
    updatedAt: new Date().toISOString(),
    entries: readWatchlist(storageOverride),
  };
  return JSON.stringify(doc, null, 2);
}

export function importWatchlistJson(
  rawJson: string,
  storageOverride?: StorageLike | null,
): { ok: boolean; entries: WatchlistEntry[]; error?: string } {
  try {
    const parsed = JSON.parse(rawJson) as Partial<WatchlistDocument>;
    if (!parsed || !Array.isArray(parsed.entries)) {
      return { ok: false, entries: readWatchlist(storageOverride), error: "Invalid watchlist JSON format." };
    }
    const seen = new Set<string>();
    const valid: WatchlistEntry[] = [];
    for (const item of parsed.entries) {
      if (!item || typeof item.username !== "string") continue;
      const username = normalizeUsername(item.username);
      if (!username) continue;
      const lower = username.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      valid.push({
        username,
        addedAt: typeof item.addedAt === "string" ? item.addedAt : new Date().toISOString(),
        note: typeof item.note === "string" ? item.note.slice(0, 120) : undefined,
        lastObserved: item.lastObserved ?? null,
      });
      if (valid.length >= MAX_WATCHLIST_ITEMS) break;
    }
    writeWatchlist(valid, storageOverride);
    return { ok: true, entries: valid };
  } catch {
    return { ok: false, entries: readWatchlist(storageOverride), error: "Could not parse watchlist JSON." };
  }
}

export function isUserWatched(
  username: string,
  entries: WatchlistEntry[],
): boolean {
  const lower = username.trim().toLowerCase();
  return entries.some((e) => e.username.toLowerCase() === lower);
}
