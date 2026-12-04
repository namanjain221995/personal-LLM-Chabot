/**
 * The answer models the composer offers, and the thinking levels of each
 * (docs/ALT-MODEL.md §3.1, §3.2 and §5).
 *
 * Everything a person can pick comes from GET /chat/models: ids, labels,
 * descriptions and levels. The ONE list written here is FALLBACK_CATALOG,
 * which reproduces the composer as it was before a second model existed. It
 * is what the composer shows while the list has not arrived, when the
 * endpoint fails (an older orchestrator has none), and when the answer is
 * unusable — and in every one of those cases the request is today's request,
 * byte for byte, because the composer and the request read the SAME snapshot
 * (getChatModels): the picker can never show one model while the wire names
 * another.
 *
 * Which model is "today's" is the server's `default`. A turn on it sends
 * `effort` exactly as before and no new field, so an old server keeps
 * working; a turn on any other model adds `answer_model` and
 * `reasoning_effort` (§3.2) and still sends a valid `effort`, which the server
 * ignores for that model.
 */

import { useEffect, useSyncExternalStore } from 'react';
import { PUBLIC_ID_RE } from './orchestrator';
import type { ChatPrefs } from './prefs';
import type { ReasoningEffort } from './types';

/** One thinking level of a model, as GET /chat/models lists it. */
export interface ChatModelEffort {
  id: string;
  label: string;
  description: string;
}

/** One answer model, as GET /chat/models lists it. */
export interface ChatModel {
  /** Public id, sent as `answer_model` and stored on `meta.answer_model`. */
  id: string;
  label: string;
  description: string;
  /** Always one of `efforts` once parsed. */
  default_effort: string;
  /** In order: the first is the no-thinking level ("Instant", §3.1). */
  efforts: ChatModelEffort[];
}

/** GET /chat/models, parsed: at least one model, `default` one of them. */
export interface ChatModelCatalog {
  default: string;
  models: ChatModel[];
}

/**
 * The composer before the second model: one model, today's three levels with
 * today's words (components/ModelPicker.tsx as of 2026-12-03). Its id is never
 * sent — a turn on the default model names no model — and its label is never
 * shown, because a one-model list renders no model control and no answer label.
 */
export const FALLBACK_CATALOG: ChatModelCatalog = Object.freeze({
  default: 'default',
  models: [
    {
      id: 'default',
      label: 'Default model',
      description: '',
      default_effort: 'fast',
      efforts: [
        {
          id: 'fast',
          label: 'Fast',
          description: 'Answers straight away · no thinking, no tools',
        },
        {
          id: 'think',
          label: 'Think',
          description:
            'Thinks as long as it needs · plans multi-step work and searches when useful',
        },
        {
          id: 'max',
          label: 'Max',
          description:
            'Unbounded thinking · drafts several answers in parallel, keeps the best',
        },
      ],
    },
  ],
}) as ChatModelCatalog;

/** The browser path of GET /chat/models (app/api/chat/models/route.ts). */
export const CHAT_MODELS_PATH = '/api/chat/models';

/* ------------------------------------------------------------------ parse */

/** A list the server could not mean: more than this is not a picker. */
const MAX_MODELS = 16;
const MAX_EFFORTS = 16;
const MAX_LABEL = 60;
const MAX_DESCRIPTION = 200;

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t ? t.slice(0, max) : null;
}

function parseEfforts(raw: unknown): ChatModelEffort[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatModelEffort[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_EFFORTS)) {
    const e = (item ?? {}) as Record<string, unknown>;
    const id = typeof e.id === 'string' && PUBLIC_ID_RE.test(e.id) ? e.id : null;
    const label = text(e.label, MAX_LABEL);
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label, description: text(e.description, MAX_DESCRIPTION) ?? '' });
  }
  return out;
}

/**
 * The body of GET /chat/models, or null when it holds no usable model.
 *
 * Lenient about what can be repaired (a `default_effort` that is not one of
 * the levels becomes the first level; a `default` that is not listed becomes
 * the first model) and strict about what cannot: a model with no id, no label
 * or no level is dropped, because the composer cannot offer it and the server
 * would refuse a request naming it.
 */
export function parseChatModels(body: unknown): ChatModelCatalog | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const raw = (body as { models?: unknown }).models;
  if (!Array.isArray(raw)) return null;
  const models: ChatModel[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_MODELS)) {
    const m = (item ?? {}) as Record<string, unknown>;
    const id = typeof m.id === 'string' && PUBLIC_ID_RE.test(m.id) ? m.id : null;
    const label = text(m.label, MAX_LABEL);
    const efforts = parseEfforts(m.efforts);
    if (!id || !label || efforts.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const wanted = m.default_effort;
    models.push({
      id,
      label,
      description: text(m.description, MAX_DESCRIPTION) ?? '',
      default_effort: efforts.some((e) => e.id === wanted)
        ? (wanted as string)
        : efforts[0].id,
      efforts,
    });
  }
  if (models.length === 0) return null;
  const named = (body as { default?: unknown }).default;
  return {
    default: models.some((m) => m.id === named) ? (named as string) : models[0].id,
    models,
  };
}

