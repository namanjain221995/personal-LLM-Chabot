// @vitest-environment jsdom
/**
 * Option B (owner decision 2026-12-02): a dataset next to documents and photos.
 *
 * Until now a dataset "stood alone": picking one removed every other chip, and
 * picking a document or photo afterwards removed the dataset, because the
 * server answers each turn with ONE engine. Option B keeps that one engine —
 * the document (or vision) engine answers a mixed turn — and has the server
 * also read THIS turn's dataset, by reference, as tables. So the browser has
 * to (1) let the kinds coexist, (2) upload the dataset exactly as a
 * dataset-only send does, (3) send its upload id as `dataset_uploads` on a
 * mixed turn only, and (4) keep every positional index (meta.attachments, the
 * file space, the message cards) pointing at the right file.
 *
 * Every file here is made up. The assertions are on the REAL /api/chat body
 * posted by the real ChatApp through the real startStream, with only the
 * network stubbed (tests/_wireHarness).
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANSWER,
  attach,
  chatBodies,
  editTo,
  lastBody,
  mockHistory,
  pdf,
  png,
  regenerateLast,
  renderApp,
  resetHarnessState,
  send,
  stubEnv,
  userTurns,
  waitForAnswers,
} from './_wireHarness';
import {
  clearAttachments,
  readInternalAttachment,
  rememberAttachmentFiles,
  resendOptionsFor,
  resolveAttachment,
} from '@/lib/attachments';
import {
  forwardableDatasetUploads,
  toOrchestratorChatRequest,
  type ChatRequestBody,
} from '@/lib/orchestrator';
import type { ChatMessage } from '@/lib/types';

mockHistory();
const { ChatApp } = await import('@/components/ChatApp');
const { Providers } = await import('@/components/Providers');
const { MessageRow } = await import('@/components/MessageRow');

/* ------------------------------------------------------------- made-up files */

const csv = (name = 'made-up-sales.csv') =>
  new File(['region,amount\nNorth,10\nSouth,20\n'], name, { type: 'text/csv' });
const xlsx = (name = 'made-up-ledger.xlsx') =>
  new File(['PK\u0003\u0004 not a real workbook'], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
/** A document past the composer's 25 MB inline limit, without 25 MB of bytes. */
const bigPdf = (name = 'made-up-invoice.pdf') => {
  const file = pdf(name);
  Object.defineProperty(file, 'size', { value: 30 * 1024 * 1024 });
  return file;
};

/* ------------------------------------------- the network, with upload purposes */

type UploadSeen = { name: string; upload_id: string; purpose: string | null };
let seenUploads: UploadSeen[] = [];
/** Names whose /api/upload fails. */
let failingUploads = new Set<string>();
/** The next N /api/chat posts fail at the network level (Infinity: until reset). */
let chatNetworkFailures = 0;

function sseBody(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      const enc = new TextEncoder();
      c.enqueue(enc.encode(`event: token\ndata: ${JSON.stringify({ text })}\n\n`));
      c.enqueue(enc.encode('event: done\ndata: {}\n\n'));
      c.close();
    },
  });
}

/** stubEnv's fetch, plus the upload purpose and a per-file failure switch. */
function stubNetwork() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith('/api/chat')) {
        if (chatNetworkFailures > 0) {
          chatNetworkFailures -= 1;
          throw new TypeError('Failed to fetch');
        }
        chatBodies.push(JSON.parse(String(init?.body)) as ChatRequestBody);
        return { ok: true, status: 200, body: sseBody(ANSWER) };
      }
      if (u === '/api/upload') {
        const form = init?.body as FormData;
        const file = form.get('file');
        const name = file instanceof File ? file.name : 'unknown';
        const purpose = form.get('purpose');
        if (failingUploads.has(name)) {
          return {
            ok: false,
            status: 500,
            json: async () => ({ detail: 'upload failed' }),
          };
        }
        const upload_id = `${'0'.repeat(31)}${(seenUploads.length + 1).toString(16)}`;
        seenUploads.push({
          name,
          upload_id,
          purpose: typeof purpose === 'string' ? purpose : null,
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ upload_id, filename: name, files: 1 }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }),
  );
}

const chipNames = () =>
  Array.from(document.querySelectorAll('button[aria-label^="Remove attachment "]')).map(
    (b) => (b.getAttribute('aria-label') ?? '').replace('Remove attachment ', ''),
  );

const idOf = (name: string) => seenUploads.find((u) => u.name === name)?.upload_id;

/** Press Send and wait until the turn has settled one way or the other. */
async function pressSend(text: string) {
  await act(async () => {
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: text },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  });
}

