// @vitest-environment jsdom
/**
 * QA seams for option B (a dataset next to documents and photos, 2026-12-02).
 *
 * The builder's file (mixed-dataset-documents.test.tsx) covers the main
 * paths. This file goes after the edges it left open: a dataset next to a
 * VIDEO (positional file space with a hole), all three kinds at once, a
 * document upload failing next to a dataset that landed, wordless mixed
 * sends at the proxy, two datasets picked in one go, removing the dataset
 * chip, right-to-left / unicode file names, and the resend rules for turns
 * that are NOT mixed. Every file and value is made up.
 */

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANSWER,
  attach,
  chatBodies,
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
} from './_wireHarness';
import { clearAttachments, resendOptionsFor, resolveAttachment } from '@/lib/attachments';
import {
  DATASET_ONLY_PROMPT,
  IMAGE_ONLY_PROMPT,
  forwardableDatasetUploads,
  toOrchestratorChatRequest,
  type ChatRequestBody,
} from '@/lib/orchestrator';

mockHistory();
const { ChatApp } = await import('@/components/ChatApp');
const { Providers } = await import('@/components/Providers');

const csv = (name = 'qa-made-up.csv') =>
  new File(['k,v\na,1\n'], name, { type: 'text/csv' });
const xlsx = (name = 'qa-made-up.xlsx') =>
  new File(['PK\u0003\u0004 qa'], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
const mp4 = (name = 'qa-made-up.mp4') => new File(['\u0000\u0000\u0000\u0018ftyp'], name, { type: 'video/mp4' });

type UploadSeen = { name: string; upload_id: string; purpose: string | null };
let seenUploads: UploadSeen[] = [];
let failingUploads = new Set<string>();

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

function stubNetwork() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith('/api/chat')) {
        chatBodies.push(JSON.parse(String(init?.body)) as ChatRequestBody);
        return { ok: true, status: 200, body: sseBody(ANSWER) };
      }
      if (u === '/api/upload') {
        const form = init?.body as FormData;
        const file = form.get('file');
        const name = file instanceof File ? file.name : 'unknown';
        const purpose = form.get('purpose');
        if (failingUploads.has(name)) {
          return { ok: false, status: 500, json: async () => ({ detail: 'upload failed' }) };
        }
        const upload_id = `${'0'.repeat(30)}${(seenUploads.length + 1).toString(16).padStart(2, '0')}`;
        seenUploads.push({ name, upload_id, purpose: typeof purpose === 'string' ? purpose : null });
        return { ok: true, status: 200, json: async () => ({ upload_id, filename: name, files: 1 }) };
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

async function pressSend(text: string) {
  await act(async () => {
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  });
}

beforeEach(() => {
  resetHarnessState();
  seenUploads = [];
  failingUploads = new Set();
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

describe('QA-MIX · composer seams', () => {
  beforeEach(() => {
    renderApp(ChatApp, Providers);
  });

  it('two datasets picked in ONE go keep exactly one dataset chip, next to the PDF', async () => {
    await attach([pdf('qa-report.pdf')]);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [csv('qa-one.csv'), csv('qa-two.csv')] } });
    });
    await waitFor(() => expect(chipNames()).toHaveLength(2));
    const names = chipNames();
    expect(names[0]).toBe('qa-report.pdf');
    expect(names.filter((n) => n.endsWith('.csv'))).toHaveLength(1);
  });

  it('PDF + photo + XLSX all stay, and removing the dataset chip leaves the other two', async () => {
    await attach([pdf('qa-report.pdf'), png('qa-chart.png'), xlsx()]);
    expect(chipNames().sort()).toEqual(['qa-chart.png', 'qa-made-up.xlsx', 'qa-report.pdf']);
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Remove attachment qa-made-up.xlsx'));
    });
    expect(chipNames().sort()).toEqual(['qa-chart.png', 'qa-report.pdf']);
  });

  it('a video and a dataset coexist', async () => {
    await attach([mp4(), csv()]);
    expect(chipNames().sort()).toEqual(['qa-made-up.csv', 'qa-made-up.mp4']);
  });
});