/* ------------------------------------------------------------------ fetch */

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** One GET /chat/models through the app's proxy; null on any failure. */
export async function fetchChatModels(
  fetchFn: FetchLike = fetch,
): Promise<ChatModelCatalog | null> {
  try {
    const res = await fetchFn(CHAT_MODELS_PATH, { cache: 'no-store' });
    if (!res.ok) return null;
    return parseChatModels(await res.json());
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ cache */

/**
 * A failed load is asked again on the next request for the list (the
 * composer asks on mount and when the window regains focus), but not sooner
 * than this. An orchestrator restarting through a deploy answers 502 for a
 * minute; without a retry the model control would stay hidden until a reload,
 * and without a floor every focus would be a request.
 */
export const CHAT_MODELS_RETRY_MS = 30_000;

let snapshot: ChatModelCatalog = FALLBACK_CATALOG;
let loaded = false;
let failedAt: number | null = null;
let inflight: Promise<ChatModelCatalog> | null = null;
const listeners = new Set<() => void>();

/** The list the composer shows and the request is built from, right now. */
export function getChatModels(): ChatModelCatalog {
  return snapshot;
}

export function subscribeChatModels(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Load the list once per page session. A success is kept for the life of the
 * page; a failure keeps the fallback and allows another try after
 * CHAT_MODELS_RETRY_MS.
 */
export function loadChatModels(
  fetchFn: FetchLike = fetch,
  now: number = Date.now(),
): Promise<ChatModelCatalog> {
  if (loaded) return Promise.resolve(snapshot);
  if (inflight) return inflight;
  if (failedAt !== null && now - failedAt < CHAT_MODELS_RETRY_MS) {
    return Promise.resolve(snapshot);
  }
  const attempt = fetchChatModels(fetchFn).then((catalog) => {
    inflight = null;
    if (catalog) {
      loaded = true;
      failedAt = null;
      snapshot = catalog;
      for (const listener of [...listeners]) listener();
    } else {
      failedAt = Date.now();
    }
    return snapshot;
  });
  inflight = attempt;
  return attempt;
}

/** Back to the fallback with nothing loaded — for tests. */
export function resetChatModels(): void {
  snapshot = FALLBACK_CATALOG;
  loaded = false;
  failedAt = null;
  inflight = null;
  for (const listener of [...listeners]) listener();
}

/**
 * The current list, re-rendering when it arrives. `load: true` asks for it
 * (the composer does); a reader that must not cause a request — an answer
 * row, which also renders on the signed-out share page — leaves it false and
 * simply shows what has been loaded.
 */
export function useChatModels(options: { load?: boolean } = {}): ChatModelCatalog {
  const catalog = useSyncExternalStore(
    subscribeChatModels,
    getChatModels,
    () => FALLBACK_CATALOG,
  );
  const load = options.load ?? false;
  useEffect(() => {
    if (!load) return;
    void loadChatModels();
    const retry = () => {
      void loadChatModels();
    };
    window.addEventListener('focus', retry);
    return () => window.removeEventListener('focus', retry);
  }, [load]);
  return catalog;
}

/* -------------------------------------------------------------- selection */

/** What the composer has selected, resolved against the current list. */
export interface ChatModelSelection {
  model: ChatModel;
  effort: ChatModelEffort;
  /** Position of `effort` in `model.efforts`; 0 is the no-thinking level. */
  effortIndex: number;
  /** The server's default model: the request names no model. */
  isDefault: boolean;
}

type ModelPrefs = Pick<ChatPrefs, 'effort' | 'answerModel' | 'reasoningEffort'>;

function defaultModel(catalog: ChatModelCatalog): ChatModel {
  return catalog.models.find((m) => m.id === catalog.default) ?? catalog.models[0];
}

function effortIndexOf(model: ChatModel, id: string | null | undefined): number {
  let index = id ? model.efforts.findIndex((e) => e.id === id) : -1;
  if (index < 0) index = model.efforts.findIndex((e) => e.id === model.default_effort);
  return index < 0 ? 0 : index;
}

/**
 * The stored choice, read against the list. A stored model that is not
 * listed (switched off, or the list fell back) resolves to the default model,
 * and a stored level that model does not have resolves to its default level.
 * The default model's level is `effort`, as it always was; any other model's
 * is `reasoningEffort`.
 */
export function resolveSelection(
  catalog: ChatModelCatalog,
  prefs: ModelPrefs,
): ChatModelSelection {
  const fallback = defaultModel(catalog);
  const model =
    (prefs.answerModel && catalog.models.find((m) => m.id === prefs.answerModel)) ||
    fallback;
  const isDefault = model.id === fallback.id;
  const effortIndex = effortIndexOf(
    model,
    isDefault ? prefs.effort : prefs.reasoningEffort,
  );
  return { model, effort: model.efforts[effortIndex], effortIndex, isDefault };
}

const LEGACY_EFFORTS: readonly string[] = ['fast', 'think', 'max'];

/**
 * The `effort` value a turn sends. On the default model it is the level
 * itself (its ids ARE today's `effort` values, §3.1). On any other model the
 * server derives `effort` and ignores ours (§3.2), but the field must still be
 * valid for an older validator, so it mirrors the server's own rule: the
 * no-thinking level is `fast`, every other level `think`, never `max`.
 */
function effortToSend(sel: { model: ChatModel; effortIndex: number; isDefault: boolean }): ReasoningEffort {
  const id = sel.model.efforts[sel.effortIndex]?.id;
  if (sel.isDefault && id && LEGACY_EFFORTS.includes(id)) return id as ReasoningEffort;
  return sel.effortIndex === 0 ? 'fast' : 'think';
}

/** Prefs with `modelId` at `effortId`, in the shape resolveSelection reads. */
function withChoice<P extends ModelPrefs>(
  catalog: ChatModelCatalog,
  prefs: P,
  modelId: string,
  effortId: string,
): P {
  const fallback = defaultModel(catalog);
  const model = catalog.models.find((m) => m.id === modelId) ?? fallback;
  const effortIndex = effortIndexOf(model, effortId);
  const isDefault = model.id === fallback.id;
  const effort = effortToSend({ model, effortIndex, isDefault });
  if (isDefault) {
    // The default model is "no choice made": nothing extra is stored, so a
    // turn on it is today's request and old prefs read exactly as before.
    return { ...prefs, effort, answerModel: undefined, reasoningEffort: undefined };
  }
  return {
    ...prefs,
    effort,
    answerModel: model.id,
    reasoningEffort: model.efforts[effortIndex].id,
  };
}

/** Pick a level on the model that is selected now. */
export function selectEffort<P extends ModelPrefs>(
  catalog: ChatModelCatalog,
  prefs: P,
  effortId: string,
): P {
  return withChoice(catalog, prefs, resolveSelection(catalog, prefs).model.id, effortId);
}

/**
 * Pick a model (§5): "Instant" stays "Instant" — the first level of the old
 * model maps to the first level of the new one — and any thinking level
 * becomes the new model's `default_effort`, because the two models' levels do
 * not correspond one to one.
 */
export function selectModel<P extends ModelPrefs>(
  catalog: ChatModelCatalog,
  prefs: P,
  modelId: string,
): P {
  const current = resolveSelection(catalog, prefs);
  const target = catalog.models.find((m) => m.id === modelId);
  if (!target || target.id === current.model.id) return prefs;
  const level = current.effortIndex === 0 ? target.efforts[0].id : target.default_effort;
  return withChoice(catalog, prefs, target.id, level);
}

/** The model fields of POST /chat (§3.2). */
export interface ChatModelRequestFields {
  effort: ReasoningEffort;
  answer_model?: string;
  reasoning_effort?: string;
}

/**
 * What a turn sends for its model and level. The default model: `effort`
 * alone, exactly as before this feature. Any other model: `answer_model` and
 * `reasoning_effort` as well.
 */
export function chatModelRequestFields(
  catalog: ChatModelCatalog,
  prefs: ModelPrefs,
): ChatModelRequestFields {
  const sel = resolveSelection(catalog, prefs);
  const effort = effortToSend(sel);
  if (sel.isDefault) return { effort };
  return { effort, answer_model: sel.model.id, reasoning_effort: sel.effort.id };
}

/**
 * Which model wrote an answer, by its label, from `meta.answer_model`. Null
 * when the answer does not say, when the list does not name that id (the
 * model was switched off — its public id alone would read as a bug), and when
 * only one model is offered: then there is no choice to report, and the
 * thread looks as it did before.
 */
export function answerModelLabel(
  catalog: ChatModelCatalog,
  answerModel: unknown,
): string | null {
  if (catalog.models.length < 2 || typeof answerModel !== 'string') return null;
  return catalog.models.find((m) => m.id === answerModel)?.label ?? null;
}

/** The label of the level an answer was written at, when the list knows it. */
export function answerEffortLabel(
  catalog: ChatModelCatalog,
  answerModel: unknown,
  level: unknown,
): string | null {
  if (typeof answerModel !== 'string' || typeof level !== 'string') return null;
  const model = catalog.models.find((m) => m.id === answerModel);
  return model?.efforts.find((e) => e.id === level)?.label ?? null;
}