function makeDataTransfer(files: File[]): DataTransfer {
  return {
    types: ['Files'],
    files,
    items: files.map((file) => ({
      kind: 'file' as const,
      type: file.type,
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ isFile: true, isDirectory: false }),
    })),
    dropEffect: 'none',
    effectAllowed: 'all',
    getData: () => '',
  } as unknown as DataTransfer;
}

beforeEach(() => {
  resetHarnessState();
  seenUploads = [];
  failingUploads = new Set();
  chatNetworkFailures = 0;
  stubEnv();
  stubNetwork();
  clearAttachments();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/* ================================================================ 1. composer */

describe('MIXED-1 · the composer lets a dataset sit next to documents and photos', () => {
  beforeEach(() => {
    renderApp(ChatApp, Providers);
  });

  it('CSV then PDF: both chips, in pick order', async () => {
    await attach([csv()]);
    await attach([pdf('made-up-report.pdf')]);
    expect(chipNames()).toEqual(['made-up-sales.csv', 'made-up-report.pdf']);
  });

  it('PDF then CSV: both chips, in pick order', async () => {
    await attach([pdf('made-up-report.pdf')]);
    await attach([csv()]);
    expect(chipNames()).toEqual(['made-up-report.pdf', 'made-up-sales.csv']);
  });

  it('XLSX and a photo: both chips', async () => {
    await attach([xlsx(), png('made-up-chart.png')]);
    expect(chipNames().sort()).toEqual(['made-up-chart.png', 'made-up-ledger.xlsx']);
  });

  it('a drag-and-drop of a CSV and a PDF together keeps both', async () => {
    const zone = document.querySelector('[data-file-drop-zone]') as HTMLElement;
    const dt = makeDataTransfer([csv(), pdf('made-up-report.pdf')]);
    const ev = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dt });
    act(() => {
      zone.dispatchEvent(ev);
    });
    await waitFor(() => expect(chipNames()).toHaveLength(2));
    expect(chipNames()).toEqual(['made-up-sales.csv', 'made-up-report.pdf']);
  });

  it('a second CSV replaces the first CSV only — never the documents or photos', async () => {
    await attach([pdf('made-up-report.pdf')]);
    await attach([csv('made-up-first.csv')]);
    await attach([png('made-up-chart.png')]);
    await attach([csv('made-up-second.csv')]);
    expect(chipNames()).toEqual([
      'made-up-report.pdf',
      'made-up-chart.png',
      'made-up-second.csv',
    ]);
  });
});

/* ===================================================================== 2-5. send */

