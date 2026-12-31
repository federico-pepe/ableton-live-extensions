import * as fs from "node:fs/promises";
import * as path from "node:path";

/** Number of searches kept. The dialog receives this value too. */
export const MAX_HISTORY = 15;

function historyFilePath(storageDir: string): string {
  return path.join(storageDir, "freesound-history.json");
}

const FILTER_KEYS = [
  "category", "subcategory", "sortBy", "key", "bpmMin", "bpmMax", "maxDur", "channels", "minRating", "license",
] as const;

/** One search: the text plus the filters that were set. Unset filters are left out. */
export type HistoryEntry = { query: string; timbre?: Record<string, string> } & {
  [K in (typeof FILTER_KEYS)[number]]?: string;
};

/** Keeps only known fields, so nothing else (such as the API key) is ever stored. */
function normalizeEntry(item: unknown): HistoryEntry | null {
  // The first 1.3.0 build stored plain strings.
  const raw = (typeof item === "string" ? { query: item } : item) as Record<string, unknown> | null;
  if (typeof raw !== "object" || raw === null || typeof raw.query !== "string") return null;
  const query = raw.query.trim();
  if (!query) return null;
  const entry: HistoryEntry = { query };
  for (const key of FILTER_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value) entry[key] = value;
  }
  if (typeof raw.timbre === "object" && raw.timbre !== null) {
    const set = Object.entries(raw.timbre).filter(([, v]) => typeof v === "string" && v);
    if (set.length) entry.timbre = Object.fromEntries(set.sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  return entry;
}

/**
 * Newest first, at most MAX_HISTORY entries. A repeat is the same text (ignoring case) with the same filters;
 * the same text with other filters is a separate entry.
 */
export function normalizeHistory(value: unknown): HistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: HistoryEntry[] = [];
  for (const item of value) {
    const entry = normalizeEntry(item);
    if (!entry) continue;
    const key = JSON.stringify({ ...entry, query: entry.query.toLowerCase() });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length === MAX_HISTORY) break;
  }
  return out;
}

export async function loadHistory(storageDir: string | undefined): Promise<HistoryEntry[]> {
  if (!storageDir) return [];
  try {
    return normalizeHistory(JSON.parse(await fs.readFile(historyFilePath(storageDir), "utf8")));
  } catch {
    return [];
  }
}

export async function saveHistory(storageDir: string | undefined, history: unknown): Promise<void> {
  if (!storageDir) return;
  await fs.mkdir(storageDir, { recursive: true });
  await fs.writeFile(historyFilePath(storageDir), JSON.stringify(normalizeHistory(history)), "utf8");
}