describe('QA-MIX · send seams', () => {
  beforeEach(() => {
    renderApp(ChatApp, Providers);
  });

  it('PDF + photo + XLSX: one request carries the documents, the photo AND the dataset', async () => {
    await attach([pdf('qa-report.pdf'), png('qa-chart.png'), xlsx()]);
    await send('Does the chart agree with the report and the sheet?');
    const body = lastBody();
    expect(body.pdf_uploads).toEqual([{ upload_id: idOf('qa-report.pdf'), name: 'qa-report.pdf' }]);
    expect(body.dataset_uploads).toEqual([{ upload_id: idOf('qa-made-up.xlsx'), name: 'qa-made-up.xlsx' }]);
    expect(body.images ?? (body.image ? [body.image] : [])).toHaveLength(1);
    expect(body.dataset).toBe(true);
    const atts = userTurns()[0].meta?.attachments ?? [];
    expect(atts.map((a) => a.kind)).toEqual(['pdf', 'dataset']);
  });

  it('video + dataset: the video route answers, no dataset_uploads, and the file space keeps a hole for the video', async () => {
    await attach([mp4(), csv()]);
    await send('What happens in the clip?');
    const body = lastBody();
    expect(body.video_uploads).toEqual([{ upload_id: idOf('qa-made-up.mp4'), name: 'qa-made-up.mp4' }]);
    expect('dataset_uploads' in body).toBe(false);
    expect(body.dataset).toBe(true);
    expect(seenUploads.find((u) => u.name === 'qa-made-up.mp4')?.purpose).toBe('video');
    const turn = userTurns()[0];
    expect((turn.meta?.attachments ?? []).map((a) => [a.kind, a.id])).toEqual([
      ['video', idOf('qa-made-up.mp4')],
      ['dataset', idOf('qa-made-up.csv')],
    ]);
    // Index 1 is the dataset's own bytes, never the video's.
    expect(resolveAttachment(turn.id, 1, { name: 'x' }).name).toBe('qa-made-up.csv');
    // A video + dataset turn is not "mixed": a resend names no dataset.
    expect(resendOptionsFor(turn).datasetUploads).toBeNull();
  });

  it('the DOCUMENT upload fails next to a dataset that landed: nothing is sent, the reason names the document', async () => {
    failingUploads.add('qa-report.pdf');
    await attach([pdf('qa-report.pdf'), csv()]);
    await pressSend('Compare them.');
    await waitFor(() => expect(userTurns()[0]?.meta?.intent?.state).toBe('unsent'));
    expect(chatBodies).toHaveLength(0);
    expect((userTurns()[0].meta?.intent as { reason?: string }).reason).toBe(
      'qa-report.pdf could not be uploaded, so nothing was sent.',
    );
    const atts = userTurns()[0].meta?.attachments ?? [];
    expect(atts.map((a) => [a.kind, Boolean(a.id)])).toEqual([
      ['pdf', false],
      ['dataset', true],
    ]);
  });

  it('BOTH uploads fail: one unsent turn naming both files', async () => {
    failingUploads.add('qa-report.pdf');
    failingUploads.add('qa-made-up.csv');
    await attach([pdf('qa-report.pdf'), csv()]);
    await pressSend('Compare them.');
    await waitFor(() => expect(userTurns()[0]?.meta?.intent?.state).toBe('unsent'));
    expect(chatBodies).toHaveLength(0);
    const reason = (userTurns()[0].meta?.intent as { reason?: string }).reason ?? '';
    expect(reason).toContain('qa-report.pdf');
    expect(reason).toContain('qa-made-up.csv');
  });

  it('two small PDFs + a dataset: indexes stay [pdf, pdf, dataset] in meta and in the file space', async () => {
    await attach([pdf('qa-a.pdf'), pdf('qa-b.pdf'), csv()]);
    await send('Compare both notes with the rows.');
    const body = lastBody();
    expect((body.pdf_uploads ?? []).map((r) => r.name)).toEqual(['qa-a.pdf', 'qa-b.pdf']);
    const turn = userTurns()[0];
    expect((turn.meta?.attachments ?? []).map((a) => a.name)).toEqual(['qa-a.pdf', 'qa-b.pdf', 'qa-made-up.csv']);
    expect(resolveAttachment(turn.id, 2, { name: 'x' }).name).toBe('qa-made-up.csv');
  });

  it('a right-to-left, emoji dataset name travels unchanged', async () => {
    const name = 'تقرير-מכירות-📊.csv';
    await attach([png('qa-chart.png'), csv(name)]);
    await send('Compare.');
    expect(lastBody().dataset_uploads).toEqual([{ upload_id: idOf(name), name }]);
  });

  it('the dataset chip removed before sending: an ordinary document turn, no dataset keys', async () => {
    await attach([pdf('qa-report.pdf'), csv()]);
    await act(async () => {
      fireEvent.click(screen.getByLabelText('Remove attachment qa-made-up.csv'));
    });
    await send('Summarize.');
    const body = lastBody();
    expect('dataset_uploads' in body).toBe(false);
    expect('dataset' in body).toBe(false);
    expect(seenUploads.map((u) => u.name)).not.toContain('qa-made-up.csv');
  });

  it('regenerating a photo + dataset turn re-sends the photo AND the dataset', async () => {
    await attach([png('qa-chart.png'), csv()]);
    await send('Compare.');
    const first = lastBody();
    await regenerateLast();
    await waitFor(() => expect(chatBodies.length).toBe(2));
    expect(lastBody().dataset_uploads).toEqual(first.dataset_uploads);
    const imgs = (b: ChatRequestBody) => b.images ?? (b.image ? [b.image] : []);
    expect(imgs(lastBody()).length + (lastBody().image_refs?.length ?? 0)).toBeGreaterThan(0);
  });
});