describe('MIXED-2..5 · sending a mixed turn', () => {
  beforeEach(() => {
    renderApp(ChatApp, Providers);
  });

  it('MIXED-2 · large PDF + XLSX: two uploads, both references, aligned indexes', async () => {
    await attach([bigPdf(), xlsx()]);
    await send('Compare the invoice with the ledger.');

    // Two uploads, one per rail: the document says purpose=document, the
    // dataset takes its own unchanged rail (no purpose field = dataset).
    expect(seenUploads.map((u) => [u.name, u.purpose]).sort()).toEqual([
      ['made-up-invoice.pdf', 'document'],
      ['made-up-ledger.xlsx', null],
    ]);
    const body = lastBody();
    expect(body.pdf_uploads).toEqual([
      { upload_id: idOf('made-up-invoice.pdf'), name: 'made-up-invoice.pdf' },
    ]);
    expect(body.dataset_uploads).toEqual([
      { upload_id: idOf('made-up-ledger.xlsx'), name: 'made-up-ledger.xlsx' },
    ]);
    // The proxy hint still goes to the proxy.
    expect(body.dataset).toBe(true);
    expect(body.pdf ?? null).toBeNull();

    // meta.attachments = [pdf, dataset], both linked to their own ids.
    const atts = userTurns()[0].meta?.attachments ?? [];
    expect(atts.map((a) => [a.kind, a.name, a.id, a.upload_state])).toEqual([
      ['pdf', 'made-up-invoice.pdf', idOf('made-up-invoice.pdf'), 'uploaded'],
      ['dataset', 'made-up-ledger.xlsx', idOf('made-up-ledger.xlsx'), 'uploaded'],
    ]);
    // The file space follows meta.attachments index for index.
    const id = userTurns()[0].id;
    expect(resolveAttachment(id, 0, { name: 'x' }).name).toBe('made-up-invoice.pdf');
    expect(resolveAttachment(id, 1, { name: 'x' }).name).toBe('made-up-ledger.xlsx');
  });

  it('MIXED-3 · a small inline PDF + CSV: the PDF is uploaded, never dropped', async () => {
    await attach([pdf('made-up-small.pdf'), csv()]);
    await send('What does the note say about these rows?');

    const body = lastBody();
    expect(body.pdf ?? null).toBeNull();
    expect(body.pdf_uploads).toEqual([
      { upload_id: idOf('made-up-small.pdf'), name: 'made-up-small.pdf' },
    ]);
    expect(body.dataset_uploads).toEqual([
      { upload_id: idOf('made-up-sales.csv'), name: 'made-up-sales.csv' },
    ]);
  });

  it('MIXED-4 · a photo + CSV: the photo travels, the dataset is named, no documents', async () => {
    await attach([png('made-up-chart.png'), csv()]);
    await send('Does the chart match the table?');

    const body = lastBody();
    expect(body.image).toBeTruthy();
    expect(body.image_ids).toHaveLength(1);
    expect(body.dataset_uploads).toEqual([
      { upload_id: idOf('made-up-sales.csv'), name: 'made-up-sales.csv' },
    ]);
    expect(body.dataset).toBe(true);
    expect(body.pdf_uploads ?? null).toBeNull();
    expect(body.pdf ?? null).toBeNull();
    expect(seenUploads.map((u) => u.name)).toEqual(['made-up-sales.csv']);
  });

  it('MIXED-5 · the dataset upload fails: nothing is sent, and the turn names the dataset', async () => {
    failingUploads.add('made-up-ledger.xlsx');
    await attach([bigPdf(), xlsx()]);
    await pressSend('Compare the invoice with the ledger.');

    await waitFor(() =>
      expect(userTurns()[0]?.meta?.intent?.state).toBe('unsent'),
    );
    // The document landed; its result alone does not start a stream.
    expect(seenUploads.map((u) => u.name)).toEqual(['made-up-invoice.pdf']);
    expect(chatBodies).toHaveLength(0);
    const turn = userTurns()[0];
    expect((turn.meta?.intent as { reason?: string } | undefined)?.reason).toBe(
      'made-up-ledger.xlsx could not be uploaded, so nothing was sent.',
    );
    const atts = turn.meta?.attachments ?? [];
    expect(atts.map((a) => [a.kind, Boolean(a.id), a.upload_state])).toEqual([
      ['pdf', true, 'uploaded'],
      ['dataset', false, 'interrupted'],
    ]);
  });

  it('a dataset-only send keeps its exact body: no dataset_uploads, no new key', async () => {
    await attach([csv()]);
    await send('Summarize this.');
    const body = lastBody();
    expect(body.dataset).toBe(true);
    expect('dataset_uploads' in body).toBe(false);
    expect('pdf_uploads' in body).toBe(false);
    expect('image' in body).toBe(false);
    expect(userTurns()[0].meta?.attachments).toHaveLength(1);
  });
});

/* ======================================================== 6. the proxy mapping */

describe('MIXED-6 · toOrchestratorChatRequest forwards dataset_uploads, validated', () => {
  const ID_A = 'a'.repeat(32);
  const ID_B = '0123456789abcdef0123456789abcdef';
  const ID_C = 'c'.repeat(32);
  const ID_D = 'd'.repeat(32);
  const base: ChatRequestBody = {
    messages: [{ role: 'user', content: 'Compare them.' }],
    current_text: 'Compare them.',
    session_id: 'conv-1',
    conversation_id: 'conv-1',
    pdf_uploads: [{ upload_id: ID_A, name: 'made-up.pdf' }],
    dataset: true,
  };

  it('forwards a valid entry, and never forwards the proxy-only `dataset`', () => {
    const out = toOrchestratorChatRequest({
      ...base,
      dataset_uploads: [{ upload_id: ID_B, name: 'made-up.xlsx' }],
    });
    expect(out?.dataset_uploads).toEqual([{ upload_id: ID_B, name: 'made-up.xlsx' }]);
    expect(out && 'dataset' in out).toBe(false);
    // The document still picks the prompt for a wordless mixed turn.
    expect(
      toOrchestratorChatRequest({
        ...base,
        messages: [],
        current_text: '',
        dataset_uploads: [{ upload_id: ID_B, name: 'made-up.xlsx' }],
      })?.message,
    ).toBe('Read this document and summarize the key points.');
  });

  it('drops malformed entries, keeps at most 3, clips names, drops the key when empty', () => {
    const out = toOrchestratorChatRequest({
      ...base,
      dataset_uploads: [
        { upload_id: 'NOT-HEX', name: 'bad.csv' },
        { upload_id: ID_B.toUpperCase(), name: 'upper.csv' },
        { upload_id: ID_B, name: 'n'.repeat(400) },
        null as unknown as { upload_id: string; name: string },
        { upload_id: ID_C } as unknown as { upload_id: string; name: string },
        { upload_id: ID_D, name: 42 } as unknown as { upload_id: string; name: string },
        { upload_id: ID_A, name: 'third.csv' },
        { upload_id: ID_D, name: 'fourth.csv' },
      ],
    });
    expect(out?.dataset_uploads).toEqual([
      { upload_id: ID_B, name: 'n'.repeat(255) },
      { upload_id: ID_C, name: '' },
      { upload_id: ID_A, name: 'third.csv' },
    ]);
    const empty = toOrchestratorChatRequest({
      ...base,
      dataset_uploads: [{ upload_id: 'nope', name: 'x.csv' }],
    });
    expect(empty && 'dataset_uploads' in empty).toBe(false);
    expect(forwardableDatasetUploads([])).toBeNull();
    expect(forwardableDatasetUploads('x')).toBeNull();
  });

  it('leaves the key absent when it is not given', () => {
    const out = toOrchestratorChatRequest(base);
    expect(out && 'dataset_uploads' in out).toBe(false);
  });
});

