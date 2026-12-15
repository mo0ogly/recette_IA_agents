/**
 * wireSavedViews — named capture profiles for the wire view (the Wireshark
 * "saved filter profiles" equivalent).
 *
 * A saved view = a NAME + the URL query clauses that define the current
 * reading of the capture (host/method/status/session/instance/df/q/colors/
 * run + the view mode). The URL stays the single source of truth for the
 * CURRENT state; a saved view is a preset that WRITES its clauses back into
 * the URL when applied, so applying one is deep-linkable and shareable by
 * copying the address bar (no state duplication).
 *
 * Storage: localStorage (per-viewer convenience, never shared state): a
 * profile belongs to the operator who saved it. Every read/write is wrapped
 * (private windows, cleared storage) and the module degrades to "no saved
 * views" — the panel still renders (fail-safe display).
 *
 * Pure core (I4): the serialize/parse/validate functions are pure; only the
 * two thin load/save helpers touch storage.
 */

/** The query keys a saved view remembers (the wire-owned filter clauses).
 *  `view` (the visual mode) is remembered too; page-owned keys (source, tab)
 *  are NOT — a saved view never navigates away from the wire panel. */
export const SAVED_VIEW_KEYS = [
  "host",
  "method",
  "status",
  "run",
  "session",
  "instance",
  "df",
  "q",
  "colors",
  "view",
] as const;

export type SavedViewKey = (typeof SAVED_VIEW_KEYS)[number];

export interface SavedView {
  name: string;
  /** Only the keys PRESENT in the preset, in SAVED_VIEW_KEYS order. */
  clauses: Partial<Record<SavedViewKey, string>>;
}

const STORAGE_KEY = "wire.saved-views.v1";
/** Name cap (keeps the dropdown readable); also the localStorage safety net. */
const MAX_VIEWS = 50;

/** Validate a view name: non-empty after trim, printable, 1..60 chars. */
export function isValidViewName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 60 && !/[\u0000-\u001f]/.test(trimmed);
}

/** Extract the saved-view clauses from a URLSearchParams (present keys only). */
export function clausesFromParams(params: URLSearchParams): SavedView["clauses"] {
  const clauses: SavedView["clauses"] = {};
  for (const key of SAVED_VIEW_KEYS) {
    const value = params.get(key);
    if (value !== null && value !== "") clauses[key] = value;
  }
  return clauses;
}

/** Whether a preset has at least one clause (an empty preset saves nothing). */
export function hasClauses(view: SavedView): boolean {
  return Object.keys(view.clauses).length > 0;
}

/** Load the saved views (degrades to [] when storage is unavailable/corrupt). */
export function loadSavedViews(): SavedView[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const views: SavedView[] = [];
    for (const entry of parsed) {
      if (entry === null || typeof entry !== "object") continue;
      const { name, clauses } = entry as Record<string, unknown>;
      if (typeof name !== "string" || !isValidViewName(name)) continue;
      if (clauses === null || typeof clauses !== "object") continue;
      const clean: SavedView["clauses"] = {};
      for (const key of SAVED_VIEW_KEYS) {
        const value = (clauses as Record<string, unknown>)[key];
        if (typeof value === "string" && value !== "") clean[key] = value;
      }
      if (Object.keys(clean).length > 0) views.push({ name: name.trim(), clauses: clean });
    }
    return views;
  } catch {
    return []; // unavailable/private-mode/corrupt -> no saved views, panel still works
  }
}

/** Persist the views (degrades silently: saving is a convenience, never a
 *  precondition). Enforces the MAX_VIEWS cap (oldest-first drop). */
export function saveSavedViews(views: SavedView[]): SavedView[] {
  const capped = views.slice(-MAX_VIEWS);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(capped));
  } catch {
    /* unavailable -> the in-memory list still works for this session */
  }
  return capped;
}

/** Add (or replace by name) a view; replacement keeps the original position. */
export function upsertView(views: SavedView[], view: SavedView): SavedView[] {
  const idx = views.findIndex((v) => v.name === view.name);
  if (idx === -1) return saveSavedViews([...views, view]);
  const next = [...views];
  next[idx] = view;
  return saveSavedViews(next);
}

/** Remove a view by name (no-op when absent). */
export function removeView(views: SavedView[], name: string): SavedView[] {
  return saveSavedViews(views.filter((v) => v.name !== name));
}
