// @vitest-environment jsdom
/**
 * The composer's model and effort pills (docs/ALT-MODEL.md §5), driven by
 * GET /chat/models, and the request they produce (§3.2).
 *
 * Two halves. The pills alone, for what a person does with them: which pills
 * exist for a one- and a two-model list, what each menu lists, and the whole
 * keyboard path (open, move, choose, Escape, Tab). Then the real ChatApp
 * driving the real startStream, with the body captured off the wire — the
 * owner's test of a picker is "what did it SEND", and a component test alone
 * would pass for a build that shows TechSara 4 while posting today's body.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetChatModels } from '@/lib/chatModels';
import type { ChatRequestBody } from '@/lib/orchestrator';
import { DEFAULT_PREFS, PREFS_STORAGE_KEY, type ChatPrefs } from '@/lib/prefs';
import { CONTRACT_MODELS } from './_chatModelsFixture';

vi.mock('@/lib/history', () => ({
  newId: () => `m${Math.random().toString(36).slice(2, 10)}`,
  setEvictListener: () => undefined,
  rebuildHistoryStore: async () => {
    throw new Error('unexpected account switch in test');
  },
  getHistoryStore: () => ({
    ready: async () => undefined,
    list: () => [],
    listArchived: () => [],
    get: () => null,
    create: (title: string) => ({
      id: 'conv-1',
      title,
      messages: [],
      createdAt: 0,
      updatedAt: 0,
    }),
    saveMessages: () => undefined,
    load: async () => null,
    setActiveUser: () => false,
    wipeLocal: async () => undefined,
    migrateLocalConversations: async () => 0,
    refresh: async () => true,
    refreshArchived: async () => true,
    generateTitle: async () => undefined,
    truncateMessages: async () => undefined,
    setMessageFeedback: async () => undefined,
    exportMarkdown: async () => null,
    remove: () => undefined,
    rename: () => undefined,
    setPinned: () => undefined,
    setArchived: () => undefined,
  }),
}));
vi.mock('@/lib/auth', () => ({
  fetchMe: async () => ({ ok: true, username: 'tester', user: null }),
  userScopeKey: () => 'tester',
  redirectToLogin: () => undefined,
  handleSessionEnd: () => undefined,
}));
vi.mock('@/lib/salesforceApi', () => ({
  fetchSalesforceContext: async () => ({ options: [], pending: null }),
  cancelClarification: async () => undefined,
  shouldShowStarter: () => false,
}));
vi.mock('@/lib/compact', () => ({
  isCompacting: () => false,
  requestCompact: async () => null,
}));

const { ChatApp } = await import('@/components/ChatApp');
const { Providers } = await import('@/components/Providers');
const { ComposerModelControls } = await import('@/components/ModelPicker');

/* ------------------------------------------------------------------ wire */

type ModelsAnswer = () => Promise<unknown>;

const json = (status: number, body: unknown) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

let modelsAnswer: ModelsAnswer = json(200, CONTRACT_MODELS);
let modelsCalls = 0;
let chatBodies: ChatRequestBody[] = [];

/** token + the server's final meta (which model answered) + done. */
function sseFor(body: ChatRequestBody): ReadableStream<Uint8Array> {
  const meta = {
    effort: body.effort,
    // What the orchestrator stores (§3.2): the public id, and the level on
    // the second model. A turn naming no model was answered by the default.
    answer_model: body.answer_model ?? 'techsara-35b',
    ...(body.reasoning_effort ? { reasoning_effort: body.reasoning_effort } : {}),
  };
  const frames =
    'event: token\ndata: {"text":"Hello there."}\n\n' +
    `event: meta\ndata: ${JSON.stringify(meta)}\n\n` +
    'event: done\ndata: {}\n\n';
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(frames));
      c.close();
    },
  });
}