/* ============================================================ 7. the resolver */

describe('MIXED-7 · resendOptionsFor names a mixed turn’s dataset', () => {
  beforeEach(clearAttachments);

  it('a mixed turn re-sends its dataset by reference', () => {
    const out = resendOptionsFor({
      id: 'r1',
      pdfName: 'made-up.pdf',
      meta: {
        attachments: [
          { name: 'made-up.pdf', kind: 'pdf', id: 'p'.repeat(32) },
          { name: 'made-up.xlsx', kind: 'dataset', id: 'e'.repeat(32) },
        ],
      },
    });
    expect(out.datasetUploads).toEqual([{ upload_id: 'e'.repeat(32), name: 'made-up.xlsx' }]);
    expect(out.pdfUploads).toEqual([{ upload_id: 'p'.repeat(32), name: 'made-up.pdf' }]);
    expect(out.dataset).toBe(true);
    expect(out.missing).toBe(false);
  });

  it('a photo + dataset turn is mixed too', () => {
    const out = resendOptionsFor({
      id: 'r2',
      imageDataUrl: 'data:image/png;base64,QUJD',
      pdfName: 'made-up.csv',
      meta: { attachments: [{ name: 'made-up.csv', kind: 'dataset', id: 'e'.repeat(32) }] },
    });
    expect(out.datasetUploads).toEqual([{ upload_id: 'e'.repeat(32), name: 'made-up.csv' }]);
    expect(out.images).toEqual(['QUJD']);
  });

  it('a mixed turn whose dataset never got an id is missing, by name', () => {
    const out = resendOptionsFor({
      id: 'r3',
      pdfName: 'made-up.pdf',
      meta: {
        attachments: [
          { name: 'made-up.pdf', kind: 'pdf', id: 'p'.repeat(32) },
          { name: 'made-up.xlsx', kind: 'dataset' },
        ],
      },
    });
    expect(out.missing).toBe(true);
    expect(out.missingNames).toEqual(['made-up.xlsx']);
    expect(out.datasetUploads).toBeNull();
  });

  it('a dataset-only turn is unchanged: no datasetUploads, never missing', () => {
    for (const id of ['e'.repeat(32), undefined]) {
      const out = resendOptionsFor({
        id: 'r4',
        pdfName: 'made-up.csv',
        meta: { attachments: [{ name: 'made-up.csv', kind: 'dataset', id }] },
      });
      expect(out.datasetUploads).toBeNull();
      expect(out.missing).toBe(false);
      expect(out.dataset).toBe(true);
    }
  });
});

/* ======================================== 8. regenerate, edit and retry */

