/**
 * The model list behind the composer's model and effort pills, and what a
 * turn sends for them (docs/ALT-MODEL.md §3.1, §3.2, §5).
 *
 * The load-bearing promise is the request: a turn on the default model — and
 * every turn while the list is missing — is today's request, `effort` alone;
 * a turn on the second model adds `answer_model` + `reasoning_effort`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerEffortLabel,
  answerModelLabel,
  CHAT_MODELS_RETRY_MS,
  chatModelRequestFields,
  FALLBACK_CATALOG,
  getChatModels,
  loadChatModels,
  parseChatModels,
  resetChatModels,
  resolveSelection,
  selectEffort,
  selectModel,
  type ChatModelCatalog,
} from '@/lib/chatModels';
import type { StorageLike } from '@/lib/history';
import { toOrchestratorChatRequest } from '@/lib/orchestrator';
import { DEFAULT_PREFS, loadPrefs, savePrefs, type ChatPrefs } from '@/lib/prefs';
import { CONTRACT_MODELS } from './_chatModelsFixture';

const catalog = parseChatModels(CONTRACT_MODELS) as ChatModelCatalog;

function makeStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function okResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

afterEach(() => {
  resetChatModels();
});

describe('parseChatModels · the §3.1 body', () => {
  it('reads the contract body as-is', () => {
    expect(catalog.default).toBe('techsara-35b');
    expect(catalog.models.map((m) => m.id)).toEqual(['techsara-35b', 'techsara4-35b']);
    expect(catalog.models[1].efforts.map((e) => e.label)).toEqual([
      'Instant',
      'Low',
      'High',
      'Extra high',
    ]);
    expect(catalog.models[1].default_effort).toBe('off');
  });

  it('drops a model it could not offer and repairs what it can', () => {
    const parsed = parseChatModels({
      default: 'gone',
      models: [
        { id: 'no-levels', label: 'No levels', efforts: [] },
        { id: 'bad id!', label: 'Bad id', efforts: [{ id: 'a', label: 'A' }] },
        { id: 'no-label', efforts: [{ id: 'a', label: 'A' }] },
        {
          id: 'ok',
          label: 'OK',
          default_effort: 'missing',
          efforts: [
            { id: 'a', label: 'A' },
            { id: 'a', label: 'Duplicate' },
            { id: 'b', label: '' },
            { id: 'c', label: 'C', description: 'Third' },
          ],
        },
      ],
    });
    expect(parsed).toEqual({
      default: 'ok',
      models: [
        {
          id: 'ok',
          label: 'OK',
          description: '',
          default_effort: 'a',
          efforts: [
            { id: 'a', label: 'A', description: '' },
            { id: 'c', label: 'C', description: 'Third' },
          ],
        },
      ],
    });
  });

  it('is null for anything that names no usable model', () => {
    expect(parseChatModels(null)).toBeNull();
    expect(parseChatModels([])).toBeNull();
    expect(parseChatModels({})).toBeNull();
    expect(parseChatModels({ models: [] })).toBeNull();
    expect(parseChatModels({ models: [{ id: 'x' }] })).toBeNull();
  });
});

describe('the request a turn sends (§3.2)', () => {
  it('the default model sends `effort` alone — today\'s request', () => {
    expect(chatModelRequestFields(catalog, DEFAULT_PREFS)).toEqual({ effort: 'fast' });
    expect(chatModelRequestFields(catalog, { ...DEFAULT_PREFS, effort: 'max' })).toEqual({
      effort: 'max',
    });
  });

  it('the second model adds answer_model + reasoning_effort and keeps a valid effort', () => {
    const on4 = selectModel(catalog, DEFAULT_PREFS, 'techsara4-35b');
    expect(chatModelRequestFields(catalog, selectEffort(catalog, on4, 'high'))).toEqual({
      effort: 'think',
      answer_model: 'techsara4-35b',
      reasoning_effort: 'high',
    });
    expect(chatModelRequestFields(catalog, on4)).toEqual({
      effort: 'fast',
      answer_model: 'techsara4-35b',
      reasoning_effort: 'off',
    });
    // `max` is never derived for the second model, whatever its top level is.
    expect(
      chatModelRequestFields(catalog, selectEffort(catalog, on4, 'xhigh')).effort,
    ).toBe('think');
  });

  it('with no list (fallback) a stored second-model choice sends today\'s request', () => {
    const stored: ChatPrefs = {
      ...DEFAULT_PREFS,
      effort: 'think',
      answerModel: 'techsara4-35b',
      reasoningEffort: 'high',
    };
    expect(chatModelRequestFields(FALLBACK_CATALOG, stored)).toEqual({ effort: 'think' });
  });

  it('a stored model that is no longer listed falls back to the default', () => {
    const stored: ChatPrefs = {
      ...DEFAULT_PREFS,
      answerModel: 'retired-model',
      reasoningEffort: 'high',
    };
    const sel = resolveSelection(catalog, stored);
    expect(sel.model.id).toBe('techsara-35b');
    expect(sel.effort.id).toBe('fast');
    expect(chatModelRequestFields(catalog, stored)).toEqual({ effort: 'fast' });
  });

  it('a stored level the model does not have becomes that model\'s default level', () => {
    const sel = resolveSelection(catalog, {
      ...DEFAULT_PREFS,
      answerModel: 'techsara4-35b',
      reasoningEffort: 'max',
    });
    expect(sel.effort.id).toBe('off');
  });

  it('the proxy forwards the two fields only when present and well-formed', () => {
    const base = { messages: [{ role: 'user', content: 'hi' }], session_id: 's1' };
    expect(
      toOrchestratorChatRequest({
        ...base,
        effort: 'think',
        answer_model: 'techsara4-35b',
        reasoning_effort: 'high',
      }),
    ).toMatchObject({ effort: 'think', answer_model: 'techsara4-35b', reasoning_effort: 'high' });
    const plain = toOrchestratorChatRequest({ ...base, effort: 'fast' })!;
    expect('answer_model' in plain).toBe(false);
    expect('reasoning_effort' in plain).toBe(false);
    const bad = toOrchestratorChatRequest({
      ...base,
      answer_model: 'x y; DROP',
      reasoning_effort: '',
    })!;
    expect('answer_model' in bad).toBe(false);
    expect('reasoning_effort' in bad).toBe(false);
  });
});

describe('switching model (§5)', () => {
  it('Instant stays Instant', () => {
    const next = selectModel(catalog, DEFAULT_PREFS, 'techsara4-35b');
    expect(resolveSelection(catalog, next).effort.label).toBe('Instant');
    const back = selectModel(catalog, next, 'techsara-35b');
    expect(resolveSelection(catalog, back).effort.id).toBe('fast');
    // Back on the default model nothing extra is stored.
    expect(back.answerModel).toBeUndefined();
    expect(back.reasoningEffort).toBeUndefined();
  });

  it('a thinking level becomes the new model\'s default_effort', () => {
    // A variant whose second model defaults to a thinking level, so the two
    // branches of the rule cannot pass by accident.
    const variant = parseChatModels({
      ...CONTRACT_MODELS,
      models: [CONTRACT_MODELS.models[0], { ...CONTRACT_MODELS.models[1], default_effort: 'high' }],
    })!;
    const thinking = { ...DEFAULT_PREFS, effort: 'think' as const };
    expect(resolveSelection(variant, selectModel(variant, thinking, 'techsara4-35b')).effort.id).toBe(
      'high',
    );
    // ...and Instant still maps to the first level, not the default.
    expect(
      resolveSelection(variant, selectModel(variant, DEFAULT_PREFS, 'techsara4-35b')).effort.id,
    ).toBe('off');
    // From Extra high back to the first model: its default level.
    const xhigh = selectEffort(variant, selectModel(variant, thinking, 'techsara4-35b'), 'xhigh');
    expect(resolveSelection(variant, selectModel(variant, xhigh, 'techsara-35b')).effort.id).toBe(
      'fast',
    );
  });

  it('picking the model already selected changes nothing', () => {
    expect(selectModel(catalog, DEFAULT_PREFS, 'techsara-35b')).toBe(DEFAULT_PREFS);
    expect(selectModel(catalog, DEFAULT_PREFS, 'not-listed')).toBe(DEFAULT_PREFS);
  });
});

describe('persistence (per browser, per conversation, like effort)', () => {
  it('round-trips the model and its level', () => {
    const storage = makeStorage();
    const chosen = selectEffort(catalog, selectModel(catalog, DEFAULT_PREFS, 'techsara4-35b'), 'high');
    savePrefs(storage, 'c1', chosen);
    const loaded = loadPrefs(storage, 'c1');
    expect(loaded).toMatchObject({
      answerModel: 'techsara4-35b',
      reasoningEffort: 'high',
      effort: 'think',
    });
    expect(chatModelRequestFields(catalog, loaded)).toEqual({
      effort: 'think',
      answer_model: 'techsara4-35b',
      reasoning_effort: 'high',
    });
  });

  it('a new chat names no model, and an old saved pref reads the same', () => {
    expect('answerModel' in DEFAULT_PREFS).toBe(false);
    expect('reasoningEffort' in DEFAULT_PREFS).toBe(false);
    const storage = makeStorage();
    storage.setItem(
      'techsara.chatprefs.v1',
      JSON.stringify({ c1: { salesforce: false, model: 'smart', effort: 'think' } }),
    );
    const loaded = loadPrefs(storage, 'c1');
    expect('answerModel' in loaded).toBe(false);
    expect(chatModelRequestFields(catalog, loaded)).toEqual({ effort: 'think' });
  });

  it('drops a malformed id, and a level saved without its model', () => {
    const storage = makeStorage();
    storage.setItem(
      'techsara.chatprefs.v1',
      JSON.stringify({
        c1: { answerModel: '<script>', reasoningEffort: 'high' },
        c2: { reasoningEffort: 'high' },
      }),
    );
    expect('answerModel' in loadPrefs(storage, 'c1')).toBe(false);
    expect('reasoningEffort' in loadPrefs(storage, 'c1')).toBe(false);
    expect('reasoningEffort' in loadPrefs(storage, 'c2')).toBe(false);
  });
});

describe('loading the list once per session', () => {
  it('starts on the fallback: today\'s Fast / Think / Max on one model', () => {
    expect(getChatModels()).toBe(FALLBACK_CATALOG);
    expect(FALLBACK_CATALOG.models).toHaveLength(1);
    expect(FALLBACK_CATALOG.models[0].efforts.map((e) => [e.id, e.label])).toEqual([
      ['fast', 'Fast'],
      ['think', 'Think'],
      ['max', 'Max'],
    ]);
  });

  it('fetches once and keeps a success', async () => {
    const fetchFn = vi.fn(async () => okResponse(CONTRACT_MODELS));
    await loadChatModels(fetchFn);
    await loadChatModels(fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('/api/chat/models', { cache: 'no-store' });
    expect(getChatModels().models).toHaveLength(2);
  });

  it('shares one request between callers that ask at the same time', async () => {
    const fetchFn = vi.fn(async () => okResponse(CONTRACT_MODELS));
    await Promise.all([loadChatModels(fetchFn), loadChatModels(fetchFn)]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a 500', async () => ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response],
    ['a 404 from an older orchestrator', async () => ({ ok: false, status: 404, json: async () => ({}) }) as unknown as Response],
    ['a network failure', async () => Promise.reject(new TypeError('fetch failed'))],
    ['a body that is not JSON', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } }) as unknown as Response],
    ['a body with no usable model', async () => okResponse({ models: [] })],
  ])('keeps the fallback after %s, and asks again only after the retry floor', async (_name, impl) => {
    const fetchFn = vi.fn(impl as () => Promise<Response>);
    const start = Date.now();
    await loadChatModels(fetchFn, start);
    expect(getChatModels()).toBe(FALLBACK_CATALOG);
    await loadChatModels(fetchFn, start + 1_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const ok = vi.fn(async () => okResponse(CONTRACT_MODELS));
    await loadChatModels(ok, Date.now() + CHAT_MODELS_RETRY_MS + 1);
    expect(ok).toHaveBeenCalledTimes(1);
    expect(getChatModels().models).toHaveLength(2);
  });
});

describe('which model wrote an answer', () => {
  it('names the model by its label, with its level', () => {
    expect(answerModelLabel(catalog, 'techsara4-35b')).toBe('TechSara 4');
    expect(answerModelLabel(catalog, 'techsara-35b')).toBe('TechSara 3.6');
    expect(answerEffortLabel(catalog, 'techsara4-35b', 'xhigh')).toBe('Extra high');
    expect(answerEffortLabel(catalog, 'techsara-35b', 'fast')).toBe('Instant');
  });

  it('says nothing when absent, unknown, or with a single model offered', () => {
    expect(answerModelLabel(catalog, undefined)).toBeNull();
    expect(answerModelLabel(catalog, 'retired-model')).toBeNull();
    expect(answerModelLabel(FALLBACK_CATALOG, 'default')).toBeNull();
    const single = parseChatModels({ models: [CONTRACT_MODELS.models[0]] })!;
    expect(answerModelLabel(single, 'techsara-35b')).toBeNull();
  });
});