function stubEnv() {
  chatBodies = [];
  modelsCalls = 0;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  Element.prototype.scrollTo = Element.prototype.scrollTo ?? (() => undefined);
  HTMLMediaElement.prototype.play =
    HTMLMediaElement.prototype.play ?? (async () => undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path === '/api/chat/models') {
        modelsCalls += 1;
        return modelsAnswer();
      }
      if (path === '/api/chat' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as ChatRequestBody;
        chatBodies.push(body);
        return { ok: true, status: 200, body: sseFor(body) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }),
  );
}

beforeEach(() => {
  resetChatModels();
  modelsAnswer = json(200, CONTRACT_MODELS);
  stubEnv();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------- the pills alone */

/** The pills with real prefs state, as the composer holds them. */
function Controls({ initial = DEFAULT_PREFS, onChange }: { initial?: ChatPrefs; onChange?: (p: ChatPrefs) => void }) {
  const [prefs, setPrefs] = useState<ChatPrefs>(initial);
  return (
    <div>
      <ComposerModelControls
        prefs={prefs}
        onPrefsChange={(next) => {
          setPrefs(next);
          onChange?.(next);
        }}
      />
      <button type="button">After the pills</button>
    </div>
  );
}

const modelPill = () => screen.queryByRole('button', { name: /^Model: / });
const compactPill = () => screen.queryByRole('button', { name: /^Model and effort: / });
/** The pill's own wrapper, which carries the responsive classes. */
const wrapperOf = (button: HTMLElement) => button.parentElement as HTMLElement;
const effortPill = () => screen.getByRole('button', { name: /^Effort: / });
const rows = () =>
  screen.getAllByRole('menuitemradio').map((r) => ({
    text: (r.textContent ?? '').trim(),
    checked: r.getAttribute('aria-checked'),
  }));

describe('the pills · a one-model list', () => {
  it('renders no model control and offers that model\'s levels', async () => {
    modelsAnswer = json(200, { default: 'techsara-35b', models: [CONTRACT_MODELS.models[0]] });
    render(<Controls />);
    // The list arrived: the effort pill now uses the server's words.
    await screen.findByRole('button', { name: 'Effort: Instant' });
    expect(modelPill()).toBeNull();
    expect(compactPill()).toBeNull();
    // One pill at every width: nothing hides it on a phone.
    expect(wrapperOf(effortPill()).className).not.toContain('max-sm:hidden');
    fireEvent.click(effortPill());
    expect(rows().map((r) => r.text)).toEqual([
      'InstantAnswers right away',
      'ThinkingThinks before answering',
      'MaxLongest thinking, checks its work',
    ]);
  });
});

describe('the pills · the endpoint fails', () => {
  it.each([
    ['a 500', json(500, { message: 'boom' })],
    ['a 404 (older orchestrator)', json(404, { detail: 'Not Found' })],
    ['a network failure', async () => Promise.reject(new TypeError('fetch failed'))],
    ['an unusable body', json(200, { models: 'nope' })],
  ])('after %s the composer is today\'s: no model pill, Fast / Think / Max', async (_name, answer) => {
    modelsAnswer = answer as ModelsAnswer;
    render(<Controls />);
    await waitFor(() => expect(modelsCalls).toBe(1));
    await act(async () => undefined);
    expect(modelPill()).toBeNull();
    expect(compactPill()).toBeNull();
    expect(screen.getByRole('button', { name: 'Effort: Fast' })).toBeTruthy();
    fireEvent.click(effortPill());
    expect(rows().map((r) => r.text.split(' ')[0])).toEqual(['FastAnswers', 'ThinkThinks', 'MaxUnbounded']);
  });
});

describe('the pills · a two-model list', () => {
  it('lists both models with their descriptions and ticks the current one', async () => {
    render(<Controls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model: TechSara 3.6' }));
    expect(screen.getByRole('menu', { name: 'Model' })).toBeTruthy();
    expect(rows()).toEqual([
      { text: 'TechSara 3.6Fastest. 1M context.', checked: 'true' },
      { text: 'TechSara 4Newest model. Adjustable thinking.', checked: 'false' },
    ]);
  });

  it('choosing the second model swaps the effort options for its four levels', async () => {
    const seen: ChatPrefs[] = [];
    render(<Controls onChange={(p) => seen.push(p)} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model: TechSara 3.6' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /TechSara 4/ }));

    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'Model: TechSara 4' })).toBeTruthy();
    // Instant on the first model stays Instant on the second.
    fireEvent.click(screen.getByRole('button', { name: 'Effort: Instant' }));
    expect(rows()).toEqual([
      { text: 'InstantAnswers right away', checked: 'true' },
      { text: 'LowA little thinking', checked: 'false' },
      { text: 'HighFor most tasks', checked: 'false' },
      { text: 'Extra highFor hard problems', checked: 'false' },
    ]);
    fireEvent.click(screen.getByRole('menuitemradio', { name: /High/ }));
    expect(screen.getByRole('button', { name: 'Effort: High' })).toBeTruthy();
    expect(seen[seen.length - 1]).toMatchObject({
      answerModel: 'techsara4-35b',
      reasoningEffort: 'high',
      effort: 'think',
    });
  });

  it('the effort glyph has one stop per thinking level, filled to the choice', async () => {
    render(<Controls />);
    await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    const stops = () => effortPill().querySelector('.effort-stops') as HTMLElement;
    // Three levels on the first model: two thinking stops, none filled at Instant.
    expect(stops().querySelectorAll('.effort-stops__bar')).toHaveLength(2);
    expect(stops().querySelectorAll('[data-on="true"]')).toHaveLength(0);
    fireEvent.click(effortPill());
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^Max/ }));
    expect(stops().querySelectorAll('[data-on="true"]')).toHaveLength(2);
    // Decorative: the level's name is the accessible text.
    expect(stops().getAttribute('aria-hidden')).toBe('true');
  });
});