describe('MIXED-8 · every resend of a mixed turn carries dataset_uploads', () => {
  beforeEach(() => {
    renderApp(ChatApp, Providers);
  });

  async function sendMixed() {
    await attach([bigPdf(), xlsx()]);
    await send('Compare the invoice with the ledger.');
    const first = lastBody();
    expect(first.dataset_uploads).toHaveLength(1);
    return first;
  }

  it('regenerate', async () => {
    const first = await sendMixed();
    await regenerateLast();
    await waitFor(() => expect(chatBodies.length).toBe(2));
    expect(lastBody().dataset_uploads).toEqual(first.dataset_uploads);
    expect(lastBody().pdf_uploads).toEqual(first.pdf_uploads);
    expect(lastBody().dataset).toBe(true);
  });

  it('regenerate after a reload (no bytes in this tab)', async () => {
    const first = await sendMixed();
    clearAttachments();
    await regenerateLast();
    await waitFor(() => expect(chatBodies.length).toBe(2));
    expect(lastBody().dataset_uploads).toEqual(first.dataset_uploads);
  });

  it('edit', async () => {
    const first = await sendMixed();
    await editTo('Only the totals, please.');
    await waitFor(() => expect(chatBodies.length).toBe(2));
    expect(lastBody().dataset_uploads).toEqual(first.dataset_uploads);
    expect(lastBody().pdf_uploads).toEqual(first.pdf_uploads);
  });

  it('retry after the request never arrived', async () => {
    // The service stays unreachable (the stream's own quiet retry included)
    // until the error page offers Retry; then it is back.
    chatNetworkFailures = Number.POSITIVE_INFINITY;
    await attach([bigPdf(), xlsx()]);
    await pressSend('Compare the invoice with the ledger.');
    const retry = await screen.findByRole('button', { name: 'Retry' }, { timeout: 4000 });
    chatNetworkFailures = 0;
    expect(chatBodies).toHaveLength(0);
    await act(async () => {
      fireEvent.click(retry);
    });
    await waitFor(() => expect(chatBodies.length).toBe(1));
    expect(lastBody().dataset_uploads).toEqual([
      { upload_id: idOf('made-up-ledger.xlsx'), name: 'made-up-ledger.xlsx' },
    ]);
    expect(lastBody().pdf_uploads).toEqual([
      { upload_id: idOf('made-up-invoice.pdf'), name: 'made-up-invoice.pdf' },
    ]);
    await waitForAnswers(1);
  });
});

/* ============================================================ 9. message cards */

describe('MIXED-9 · a [pdf, dataset] turn shows two cards, each at its real index', () => {
  const turn: ChatMessage = {
    id: 'mixed-turn-1',
    role: 'user',
    content: 'Compare them.',
    pdfName: 'made-up-invoice.pdf',
    createdAt: 0,
    meta: {
      route: 'chat',
      attachments: [
        { name: 'made-up-invoice.pdf', kind: 'pdf', id: 'p'.repeat(32) },
        { name: 'made-up-ledger.csv', kind: 'dataset', id: 'e'.repeat(32) },
      ],
    },
  } as ChatMessage;

  afterEach(() => {
    clearAttachments();
  });

  it('two cards; reuse and preview each get their own index', async () => {
    rememberAttachmentFiles(turn.id, [
      { name: 'made-up-invoice.pdf', mime: 'application/pdf', blob: pdf('made-up-invoice.pdf') },
      { name: 'made-up-ledger.csv', mime: 'text/csv', blob: csv('made-up-ledger.csv') },
    ]);
    const onReuseAttachment = vi.fn();
    render(
      <MessageRow
        message={turn}
        isLast={false}
        onRegenerate={vi.fn()}
        onRetry={vi.fn()}
        conversationId="conv-1"
        onReuseAttachment={onReuseAttachment}
      />,
    );

    const pdfCard = screen.getByRole('button', { name: 'made-up-invoice.pdf — preview' });
    const dataCard = screen.getByRole('button', { name: 'made-up-ledger.csv — preview' });
    expect(screen.getByText('CSV')).toBeTruthy();

    // Reuse: the drag names the card's own index in meta.attachments.
    const indexOnDrag = (card: HTMLElement) => {
      const store: Record<string, string> = {};
      const dt = {
        types: [] as string[],
        setData: (k: string, v: string) => {
          store[k] = v;
        },
        getData: (k: string) => store[k] ?? '',
        effectAllowed: 'none',
      } as unknown as DataTransfer;
      fireEvent.dragStart(card, { dataTransfer: dt });
      (dt as unknown as { types: string[] }).types = Object.keys(store);
      return readInternalAttachment(dt)?.index;
    };
    expect(indexOnDrag(pdfCard)).toBe(0);
    expect(indexOnDrag(dataCard)).toBe(1);

    // Preview: opening the dataset card opens the dataset's own bytes.
    await act(async () => {
      fireEvent.click(dataCard);
    });
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('made-up-ledger.csv');
    expect(dialog.textContent).not.toContain('made-up-invoice.pdf');
  });

  it('a dataset-only turn keeps its single chip', () => {
    render(
      <MessageRow
        message={{
          ...turn,
          pdfName: 'made-up-ledger.csv',
          meta: { route: 'chat', attachments: [turn.meta!.attachments![1]] },
        } as ChatMessage}
        isLast={false}
        onRegenerate={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.getAllByRole('button', { name: /— preview$/ })).toHaveLength(1);
  });
});
