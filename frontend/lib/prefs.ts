/**
 * Per-conversation composer preferences (V2 §4c): Salesforce toggle, model
 * choice, reasoning effort, agent mode. Persisted client-side (localStorage)
 * keyed by conversation id — a UI convenience, deliberately not part of the
 * server history schema. A "draft" slot holds the prefs of a not-yet-created
 * conversation; they are adopted by the conversation on first send.
 */

import type { ModelChoice, ReasoningEffort } from './types';
import type { StorageLike } from './history';
import { PUBLIC_ID_RE } from './orchestrator';

/**
 * Phase 1: web search — off (never), auto (model decides), on (force).
 *
 * The always-visible toggle is GONE (2026-07-28): by default the effort level
 * decides ("auto"), and its ceiling does the real gating server-side — Fast
 * refuses to search whatever this says. Since 2026-08-05 the composer's "+"
 * menu can force "on", but only while Salesforce is OFF — Salesforce mode
 * never searches the web, so sanitize() below keeps the pair coherent.
 * "off" survives in the union because stored prefs and the API still carry it.
 */
export type WebSearchMode = 'off' | 'auto' | 'on';

export interface ChatPrefs {
  /** Salesforce mode on (v1 behavior); off → mode "assistant". */
  salesforce: boolean;
  /**
   * Always false. Live Salesforce was removed (2026-11-04); the field stays
   * so old saved prefs and callers keep their shape.
   */
  sfLive: boolean;
  model: ModelChoice;
  /**
   * The thinking level of the DEFAULT answer model, sent as `effort`. On any
   * other model it holds the value derived from that model's level
   * (lib/chatModels.ts), so it is always a valid `effort` to send.
   */
  effort: ReasoningEffort;
  /**
   * docs/ALT-MODEL.md §5: the answer model picked in the composer, by the
   * public id GET /chat/models lists. Absent = the server's default model,
   * which is also what every pref saved before this field reads as. Kept as
   * the raw id: whether it is still offered is decided against the list when
   * the composer renders and when a turn is sent, never here.
   */
  answerModel?: string;
  /** The level picked on `answerModel` (sent as `reasoning_effort`). */
  reasoningEffort?: string;
  agent: boolean;
  webSearch: WebSearchMode;
  /**
   * Deep Research (2026-08-30): the iterative mode — plan, search, read,
   * find the gaps, search again, then write a cited report. Explicit only,
   * and never sticky: it costs minutes and the whole search budget, so it
   * applies to the next send and then resets, like a one-shot command rather
   * than a mode you can forget you left on.
   */
  deepResearch: boolean;
}

/**
 * What a NEW chat starts as (owner request 2026-09-03): a plain, fast,
 * general-purpose assistant with no optional source or research mode armed.
 *
 * This is the ONE place that decides it. `useState(DEFAULT_PREFS)` gives a
 * freshly-loaded blank app these values, `newChat()` writes them back over
 * whatever the previous conversation was using, and an account switch resets
 * to them — so there is no second default anywhere to drift out of step with
 * this object.
 *
 * Two of these changed today, and both were defaults rather than capabilities:
 *
 *   salesforce  true  → false   Salesforce was pre-selected, so every new
 *                               chat began in warehouse mode and an ordinary
 *                               question had to be un-scoped first. The mode
 *                               is untouched and one click away.
 *   effort      think → fast    A new chat now answers immediately instead of
 *                               reasoning first. Think and Max are unchanged
 *                               and still in the picker.
 *
 * `webSearch: 'auto'` is NOT a research mode being left on, and is deliberately
 * unchanged. 'auto' is this control's OFF position: the composer menu ticks
 * "Web search" only at 'on', its toggle flips 'on' ↔ 'auto' (never 'off'), and
 * at Fast the server refuses to search whatever this says. Setting it to 'off'
 * would read identically in the UI while quietly removing the model's ability
 * to search at Think and Max — a capability change wearing a default's clothes.
 */
export const DEFAULT_PREFS: ChatPrefs = {
  salesforce: false,
  sfLive: false,
  model: 'smart',
  effort: 'fast',
  agent: false,
  webSearch: 'auto',
  deepResearch: false,
};

/**
 * Exported so the auth retrofit can wipe prefs on account change/logout:
 * the map is keyed by conversation id, not by user, so on a shared browser
 * it would otherwise leak one account's composer choices to the next.
 */
export const PREFS_STORAGE_KEY = 'techsara.chatprefs.v1';
const STORAGE_KEY = PREFS_STORAGE_KEY;
const DRAFT_SLOT = '__draft__';
/** Cap the map so years of conversations cannot bloat localStorage. */
const MAX_ENTRIES = 200;