describe('the pills · the phone form (one pill, two groups)', () => {
  it('two pills from `sm` up, one combined pill below it', async () => {
    render(<Controls />);
    const model = await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    const compact = screen.getByRole('button', { name: 'Model and effort: TechSara 3.6, Instant' });
    // Measured at 375 px: two pills + dictation + Send wrapped the row the
    // moment the list arrived. CSS picks the form, so both are in the markup.
    expect(wrapperOf(model).className).toContain('max-sm:hidden');
    expect(wrapperOf(effortPill()).className).toContain('max-sm:hidden');
    expect(wrapperOf(compact).className).toContain('sm:hidden');
    expect(wrapperOf(compact).className).not.toContain('max-sm:hidden');
  });

  it('lists the models and the levels as two labelled groups', async () => {
    render(<Controls />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model and effort: / }));
    const menu = screen.getByRole('menu', { name: 'Model and effort' });
    const groups = Array.from(menu.querySelectorAll('[role="group"]'));
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Model', 'Effort']);
    expect(groups[0].querySelectorAll('[role="menuitemradio"]')).toHaveLength(2);
    expect(groups[1].querySelectorAll('[role="menuitemradio"]')).toHaveLength(3);
  });

  it('choosing a model keeps the menu open on the new levels; choosing a level closes it', async () => {
    const seen: ChatPrefs[] = [];
    render(<Controls onChange={(p) => seen.push(p)} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Model and effort: / }));
    const four = screen.getByRole('menuitemradio', { name: /TechSara 4/ });
    fireEvent.click(four);
    expect(screen.getByRole('menu', { name: 'Model and effort' })).toBeTruthy();
    const effortGroup = screen.getByRole('group', { name: 'Effort' });
    expect(
      Array.from(effortGroup.querySelectorAll('[role="menuitemradio"]')).map(
        (r) => r.querySelector('.text-sm')?.textContent,
      ),
    ).toEqual(['Instant', 'Low', 'High', 'Extra high']);
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^High/ }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'Model and effort: TechSara 4, High' })).toBeTruthy();
    expect(seen[seen.length - 1]).toMatchObject({
      answerModel: 'techsara4-35b',
      reasoningEffort: 'high',
    });
  });

  it('the arrows run through both groups', async () => {
    const user = userEvent.setup();
    render(<Controls />);
    const pill = await screen.findByRole('button', { name: /^Model and effort: / });
    pill.focus();
    await user.keyboard('{Enter}');
    const items = screen.getAllByRole('menuitemradio');
    expect(items).toHaveLength(5);
    expect(document.activeElement).toBe(items[0]);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(document.activeElement).toBe(items[2]); // first level, past the models
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(items[1]);
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(pill);
  });
});