describe('QA-MIX · proxy seams', () => {
  const id = 'b'.repeat(32);

  it('a wordless photo + dataset send asks the IMAGE question, never the dataset one', () => {
    const out = toOrchestratorChatRequest({
      messages: [],
      current_text: '',
      session_id: 's',
      images: ['QUJD'],
      dataset: true,
      dataset_uploads: [{ upload_id: id, name: 'qa.csv' }],
    });
    expect(out?.message).toBe(IMAGE_ONLY_PROMPT);
    expect(out?.message).not.toBe(DATASET_ONLY_PROMPT);
    expect(out?.dataset_uploads).toEqual([{ upload_id: id, name: 'qa.csv' }]);
  });

  it('ten thousand refs are cut to three without walking past the cap', () => {
    const many = Array.from({ length: 10_000 }, () => ({ upload_id: id, name: 'x.csv' }));
    expect(forwardableDatasetUploads(many)).toHaveLength(3);
  });

  it('non-array, object and sparse inputs never throw', () => {
    expect(forwardableDatasetUploads({ upload_id: id } as unknown)).toBeNull();
    expect(forwardableDatasetUploads(null)).toBeNull();
    // eslint-disable-next-line no-sparse-arrays
    expect(forwardableDatasetUploads([, { upload_id: id, name: 'x' }])).toEqual([{ upload_id: id, name: 'x' }]);
    expect(forwardableDatasetUploads([{ upload_id: id, name: 'x', extra: 'dropped' }])).toEqual([
      { upload_id: id, name: 'x' },
    ]);
  });
});

describe('QA-MIX · resend rules for turns that are not mixed', () => {
  beforeEach(clearAttachments);

  it('a mixed turn whose PDF never landed is missing by the PDF name, dataset still named', () => {
    const out = resendOptionsFor({
      id: 'q1',
      pdfName: 'qa.pdf',
      meta: {
        attachments: [
          { name: 'qa.pdf', kind: 'pdf' },
          { name: 'qa.csv', kind: 'dataset', id: 'e'.repeat(32) },
        ],
      },
    });
    expect(out.missing).toBe(true);
    expect(out.missingNames).toContain('qa.pdf');
    expect(out.datasetUploads).toEqual([{ upload_id: 'e'.repeat(32), name: 'qa.csv' }]);
  });

  it('a stored photo (meta.images) + dataset turn reloaded on another device is still mixed', () => {
    const out = resendOptionsFor({
      id: 'q2',
      meta: {
        attachments: [{ name: 'qa.csv', kind: 'dataset', id: 'e'.repeat(32) }],
        images: [{ attachment_id: 'f'.repeat(32), name: 'qa.png' }],
      },
    } as Parameters<typeof resendOptionsFor>[0]);
    expect(out.datasetUploads).toEqual([{ upload_id: 'e'.repeat(32), name: 'qa.csv' }]);
  });
});