/** Pre-collapse levels stored by earlier builds normalize to the 3-level
 *  ladder (2026-08-19): a saved 'high' keeps thinking as 'think', a saved
 *  'extra_high' keeps best-of-N as 'max'. */
const LEGACY_EFFORTS: Record<string, ReasoningEffort> = {
  low: 'fast',
  medium: 'think',
  high: 'think',
  extra_high: 'max',
};

function sanitizeEffort(value: unknown): ReasoningEffort {
  if (value === 'fast' || value === 'think' || value === 'max') return value;
  if (typeof value === 'string' && value in LEGACY_EFFORTS) {
    return LEGACY_EFFORTS[value];
  }
  return DEFAULT_PREFS.effort;
}

/** A model or level id in the shape the server issues, else nothing. */
function sanitizeModelId(value: unknown): string | undefined {
  return typeof value === 'string' && PUBLIC_ID_RE.test(value) ? value : undefined;
}

function sanitize(raw: unknown): ChatPrefs {
  const p = (raw ?? {}) as Partial<ChatPrefs>;
  const salesforce =
    typeof p.salesforce === 'boolean' ? p.salesforce : DEFAULT_PREFS.salesforce;
  const answerModel = sanitizeModelId(p.answerModel);
  // A level means nothing without the model it belongs to.
  const reasoningEffort = answerModel ? sanitizeModelId(p.reasoningEffort) : undefined;
  return {
    salesforce,
    // Live Salesforce was removed: a value saved by the old UI is dropped here.
    sfLive: false,
    model: p.model === 'fast' || p.model === 'smart' ? p.model : DEFAULT_PREFS.model,
    effort: sanitizeEffort(p.effort),
    // Present only when chosen, so a pref that never picked a model keeps
    // exactly the shape (and the request) it had before the model picker.
    ...(answerModel ? { answerModel } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    // Both of these had composer toggles that are now gone, so a value saved
    // by the old UI can no longer be changed by the user. Left as-is, someone
    // who once switched search off would never search again, and someone who
    // once switched Agent on would run the slow path at every level — both
    // with no visible control to undo it. Migrate them to what the level says.
    agent: false,
    // A forced web search ('on', settable from the "+" menu since 2026-08-05)
    // is only coherent with Salesforce OFF: Salesforce mode never searches
    // the web, its menu hides the toggle, so a stored 'on' there would be
    // invisible and un-undoable — exactly the trap the agent migration above
    // exists for. Normalize it away on load.
    webSearch: p.webSearch === 'on' && !salesforce ? 'on' : DEFAULT_PREFS.webSearch,
    // ALWAYS false on load. The comment used to promise this while the code
    // restored the stored value, so a run the user armed days ago would turn
    // their next ordinary question into a multi-minute report (review,
    // 2026-08-30). sanitize() is the load path, so dropping it here is what
    // makes "one-shot" true rather than aspirational.
    deepResearch: false,
  };
}

function readMap(storage: StorageLike): Record<string, unknown> {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeMap(storage: StorageLike, map: Record<string, unknown>): void {
  const keys = Object.keys(map);
  if (keys.length > MAX_ENTRIES) {
    // Insertion order ≈ age; drop the oldest non-draft entries.
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) {
      if (k !== DRAFT_SLOT) delete map[k];
    }
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Preferences are a convenience — never let quota break the app.
  }
}

/** Load prefs for a conversation (null = the new-chat draft slot). */
export function loadPrefs(
  storage: StorageLike,
  conversationId: string | null,
): ChatPrefs {
  const map = readMap(storage);
  const key = conversationId ?? DRAFT_SLOT;
  return key in map ? sanitize(map[key]) : { ...DEFAULT_PREFS };
}

/** Save prefs for a conversation (null = the new-chat draft slot). */
export function savePrefs(
  storage: StorageLike,
  conversationId: string | null,
  prefs: ChatPrefs,
): void {
  const map = readMap(storage);
  map[conversationId ?? DRAFT_SLOT] = sanitize(prefs);
  writeMap(storage, map);
}

/** First send of a new chat: the draft prefs become the conversation's. */
export function adoptDraftPrefs(
  storage: StorageLike,
  conversationId: string,
): ChatPrefs {
  const prefs = loadPrefs(storage, null);
  const map = readMap(storage);
  map[conversationId] = sanitize(prefs);
  delete map[DRAFT_SLOT];
  writeMap(storage, map);
  return prefs;
}

/** Forget a deleted conversation's prefs. */
export function removePrefs(storage: StorageLike, conversationId: string): void {
  const map = readMap(storage);
  if (conversationId in map) {
    delete map[conversationId];
    writeMap(storage, map);
  }
}