describe('the pills · keyboard', () => {
  it('Enter opens on the current row, arrows move, Enter chooses and focus returns', async () => {
    const user = userEvent.setup();
    render(<Controls />);
    const trigger = await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const items = screen.getAllByRole('menuitemradio');
    expect(document.activeElement).toBe(items[0]);

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(items[1]);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(items[0]); // wraps
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(items[1]);

    await user.keyboard('{Enter}');
    expect(screen.queryByRole('menu')).toBeNull();
    const chosen = screen.getByRole('button', { name: 'Model: TechSara 4' });
    expect(document.activeElement).toBe(chosen);
  });

  it('Space opens too, and ArrowUp on the pill opens it', async () => {
    const user = userEvent.setup();
    render(<Controls />);
    await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    effortPill().focus();
    await user.keyboard(' ');
    expect(screen.getByRole('menu', { name: 'Effort' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('menu', { name: 'Effort' })).toBeTruthy();
  });

  it('Escape closes, gives focus back, and does not reach the window (stop-generating)', async () => {
    const user = userEvent.setup();
    const windowEscape = vi.fn();
    window.addEventListener('keydown', windowEscape);
    render(<Controls />);
    const trigger = await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    await user.click(trigger);
    expect(screen.getByRole('menu', { name: 'Model' })).toBeTruthy();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(windowEscape).not.toHaveBeenCalled();
    window.removeEventListener('keydown', windowEscape);
  });

  it('Tab closes the menu and lets focus leave', async () => {
    const user = userEvent.setup();
    render(<Controls />);
    const trigger = await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    await user.click(trigger);
    await user.tab();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
    expect(document.activeElement?.getAttribute('role')).not.toBe('menuitemradio');
  });

  it('a pointer outside closes it', async () => {
    render(<Controls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model: TechSara 3.6' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('under prefers-reduced-motion a closed menu leaves the DOM at once', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    render(<Controls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model: TechSara 3.6' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /TechSara 4/ }));
    // Not merely hidden: gone.
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('with motion, the leaving menu is hidden and inert from the first frame', async () => {
    render(<Controls />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model: TechSara 3.6' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /TechSara 4/ }));
    const leaving = document.querySelector('[role="menu"]');
    expect(leaving?.getAttribute('aria-hidden')).toBe('true');
    expect(leaving?.hasAttribute('inert')).toBe(true);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  });
});

/* ---------------------------------------------- the real app on the wire */

const renderApp = () =>
  render(
    <Providers>
      <ChatApp />
    </Providers>,
  );

const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;

async function ask(text: string) {
  const before = chatBodies.length;
  await waitFor(() => expect(box().disabled).toBe(false));
  await act(async () => {
    fireEvent.change(box(), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await new Promise((r) => setTimeout(r, 0));
  });
  await waitFor(() => expect(chatBodies.length).toBeGreaterThan(before));
  return chatBodies[chatBodies.length - 1];
}

async function choose(pill: RegExp | string, row: RegExp) {
  const trigger = await screen.findByRole('button', { name: pill });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitemradio', { name: row }));
}

function storedPrefs(): Record<string, Record<string, unknown>> {
  return JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}');
}

describe('the app · what a turn SENDS', () => {
  it('the first model: `effort` exactly as today, and no new field', async () => {
    renderApp();
    await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    const body = await ask('hello');
    expect(body.effort).toBe('fast');
    expect('answer_model' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);
  });

  it('the second model at High: answer_model + reasoning_effort, and a valid effort', async () => {
    renderApp();
    await choose('Model: TechSara 3.6', /TechSara 4/);
    await choose('Effort: Instant', /^High/);
    const body = await ask('hello');
    expect(body).toMatchObject({
      answer_model: 'techsara4-35b',
      reasoning_effort: 'high',
      effort: 'think',
    });
  });

  it('the answer says which model wrote it, from meta.answer_model', async () => {
    renderApp();
    await choose('Model: TechSara 3.6', /TechSara 4/);
    await ask('hello');
    const label = await screen.findByTestId('answer-model');
    expect(label.textContent).toBe('Answered by TechSara 4');
    expect(label.getAttribute('title')).toBe('Answered by TechSara 4 (Instant)');
  });

  it('a one-model list: no model pill, today\'s request, no answer label', async () => {
    modelsAnswer = json(200, { default: 'techsara-35b', models: [CONTRACT_MODELS.models[0]] });
    renderApp();
    await screen.findByRole('button', { name: 'Effort: Instant' });
    expect(modelPill()).toBeNull();
    const body = await ask('hello');
    expect(body.effort).toBe('fast');
    expect('answer_model' in body).toBe(false);
    await screen.findByText('Hello there.');
    expect(screen.queryByTestId('answer-model')).toBeNull();
  });

  it('the endpoint failing: today\'s composer and today\'s request', async () => {
    modelsAnswer = json(502, { message: 'The orchestrator is unreachable.' });
    renderApp();
    await waitFor(() => expect(modelsCalls).toBe(1));
    expect(modelPill()).toBeNull();
    expect(screen.getByRole('button', { name: 'Effort: Fast' })).toBeTruthy();
    const body = await ask('hello');
    expect(body.effort).toBe('fast');
    expect('answer_model' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);
  });

  it('the list is asked for once, however much the composer re-renders', async () => {
    renderApp();
    await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    await ask('one');
    await ask('two');
    expect(modelsCalls).toBe(1);
  });
});

describe('the app · the choice persists per browser, like effort', () => {
  it('a conversation reopens on the model and level it was left on', async () => {
    renderApp();
    await choose('Model: TechSara 3.6', /TechSara 4/);
    await choose('Effort: Instant', /^Extra high/);
    await ask('hello');
    expect(storedPrefs()['conv-1']).toMatchObject({
      answerModel: 'techsara4-35b',
      reasoningEffort: 'xhigh',
      effort: 'think',
    });

    cleanup();
    window.history.replaceState(null, '', '/?c=conv-1');
    renderApp();
    await screen.findByRole('button', { name: 'Model: TechSara 4' });
    expect(screen.getByRole('button', { name: 'Effort: Extra high' })).toBeTruthy();
    const body = await ask('again');
    expect(body).toMatchObject({ answer_model: 'techsara4-35b', reasoning_effort: 'xhigh' });
  });

  it('a stored model the list no longer has falls back to the default', async () => {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        'conv-1': { ...DEFAULT_PREFS, answerModel: 'retired-model', reasoningEffort: 'high' },
      }),
    );
    window.history.replaceState(null, '', '/?c=conv-1');
    renderApp();
    await screen.findByRole('button', { name: 'Model: TechSara 3.6' });
    expect(screen.getByRole('button', { name: 'Effort: Instant' })).toBeTruthy();
    const body = await ask('hello');
    expect(body.effort).toBe('fast');
    expect('answer_model' in body).toBe(false);
  });

  it('a stored second-model choice sends today\'s request while the list is unavailable', async () => {
    modelsAnswer = json(500, {});
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        'conv-1': { ...DEFAULT_PREFS, effort: 'think', answerModel: 'techsara4-35b', reasoningEffort: 'high' },
      }),
    );
    window.history.replaceState(null, '', '/?c=conv-1');
    renderApp();
    await waitFor(() => expect(modelsCalls).toBe(1));
    // The picker shows what will be sent: the default model, at Think.
    expect(modelPill()).toBeNull();
    expect(screen.getByRole('button', { name: 'Effort: Think' })).toBeTruthy();
    const body = await ask('hello');
    expect(body.effort).toBe('think');
    expect('answer_model' in body).toBe(false);
  });
});
