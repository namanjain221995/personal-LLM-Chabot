/**
 * In-memory store of the attachment that was sent with a user turn.
 *
 * Regenerate/retry re-send an earlier turn, but the message we persist keeps
 * only a preview (`imageDataUrl`) or a filename (`pdfName`) — never the raw
 * payload. Re-sending without it silently changed the question: the model was
 * asked to re-answer "what's in this invoice?" with no invoice attached.
 *
 * The payload deliberately does NOT go into localStorage. A 25 MB PDF as
 * base64 would blow the quota, and quota eviction is exactly what caused the
 * conversation-destroying bug this codebase already had to fix. Holding it in
 * memory means a regenerate works for the lifetime of the tab, and after a
 * reload the user is told to re-attach rather than being handed a silently
 * different answer.
 */

import type { ChatMessage, MessageAttachment } from './types';
import {
  fetchChatMediaBlob,
  isAttachmentId,
  storedImagesOf,
  type MediaRef,
} from './chatMedia';

export interface SentAttachment {
  kind: 'image' | 'pdf';
  name: string;
  /** Raw base64, no data: prefix — what POST /chat expects. */
  base64: string;
  /**
   * 2026-09-10: the browser-minted identity of the attachment these bytes
   * belong to (`meta.attachments[].attachment_id`). Optional because every
   * turn sent before it existed has none — those still match by position,
   * which is all there ever was. When it IS present on both sides it wins:
   * a list filtered by `id` moves every index under a sibling that is still
   * uploading, and that is how a resend handed the model the wrong file.
   *
   * 2026-10-02: a photo carries its `meta.images[].attachment_id` here too,
   * so a resend can send `image_ids` beside the bytes and the server stores
   * (or, already holding it, ignores) the same photo under the same id.
   */
  attachment_id?: string;
}

const sent = new Map<string, SentAttachment[]>();

/**
 * Remember what was attached to the user message with this id — every image
 * and every document that has bytes, in attach order.
 *
 * "Or a single PDF" was the contract until 2026-09-03, and it was the root of
 * the multi-document resend bug: `send()` stored only the FIRST document, so
 * a regenerate or an edit of a four-document turn quietly re-asked the
 * question with one file. Nothing here changed; the callers now hand over the
 * whole list, and `resendOptionsFor` below reads it by `attachment_id` where
 * both sides carry one and positionally otherwise.
 */
export function rememberAttachments(
  messageId: string,
  attachments: SentAttachment[],
): void {
  if (attachments.length) sent.set(messageId, attachments);
}

/** Strip a `data:...;base64,` prefix, returning the raw payload. */
export function base64FromDataUrl(dataUrl?: string | null): string | null {
  if (!dataUrl) return null;
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma === -1) return null;
  const payload = dataUrl.slice(comma + 1);
  return payload || null;
}

/**
 * Does this user turn carry an uploaded dataset?
 *
 * Load-bearing in two places at once, which is why it is one function: it
 * decides that a resend needs no bytes (below), AND that the resend must still
 * announce `dataset: true` to the chat proxy. Getting only the first right is
 * how a regenerate of a wordless dataset turn would 400 — the exact NEW-14
 * failure, reintroduced through a different door.
 */
export function isDatasetTurn(message: {
  meta?: { attachments?: Array<{ kind?: string; name?: string; id?: string }> };
}): boolean {
  return Boolean(
    message.meta?.attachments?.some((a) => a.kind === 'dataset'),
  );
}

export interface AttachmentsLookup {
  /** Inline payloads to re-send (images, and a document with no upload id). */
  attachments: SentAttachment[];
  /**
   * 2026-10-02: photos re-sent BY REFERENCE — the attachment ids of photos
   * the server already stores for this conversation (`meta.images`), sent as
   * `image_refs` when this tab holds no bytes for them (another device, a
   * cleared cache). The server loads the stored originals and treats them
   * exactly like inline images. Empty whenever the bytes travel inline.
   */
  imageRefs: string[];
  /**
   * Documents re-sent BY REFERENCE — the durable upload ids the message
   * persists in `meta.attachments`. Same contract `send()` uses for several
   * documents (`pdf_uploads`), and the reason a document turn can now be
   * regenerated after a reload: the bytes never had to be in this tab.
   */
  pdfUploads: DocumentRef[];
  /** 2026-09-09: videos, always by reference. */
  videoUploads: DocumentRef[];
  /** True when the turn HAD attachments we can no longer reconstruct. */
  missing: boolean;
  /**
   * 2026-09-10: WHICH ones, so the person can be told. "This wasn't sent —
   * big.mp4 never finished uploading. small.mp4 is on the server." needs the
   * names, and a boolean could only ever produce the garbled sentence the
   * 2026-09-09 notice actually showed. An unreadable image contributes to
   * `missing` without a name (a preview has none), so this is never a count
   * of what is missing — `missing` remains the gate.
   */
  missingNames: string[];
}

/** One document the orchestrator reads back by id — `pdf_uploads[]` on the wire. */
export interface DocumentRef {
  upload_id: string;
  name: string;
}

/**
 * Recover the attachments for a user turn being re-sent.
 *
 * Images survive a reload: the persisted `imageDataUrls` (or the legacy
 * single `imageDataUrl`) ARE the payloads. PDFs do not — only the filename
 * is kept — so after a reload they report `missing`, and the caller must ask
 * the user to re-attach instead of quietly sending a text-only prompt.
 */
/** The message fields a resend reads. Structural, so tests need no ChatMessage. */
export interface ResendableMessage {
  id: string;
  imageDataUrl?: string;
  imageDataUrls?: string[];
  pdfName?: string;
  meta?: {
    attachments?: Array<{
      kind?: string;
      name?: string;
      id?: string;
      /** 2026-09-10: the identity the bytes were remembered under. */
      attachment_id?: string;
    }>;
    /** 2026-10-02: the photos the server stores for this turn. */
    images?: Array<{ attachment_id?: string; name?: string }>;
  };
}

/**
 * Recover the attachments for a user turn being re-sent — ALL of them.
 *
 * Every document has up to two identities, and this is the one place that
 * decides which travels:
 *
 *   1. its durable upload id, persisted on `meta.attachments[i].id` — the
 *      canonical identity. Present, the document goes BY REFERENCE and its
 *      bytes are never touched here, which is exactly what `send()` does for
 *      several documents and what makes a resend work after a reload;
 *   2. the base64 this tab remembered at send time — used only for a document
 *      that has no id yet (the one-small-document inline path, before or
 *      without its background durability upload).
 *
 * Never both. A document with an id is not ALSO sent inline, so the model
 * cannot receive the same file twice; and the match between an id-less entry
 * and its remembered bytes is by `attachment_id` when both sides carry one,
 * by POSITION among the documents otherwise — never by name, because two
 * different files may share a filename.
 *
 * Images: the bytes this tab remembered, else the persisted previews (they
 * ARE the payloads and survive a reload), else — on a device that never held
 * them — the references in `meta.images`, which the server resolves to the
 * stored originals (2026-10-02, `image_refs`). Before that last rung existed
 * a regenerate on another device silently re-asked the question with no
 * photo at all (RC-3b). Datasets are unchanged — nothing is resent, the
 * orchestrator finds the upload through conversation_id (PHASE 3, see
 * isDatasetTurn).
 *
 * `missing` is only true when something genuinely cannot be rebuilt: a
 * document with neither an id nor remembered bytes (a legacy turn after a
 * reload), a video with no id, or an image whose preview is unreadable. That
 * is when the caller shows the honest "re-attach" error — naming the files
 * through `missingNames` — instead of quietly re-asking with less.
 */
export function attachmentsForResend(message: ResendableMessage): AttachmentsLookup {
  const entries = message.meta?.attachments ?? [];
  const remembered = sent.get(message.id) ?? [];
  const rememberedImages = remembered.filter((a) => a.kind === 'image');
  const rememberedPdfs = remembered.filter((a) => a.kind === 'pdf');

  /* ---- images: remembered bytes, else the persisted previews, else the
          server's stored copies by reference ---- */
  const previews = message.imageDataUrls?.length
    ? message.imageDataUrls
    : message.imageDataUrl
      ? [message.imageDataUrl]
      : [];
  const stored = storedImagesOf(message);
  let images: SentAttachment[] = rememberedImages;
  let imagesMissing = false;
  let imageRefs: string[] = [];
  if (images.length === 0 && previews.length > 0) {
    // The stored ids line up with the previews only when both describe the
    // same photos — the same count. Otherwise the bytes go without ids, as
    // they always did, rather than under a wrong one.
    const ids = stored.length === previews.length ? stored.map((i) => i.attachment_id) : [];
    const fromPreviews = previews
      .map((p) => base64FromDataUrl(p))
      .filter((b): b is string => Boolean(b))
      .map((base64, i) => ({
        kind: 'image' as const,
        name: stored[i]?.name ?? 'image',
        base64,
        ...(ids[i] ? { attachment_id: ids[i] } : {}),
      }));
    if (fromPreviews.length === previews.length) images = fromPreviews;
    else if (stored.length > 0) imageRefs = stored.map((i) => i.attachment_id);
    else imagesMissing = true;
  } else if (images.length === 0 && stored.length > 0) {
    imageRefs = stored.map((i) => i.attachment_id);
  }

  /* ---- files: ONE decision per attachment, by its own kind and id ----

     fe-attach F1. This used to be two filtered passes with a `pdfName`
     fallback wired to the DOCUMENT pass, and `pdfName` carries the filename
     of every non-image attachment — datasets and videos included (ChatApp
     sets it at send time, the history loader sets it on reload). So a
     video-only turn had no documents, fell into the fallback meant for a
     pre-`meta.attachments` PDF, found no remembered bytes and declared
     itself missing: every video turn in production reported "re-attach the
     file", Send now never appeared, and Regenerate refused — for files that
     were sitting on the server with valid ids.

     Each entry now answers for itself. A video or a dataset with an id is
     resendable BY REFERENCE and can never be missing; only an attachment
     with no id (and, for a document, no bytes in this tab) is. The legacy
     `pdfName` fallback survives for exactly the turns it was written for:
     those carrying no `meta.attachments` at all. */
  const pdfUploads: DocumentRef[] = [];
  const videoUploads: DocumentRef[] = [];
  const inlinePdfs: SentAttachment[] = [];
  const missingNames: string[] = [];
  let docIndex = 0;
  for (const entry of entries) {
    const name = entry.name ?? '';
    if (entry.kind === 'video') {
      if (entry.id) {
        videoUploads.push({
          upload_id: entry.id,
          name: name || `Video ${videoUploads.length + 1}`,
        });
      } else {
        // The bytes only ever lived on the server for a video — nothing in
        // this tab can stand in for them.
        missingNames.push(name || 'a video');
      }
      continue;
    }
    if (entry.kind !== 'pdf') {
      // PHASE 3. A DATASET needs nothing resent: it never travelled in the
      // chat body — it streams to /api/upload and the orchestrator finds it
      // again through conversation_id — so the profile that answers the
      // question is already server-side and outlives this tab entirely. An
      // unrecognised kind is left alone rather than guessed at. (A MIXED
      // turn's dataset is named by reference too, as `dataset_uploads` —
      // resendOptionsFor does that, never `pdf_uploads`.)
      continue;
    }
    const i = docIndex;
    docIndex += 1;
    if (entry.id) {
      pdfUploads.push({ upload_id: entry.id, name: name || `Document ${i + 1}` });
      continue;
    }
    const bytes = rememberedDocFor(rememberedPdfs, entry.attachment_id, i);
    if (bytes) inlinePdfs.push(bytes);
    else missingNames.push(name || `Document ${i + 1}`);
  }
  if (entries.length === 0 && message.pdfName) {
    // A turn from before `meta.attachments` existed: one document, known only
    // by name. Its bytes are in this tab or they are gone.
    if (rememberedPdfs[0]) inlinePdfs.push(rememberedPdfs[0]);
    else missingNames.push(message.pdfName);
  }

  return {
    attachments: [...images, ...inlinePdfs],
    imageRefs,
    pdfUploads,
    videoUploads,
    missing: imagesMissing || missingNames.length > 0,
    missingNames,
  };
}

/**
 * The remembered bytes for one id-less document.
 *
 * Identity first (T-03): once an attachment carries an `attachment_id` and
 * the remembered payloads carry theirs, position is not consulted at all —
 * a sibling that landed and got filtered out of `meta.attachments` shifts
 * every index, and matching by position then hands the model a different
 * file with a straight face. Position remains the answer for turns from
 * before the identity existed, which is every turn sent before 2026-09-10.
 */
function rememberedDocFor(
  pdfs: SentAttachment[],
  attachmentId: string | undefined,
  index: number,
): SentAttachment | null {
  if (attachmentId) {
    const byIdentity = pdfs.find((p) => p.attachment_id === attachmentId);
    if (byIdentity) return byIdentity;
    // Identity is known on both sides and did not match: this document's
    // bytes are genuinely not here.
    if (pdfs.some((p) => p.attachment_id)) return null;
  }
  return pdfs[index] ?? null;
}

/**
 * Exactly the attachment slice of a `startStream` call for re-sending
 * `message`, built ONCE here so regenerate, retry and edit cannot disagree.
 *
 * This replaced three copies of `attachments.find((a) => a.kind === 'pdf')`
 * — a `.find` where an array was needed, which is the whole reason a
 * four-document turn regenerated with one document. The chat body's own
 * contract already carried several documents (`pdf_uploads`, since
 * 2026-09-02); the resend paths simply never used it.
 *
 * The inline `pdf` field is single by contract. It is only ever needed for a
 * document with no upload id, and `send()` uploads (and links ids for) every
 * document the moment there is more than one — so at most one inline document
 * can exist per turn. A second id-less document would be a turn this code
 * cannot rebuild faithfully, and it is reported as `missing` rather than
 * silently dropped.
 */
export function resendOptionsFor(message: ResendableMessage): {
  images: string[];
  /**
   * 2026-10-02: the attachment ids of `images`, index for index — sent as
   * `image_ids` so the server stores the photos under them. null when any
   * image has none (a turn from before ids), so a partial list can never
   * pair a photo with someone else's id.
   */
  imageIds: string[] | null;
  /** 2026-10-02: stored photos re-sent by reference (`image_refs`). */
  imageRefs: string[] | null;
  pdf: string | null;
  pdfName: string | null;
  pdfUploads: DocumentRef[] | null;
  videoUploads: DocumentRef[] | null;
  dataset: boolean;
  /**
   * Option B (2026-12-02): the dataset upload(s) of a MIXED turn — a dataset
   * next to a document or a photo — re-sent by reference as
   * `dataset_uploads`, exactly as `send()` named them. null for every other
   * turn: a dataset-only turn finds its data through the conversation and
   * its resend body keeps the key set it always had.
   */
  datasetUploads: DocumentRef[] | null;
  missing: boolean;
  /** The files this resend cannot carry, by name — see AttachmentsLookup. */
  missingNames: string[];
} {
  const { attachments, imageRefs, pdfUploads, videoUploads, missing, missingNames } =
    attachmentsForResend(message);
  const inline = attachments.filter((a) => a.kind === 'pdf');
  const inlineImages = attachments.filter((a) => a.kind === 'image');
  const imageIds = inlineImages.map((a) => a.attachment_id);
  const firstInline = inline[0] ?? null;
  // Only ONE inline document can travel (the `pdf` field is single by
  // contract), so any further id-less document is named as missing rather
  // than dropped silently.
  const crowdedOut = inline.slice(1).map((a) => a.name);
  // Option B: a mixed turn read its dataset as tables next to the document or
  // photo, so a resend without it would quietly answer something else. A
  // mixed dataset entry with no id (its upload never landed) is therefore
  // missing (D4); a dataset-only turn never is, as before.
  const entries = message.meta?.attachments ?? [];
  const datasetEntries = entries.filter((a) => a.kind === 'dataset');
  const mixed =
    datasetEntries.length > 0 &&
    (entries.some((a) => a.kind === 'pdf') ||
      inlineImages.length > 0 ||
      imageRefs.length > 0 ||
      storedImagesOf(message).length > 0 ||
      Boolean(message.imageDataUrls?.length || message.imageDataUrl));
  const datasetUploads: DocumentRef[] = [];
  const datasetMissing: string[] = [];
  if (mixed) {
    for (const entry of datasetEntries) {
      if (entry.id) datasetUploads.push({ upload_id: entry.id, name: entry.name ?? '' });
      else datasetMissing.push(entry.name || 'a spreadsheet');
    }
  }
  return {
    images: inlineImages.map((a) => a.base64),
    imageIds:
      inlineImages.length > 0 && imageIds.every((id): id is string => isAttachmentId(id))
        ? imageIds
        : null,
    imageRefs: imageRefs.length ? imageRefs : null,
    pdf: firstInline?.base64 ?? null,
    pdfName: firstInline?.name ?? pdfUploads[0]?.name ?? null,
    pdfUploads: pdfUploads.length ? pdfUploads : null,
    // 2026-09-09: a regenerate without the video would re-ask a question
    // the model can no longer see the subject of — the document bug of
    // 2026-09-03, one kind over.
    videoUploads: videoUploads.length ? videoUploads : null,
    dataset: isDatasetTurn(message),
    datasetUploads: datasetUploads.length ? datasetUploads : null,
    missing: missing || crowdedOut.length > 0 || datasetMissing.length > 0,
    missingNames: [...missingNames, ...crowdedOut, ...datasetMissing],
  };
}

/* ==========================================================================
   NEW-09 / NEW-09A — PREVIEWING the attachment that is already on screen.

   The store above keeps a base64 payload so a REGENERATE can re-ask the same
   question. It is the wrong shape for showing a file: it is text, it exists
   only for the two kinds the chat request carries, and it is keyed by nothing
   but the message.

   What follows is the viewing layer. It holds the original browser `File` for
   the lifetime of the tab, keyed by (messageId, index) — never by filename,
   because one conversation is perfectly entitled to contain two attachments
   called `invoice.pdf`. Nothing here is persisted, nothing is sent anywhere,
   and it is independent of the dataset upload path: a dataset still streams to
   /api/upload exactly as before, and this only remembers the same handle.

   NEW-09A — WHAT THIS MODULE DELIBERATELY NO LONGER DOES.

   The first version of this file downloaded things. It had an `<a download>`
   for every format the browser could not render, it typed those blobs
   `application/octet-stream` to make sure they saved, and when a popup blocker
   ate the preview tab it fell back to downloading as well. Manual testing found
   all three: clicking a .docx put a file in the Downloads tray, and even the
   "preview" path did, because `window.open` on a blob: URL is a download
   instruction to Chrome whenever it cannot render the type inline.

   So this module now mints URLs and classifies formats, and NOTHING here
   navigates, opens a tab, or saves a file. The only consumer is
   components/AttachmentPreview, an in-app dialog — because a dialog is
   steerable and the browser's blob navigation is not.
   ========================================================================== */

export interface AttachmentBlob {
  name: string;
  /** The browser's own MIME for the file. Advisory only — see previewKindFor. */
  mime: string;
  blob: Blob;
}

/** Positional: index N is the Nth attachment shown on that message. A hole
    (null) means "this one was never readable", not "shift everything up". */
const held = new Map<string, Array<AttachmentBlob | null>>();

/**
 * Which list an index counts in (RC-3a, 2026-10-02).
 *
 * A turn's photos and its documents are rendered as two lists, each counted
 * from zero, and until now both were remembered under ONE positional slot
 * per message: a document attached after a photo was held at index 0 next
 * to — in fact instead of — the photo, so clicking the photo opened the PDF.
 * Photos now live in their own space; documents, videos and datasets keep
 * the original one, so every existing caller is unchanged.
 */
export type AttachmentSpace = 'file' | 'image';

function heldKey(messageId: string, space: AttachmentSpace): string {
  // NUL never occurs in a message id (uuids and `srv-<conv>-<n>`).
  return space === 'image' ? `${messageId}\u0000image` : messageId;
}

/**
 * Keep the raw files of the attachments sent with `messageId`, in the order
 * they are rendered in — documents by default, photos with `space: 'image'`.
 */
export function rememberAttachmentFiles(
  messageId: string,
  files: Array<AttachmentBlob | null>,
  space: AttachmentSpace = 'file',
): void {
  if (files.some(Boolean)) held.set(heldKey(messageId, space), files);
}

/** The file behind the Nth attachment of a message, while this tab lives. */
export function attachmentFile(
  messageId: string,
  index: number,
  space: AttachmentSpace = 'file',
): AttachmentBlob | null {
  return held.get(heldKey(messageId, space))?.[index] ?? null;
}

/**
 * Editing a turn appends a NEW message carrying the same attachments, so the
 * files have to follow it or the rewritten turn's card would go dead.
 */
export function carryAttachmentFiles(fromId: string, toId: string): void {
  for (const space of ['file', 'image'] as const) {
    const files = held.get(heldKey(fromId, space));
    if (files) held.set(heldKey(toId, space), files);
  }
}

/* ----------------------------------------------------- what can be shown */

/**
 * How the preview dialog should render this file.
 *
 * An allowlist by EXTENSION, deliberately: the MIME a browser reports for a
 * dropped file is derived from that file's own name, so it is attacker-chosen
 * and may not decide what we render. `shot.png` previews as an image even when
 * it claims to be text/html, and `evil.html` never previews at all whatever it
 * claims to be.
 *
 * `none` is a first-class answer, not a failure. DOCX, XLSX, ZIP, TAR and
 * Parquet cannot be rendered by a browser and we ship no parser for them, so
 * their preview is an honest card naming the file. What `none` must never mean
 * again is "download it instead".
 */
export type PreviewKind = 'image' | 'pdf' | 'text' | 'none';
/**
 * `unavailable` = the bytes are gone (a reload, or another device).
 * `expired` = the server HAD them and its workspace TTL swept them — a
 * different sentence, because the user can do something about it.
 */
export type ResolvedKind =
  | PreviewKind
  /**
   * 2026-10-02: a video or audio file, PLAYED from the server by URL
   * (`ResolvedAttachment.url`) and never fetched as bytes — see
   * `streamedPlayerFor`. Not a `PreviewKind`: those are decided from bytes,
   * and a player never holds the file.
   */
  | MediaKind
  | 'unavailable'
  | 'expired'
  /**
   * 2026-10-02: a stored photo the server has no file for any more (its
   * route answered 404/410). Not `expired` — photos do not expire — and not
   * `unavailable`, whose sentence blames this browser session.
   */
  | 'missing'
  /** The dialog is open and the bytes are still on their way. */
  | 'loading';

const IMAGE_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};
const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'log',
]);
const IMAGE_MIME = new Set(Object.values(IMAGE_BY_EXT));
const TEXT_MIME = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
]);

/**
 * Formats that EXECUTE wherever they are rendered. A blob: URL is its own
 * origin rather than ours, but "not quite our origin" is not a security model
 * worth betting a session on — these are never previewed, and (NEW-09A) never
 * downloaded either. They simply report that no preview exists.
 */
const NEVER_PREVIEW_EXT = new Set([
  'svg', 'svgz', 'html', 'htm', 'xhtml', 'xht', 'xml', 'js', 'mjs', 'cjs',
]);
const NEVER_PREVIEW_MIME = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'text/ecmascript',
]);

/**
 * How much of a text file the dialog will read.
 *
 * A dataset may be 200 MB. Reading it into a string to show the first screen
 * of it would freeze the tab, so the blob is SLICED before it is decoded and
 * the dialog says so. This changes nothing about what is uploaded.
 */
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

function extensionOf(name: string): string {
  const base = name.trim().toLowerCase();
  const dot = base.lastIndexOf('.');
  return dot === -1 ? '' : base.slice(dot + 1);
}

function normaliseMime(mime?: string | null): string {
  return (mime ?? '').split(';')[0].trim().toLowerCase();
}

/* ---- audio and video: one rail (B12, 2026-09-18) ----
   The server analyses a file with no video stream end to end — the frames
   stage skips with "the file has no video stream", the transcript and the
   summary run (a 36 s speech .m4a finished in 49.7 s, 2026-09-18). What kept a
   voice memo out was this side: the composer knew no audio at all, so an
   .m4a fell through to the document fallback and came back as "binary file,
   not readable as text". Audio therefore travels EXACTLY like a video
   (purpose=video, no size limit in the app since 2026-10-03, the
   VIDEO_ANALYSIS gate); `audio` only changes what the chip says. */
const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpg', 'mpeg', '3gp', 'ogv',
]);
const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'wav', 'ogg', 'opus', 'flac', 'aac'];
const AUDIO_EXTENSION_SET = new Set(AUDIO_EXTENSIONS);
/* Typed audio/* (or HLS) by browsers, but not a recording: a playlist is a
   TEXT list of paths or URLs (.m3u is audio/mpegurl in /etc/mime.types and
   audio/x-mpegurl on Firefox/Windows, .pls is audio/x-scpls), and MIDI is a
   score ffmpeg has nothing to decode from. QA measured all three playlist
   types reaching ffmpeg on the audio/* rule (2026-09-18); before B12 they
   were documents and were read as text, which is what they are. The server's
   list is the same one (orchestrator/app/video/api.py NOT_RECORDING_*). */
const NOT_RECORDING_TYPES = new Set([
  'audio/mpegurl', 'audio/x-mpegurl', 'application/vnd.apple.mpegurl',
  'application/x-mpegurl', 'audio/x-scpls', 'audio/scpls',
  'audio/midi', 'audio/x-midi', 'audio/mid', 'audio/sp-midi',
]);
const NOT_RECORDING_EXTENSIONS = new Set(['m3u', 'm3u8', 'pls', 'hls', 'mid', 'midi', 'kar']);

export type MediaKind = 'video' | 'audio';

/**
 * 'audio' | 'video' for a file the video pipeline should analyse, else null.
 *
 * The declared type answers first because it is the only witness for a
 * nameless file, and a browser recording (`clip.webm`, `audio/webm`) is
 * audio whatever its container is called. (A MediaRecorder WebM carries no
 * container duration, and media.probe still refuses it — QA, 2026-09-18 —
 * for video and audio alike; routing it here is still right.) The name answers when the type is
 * empty, which is what Windows reports for an extension it has no mapping for.
 * A playlist or a MIDI score is never media, whatever it is typed.
 */
export function mediaKindFor(name: string, mime?: string | null): MediaKind | null {
  const declared = normaliseMime(mime);
  if (NOT_RECORDING_TYPES.has(declared) || NOT_RECORDING_EXTENSIONS.has(extensionOf(name))) {
    return null;
  }
  if (declared.startsWith('audio/')) return 'audio';
  if (declared.startsWith('video/')) return 'video';
  const ext = extensionOf(name);
  if (AUDIO_EXTENSION_SET.has(ext)) return 'audio';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  return null;
}

/** The picker's `accept` entries for the audio/video rail. */
export const MEDIA_ACCEPT = [
  'video/*', '.mp4', '.m4v', '.mov', '.webm', '.mkv',
  'audio/*', ...AUDIO_EXTENSIONS.map((ext) => `.${ext}`),
].join(',');

/** "report.pdf" → "PDF", "sales.csv" → "CSV", "data.tar.gz" → "TAR.GZ". */
export function fileBadgeFor(name: string): string {
  const m = /\.(tar\.gz|[a-z0-9]{1,5})$/i.exec(name.trim());
  return m ? m[1].toUpperCase() : 'FILE';
}

/** Which renderer the preview dialog should use for this attachment. */
export function previewKindFor(name: string, mime?: string | null): PreviewKind {
  const ext = extensionOf(name);
  if (NEVER_PREVIEW_EXT.has(ext)) return 'none';
  if (IMAGE_BY_EXT[ext]) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (TEXT_EXT.has(ext)) return 'text';
  // A known-but-unlisted extension (.docx, .zip, .xlsx) is answered by the
  // name alone; only a nameless file falls through to what it claims to be.
  if (ext) return 'none';
  const declared = normaliseMime(mime);
  if (NEVER_PREVIEW_MIME.has(declared)) return 'none';
  if (IMAGE_MIME.has(declared)) return 'image';
  if (declared === 'application/pdf') return 'pdf';
  if (TEXT_MIME.has(declared)) return 'text';
  return 'none';
}

/**
 * The type to stamp on the blob a preview renders, or null when nothing is
 * rendered. Forced from the allowlist, never copied from the file, so a
 * mislabelled upload cannot choose how it is displayed.
 *
 * Note what is NOT here: `application/octet-stream`. That value existed only
 * to make a browser save a file, and nothing saves files any more.
 */
export function previewMimeFor(
  name: string,
  mime?: string | null,
): string | null {
  const kind = previewKindFor(name, mime);
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'image') {
    // `||`, not `??`: an empty MIME is as absent as a missing one here.
    return IMAGE_BY_EXT[extensionOf(name)] || normaliseMime(mime) || null;
  }
  return null;
}

/** `data:image/png;base64,…` → the bytes, typed. null for anything else. */
export function dataUrlToBlob(dataUrl?: string | null): Blob | null {
  if (!dataUrl || !dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return null;
  const header = dataUrl.slice(5, comma);
  if (!header.includes(';base64')) return null;
  const mime = header.split(';')[0] || 'application/octet-stream';
  try {
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

/** The declared type of a data: URL, without decoding its payload. */
export function mimeFromDataUrl(dataUrl?: string | null): string {
  if (!dataUrl || !dataUrl.startsWith('data:')) return '';
  const comma = dataUrl.indexOf(',');
  const header = comma === -1 ? dataUrl.slice(5) : dataUrl.slice(5, comma);
  return header.split(';')[0].trim().toLowerCase();
}

/**
 * Read the first `limit` bytes of a blob as text.
 *
 * `Blob.text()` is used when it exists and FileReader carries the rest: the
 * promise API is missing from older Safari and from jsdom, and FileReader —
 * which the composer already relies on to turn an upload into base64 — is
 * present everywhere. The blob is SLICED before it is decoded, so a 200 MB
 * dataset costs one screenful of memory rather than 200 MB of it.
 */
export function readBlobText(
  blob: Blob,
  limit: number = MAX_TEXT_PREVIEW_BYTES,
): Promise<string> {
  const slice = blob.slice(0, limit);
  if (typeof slice.text === 'function') return slice.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(slice);
  });
}

export interface ResolvedAttachment {
  name: string;
  mime: string;
  /** null when the bytes are gone — after a reload, or on another device. */
  blob: Blob | null;
  size: number | null;
  kind: ResolvedKind;
  /**
   * 2026-10-02: the same-origin URL a `video` or `audio` player streams
   * from. Set for those two kinds only; every other kind renders from `blob`.
   */
  url?: string;
}

/* --------------------------------------------------------- the server tier

   PHASE 3. A dataset's bytes were never actually lost — they stream to
   /api/upload and live in the orchestrator's workspace until its TTL sweeps
   them. What was missing was a way to ASK, so a reload turned a file the
   server was still answering questions about into "no longer available in
   this browser session".

   `meta.attachments[].id` is the handle (Phase 2 is what makes it reliably
   survive a push), and the fetch is deliberately LAZY: nothing here runs on
   render. It is reached only when someone previews, re-attaches or drags. */

/** Where an upload's bytes can be fetched from, when it has a server id. */
export interface UploadRef {
  conversationId: string;
  uploadId: string;
}

/** Where the Phase 3 proxy lives. Same-origin; the cookie rides automatically. */
export function uploadFileUrl(ref: UploadRef): string {
  return `/api/uploads/${encodeURIComponent(ref.conversationId)}/${encodeURIComponent(ref.uploadId)}/file`;
}

/**
 * 2026-10-02 (chat media, CONTRACT §10): a sent video or audio file, as a
 * player the preview dialog draws — or null when this is not media, or the
 * server holds no copy of it yet (no upload id).
 *
 * Opening one used to DOWNLOAD it: the ladder below fetched the whole file
 * into a Blob (a video may be 4 GB), only for the dialog to say "Preview is
 * not available for this file type", on the sending device and every other
 * one. Nothing is fetched here at all. The player is handed the streaming
 * proxy's URL and asks for byte ranges itself as it plays and seeks
 * (app/api/uploads/.../file relays the 206s).
 *
 * The URL is same-origin because it has to be: the page's CSP has no
 * `media-src`, so media falls back to `default-src 'self'`, which admits this
 * route and refuses a `blob:` URL (lib/csp.ts). A player over an object URL
 * would not even start.
 *
 * Audio travels on the video rail (`kind: 'video'` in meta, B12), so which
 * player is decided by the NAME; a nameless file, or an extension the list
 * does not know, on a row the rail marked `video` is still a video.
 */
export function streamedPlayerFor(
  name: string,
  upload: UploadRef | null | undefined,
  railKind?: string,
): ResolvedAttachment | null {
  const media = mediaKindFor(name) ?? (railKind === 'video' ? 'video' : null);
  if (!media || !upload) return null;
  return { name, mime: '', blob: null, size: null, kind: media, url: uploadFileUrl(upload) };
}

/** `expired` is its own outcome: the row is real, the bytes are swept. */
export type FetchOutcome =
  | { status: 'ok'; blob: Blob }
  | { status: 'expired' }
  | { status: 'unavailable' };

/**
 * Fetch one upload's bytes.
 *
 * 410 is the interesting status and the reason this does not just return null:
 * "expired" is something a user can act on ("attach it again") while a 404 is
 * not. `signal` lets a closed dialog abort a large download it no longer needs.
 */
export async function fetchUploadBlob(
  ref: UploadRef,
  signal?: AbortSignal,
): Promise<FetchOutcome> {
  try {
    const res = await fetch(uploadFileUrl(ref), {
      cache: 'no-store',
      signal,
    });
    if (res.status === 410) return { status: 'expired' };
    if (!res.ok) return { status: 'unavailable' };
    return { status: 'ok', blob: await res.blob() };
  } catch {
    // Offline, or the caller aborted. Neither is "expired".
    return { status: 'unavailable' };
  }
}

/**
 * Everything the preview dialog needs about the Nth attachment of a message.
 *
 * `fallback.dataUrl` is the preview the MESSAGE persists. Images have one and
 * it is a real payload, so an image still previews after a reload. A document
 * does not — only its name survives — so this reports `unavailable` and the
 * dialog says so, rather than inventing bytes or opening an empty frame.
 */
export function resolveAttachment(
  messageId: string,
  index: number,
  fallback?: { name?: string; dataUrl?: string; space?: AttachmentSpace },
): ResolvedAttachment {
  const stored = attachmentFile(messageId, index, fallback?.space);
  if (stored) {
    return {
      name: stored.name,
      mime: stored.mime,
      blob: stored.blob,
      size: stored.blob.size,
      kind: previewKindFor(stored.name, stored.mime),
    };
  }
  const name = fallback?.name ?? 'attachment';
  const blob = dataUrlToBlob(fallback?.dataUrl);
  if (blob) {
    return {
      name,
      mime: blob.type,
      blob,
      size: blob.size,
      kind: previewKindFor(name, blob.type),
    };
  }
  return { name, mime: '', blob: null, size: null, kind: 'unavailable' };
}

/**
 * `resolveAttachment` plus the server tier — the full ladder, in order:
 *
 *   1. the File this tab still holds        (instant, any format)
 *   2. the payload the message persists     (images: the preview IS the bytes)
 *   3. the orchestrator, by upload_id       (datasets, any device, until TTL)
 *      or, for a photo, its stored original (`media`, any device, 2026-10-02)
 *   4. unavailable / expired / missing      (an honest sentence, not a guess)
 *
 * Async because only step 3 is, and steps 1-2 still return without awaiting
 * anything. Callers that cannot await (a render pass) must keep using the
 * synchronous `resolveAttachment` — nothing here belongs in a render.
 */
export async function resolveAttachmentAsync(
  messageId: string,
  index: number,
  fallback?: {
    name?: string;
    dataUrl?: string;
    upload?: UploadRef | null;
    /** 2026-10-02: a photo the server stores, read at full size. */
    media?: MediaRef | null;
    space?: AttachmentSpace;
  },
  signal?: AbortSignal,
): Promise<ResolvedAttachment> {
  const local = resolveAttachment(messageId, index, fallback);
  if (local.kind === 'unavailable' && fallback?.media) {
    const outcome = await fetchChatMediaBlob(fallback.media, 'full', signal);
    if (outcome.status === 'missing') return { ...local, kind: 'missing' };
    if (outcome.status === 'unavailable') return local;
    // The server stores only verified rasters, so its type is a fact here;
    // anything else is shown as the honest "no preview" card, never sniffed.
    const mime = normaliseMime(outcome.blob.type);
    return {
      name: local.name,
      mime,
      blob: outcome.blob,
      size: outcome.blob.size,
      kind: IMAGE_MIME.has(mime) ? 'image' : 'none',
    };
  }
  if (local.kind !== 'unavailable' || !fallback?.upload) return local;

  const outcome = await fetchUploadBlob(fallback.upload, signal);
  if (outcome.status === 'expired') {
    return { ...local, kind: 'expired' };
  }
  if (outcome.status === 'unavailable') return local;

  const name = fallback?.name ?? local.name;
  // The type is decided by our allowlist from the NAME, exactly as it is for
  // an in-memory file. What the server sent is advisory only.
  const mime = previewMimeFor(name, outcome.blob.type) ?? outcome.blob.type;
  return {
    name,
    mime,
    blob: outcome.blob,
    size: outcome.blob.size,
    kind: previewKindFor(name, mime),
  };
}

/**
 * The upload this message's Nth attachment came from, when it has one.
 *
 * Documents, videos and datasets get an id once their upload lands; a photo
 * never does (it is stored by the chat-media route and found through
 * `meta.images` instead), so `index` here counts among `meta.attachments`
 * only — never among the photos (RC-3a). No id, no rung: the ladder above
 * simply stops one step earlier.
 */
export function uploadRefFor(
  conversationId: string | null | undefined,
  message: {
    meta?: { attachments?: Array<{ id?: string; kind?: string; name?: string }> };
  },
  index: number,
): UploadRef | null {
  const att = message.meta?.attachments?.[index];
  if (!conversationId || !att?.id) return null;
  return { conversationId, uploadId: att.id };
}

/**
 * RC-3c (2026-10-02): `messages` with ONE attachment entry patched, found by
 * its `attachment_id` — on whichever user turn carries it, wherever that turn
 * now sits. The SAME array when no entry matches.
 *
 * Built for an upload that lands in the background, after the send has
 * moved on. Such a callback used to re-save the turn list it captured at
 * send — which by then had no answer in it — so a late landing shrank the
 * thread: the history PUT was refused (409), the store adopted the server's
 * copy, and the upload id it had come to record was lost. The caller now
 * reads the LATEST stored thread and patches only the entry that is its own.
 */
export function withAttachmentPatched(
  messages: ChatMessage[],
  attachmentId: string,
  patch: Partial<MessageAttachment>,
): ChatMessage[] {
  let changed = false;
  const out = messages.map((m) => {
    if (changed || m.role !== 'user') return m;
    const entries = m.meta?.attachments;
    const at = entries?.findIndex((a) => a.attachment_id === attachmentId) ?? -1;
    if (!entries || at === -1) return m;
    changed = true;
    const next = entries.slice();
    next[at] = { ...entries[at], ...patch };
    return { ...m, meta: { ...m.meta, attachments: next } };
  });
  return changed ? out : messages;
}

/* ==========================================================================
   NEW-10 / NEW-10A — reading a drag.

   The first version asked exactly one question — does `types` contain the
   string `Files`? — and, when the answer was no, returned without calling
   preventDefault. That is how a dragged file became `file:///…` typed into the
   composer: VS Code and several file managers describe a file as
   `text/uri-list` + `text/plain` and never say `Files` at all, so our handlers
   stood aside and the textarea did what a textarea does with dropped text.

   Sources disagree about which of `types`, `items` and `files` they populate,
   so all three are consulted, strongest evidence first, and a drop is
   classified once into a single intent the caller acts on.
   ========================================================================== */

/**
 * Is this drag carrying FILES?
 *
 * Asked on every drag event, because the answer decides whether we may take
 * the event over. Note the order: real `File` objects settle it outright;
 * `items[].kind` is the only witness available DURING a drag, when the bytes
 * are deliberately hidden from the page; `types` is the weakest and is checked
 * last precisely because trusting it alone was the bug.
 */
export function dragHasFiles(dt?: DataTransfer | null): boolean {
  if (!dt) return false;
  if (dt.files && dt.files.length > 0) return true;
  const items = dt.items ? Array.from(dt.items) : [];
  if (items.some((item) => item.kind === 'file')) return true;
  return Array.from(dt.types ?? []).includes('Files');
}

export interface DroppedFiles {
  files: File[];
  /** Dropped folders. Counted, not walked — see below. */
  directories: number;
}

/**
 * Identity for de-duplication.
 *
 * `items[i].getAsFile()` and `files[i]` may describe the same file through two
 * different File objects, so reference equality cannot be used. `lastModified`
 * is deliberately excluded: it is identical for two wrappers around one real
 * file, but differs for two `new File()` values built moments apart, which
 * would make this key useless in tests without making it safer in production.
 * Within a single drop, name + size + type is a sound identity.
 */
const fileKey = (f: File) => `${f.name}\u0000${f.size}\u0000${f.type}`;

/**
 * Every file in a drop, from both collections, with folders separated out.
 *
 * `items` is read first because it is the only place a directory can be
 * recognised, then `files` supplements it for sources that populate one and
 * not the other. The app has never uploaded folders and this is not the change
 * that adds it, so a dropped directory is counted and reported rather than
 * silently discarded (Chrome hands one over as a 0-byte File, which would
 * otherwise fail validation with a baffling complaint about its type).
 */
export function filesFromDrop(dt?: DataTransfer | null): DroppedFiles {
  const out: DroppedFiles = { files: [], directories: 0 };
  if (!dt) return out;
  const seen = new Set<string>();

  for (const item of dt.items ? Array.from(dt.items) : []) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    const file = item.getAsFile();
    if (entry?.isDirectory) {
      out.directories += 1;
      // Claim its key so the `files` pass below cannot re-add it as a file.
      if (file) seen.add(fileKey(file));
      continue;
    }
    if (!file || seen.has(fileKey(file))) continue;
    seen.add(fileKey(file));
    out.files.push(file);
  }

  for (const file of Array.from(dt.files ?? [])) {
    if (seen.has(fileKey(file))) continue;
    seen.add(fileKey(file));
    out.files.push(file);
  }
  return out;
}

/**
 * URI schemes that name something on a machine rather than on the web.
 *
 * A page cannot read these — that is browser security, not an oversight, and
 * nothing here tries to work around it by fetching them or handing the path to
 * a server. They are recognised only so the drop can be refused honestly
 * instead of being pasted into the prompt as text.
 */
const LOCAL_URI_SCHEMES = [
  'file:',
  'vscode-file:',
  'vscode-remote:',
  'vscode-userdata:',
  'vscode-webview:',
  'content:',
];

/** text/uri-list is a multi-line format whose `#` lines are comments. */
function firstUriLine(value: string): string {
  return (
    value
      .split(/[\r\n]+/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#')) ?? ''
  );
}

/**
 * Does this dragged text name a local file rather than a web resource?
 *
 * Deliberately conservative. Over-claiming here would break ordinary text and
 * link dragging, which must keep working everywhere in the app, so a bare path
 * has to look like a path — no whitespace — before it counts.
 */
export function isFileLikeUri(value: string): boolean {
  const first = firstUriLine(value);
  if (!first) return false;
  const lower = first.toLowerCase();
  if (LOCAL_URI_SCHEMES.some((scheme) => lower.startsWith(scheme))) return true;
  if (/\s/.test(first)) return false; // prose, not a path
  // A Windows drive letter parses as a URI scheme, so it is tested first.
  if (/^[a-zA-Z]:[\\/]/.test(first)) return true;
  if (/^\/[^/]/.test(first)) return true; // /home/user/report.pdf
  return first.startsWith('\\\\'); // \\server\share
}

function dragText(dt: DataTransfer): string {
  if (typeof dt.getData !== 'function') return '';
  try {
    return dt.getData('text/uri-list') || dt.getData('text/plain') || '';
  } catch {
    // getData throws outside a drop in some browsers; nothing to read.
    return '';
  }
}

/**
 * What a drop actually is, decided once.
 *
 * `ignore` is the only outcome the caller must NOT preventDefault on — it means
 * an ordinary text or web-link drag, whose default behaviour belongs to the
 * browser. Everything else is ours, which is what stops a URI reaching the
 * textarea.
 */
/* ------------------------------------------------- an INTERNAL drag (4B)

   Dragging a file OUT of the conversation and back into the composer is not
   the same problem as dragging one in from the desktop, and it must not be
   solved by pretending it is. The browser gives a page no way to put a real
   File into a drag it starts, so what travels is a REFERENCE — the message and
   the position — and the drop side turns that back into bytes through exactly
   the same ladder "Attach again" uses.

   The payload carries identity and nothing else. No filesystem path (a page
   could not read one anyway), no blob: URL (it would be dead by the time it
   was read, and it is a capability), no server path. And it never goes in
   `text/plain`: NEW-10A exists because a drag whose only readable part was
   text got typed into the prompt, and a JSON blob appearing in someone's
   message box would be the same bug wearing a different hat. */

/** The private type. A drag not carrying it is not one of ours. */
export const INTERNAL_ATTACHMENT_MIME = 'application/x-techsara-attachment';

export interface InternalAttachmentRef {
  messageId: string;
  index: number;
  /** RC-3a: a photo's index counts among the photos (see AttachmentSpace). */
  space?: 'image';
}

/** Put a sent attachment onto a drag. Returns false if the drag can't take it. */
export function writeInternalAttachment(
  dt: DataTransfer | null | undefined,
  ref: InternalAttachmentRef,
): boolean {
  if (!dt || typeof dt.setData !== 'function') return false;
  try {
    dt.setData(INTERNAL_ATTACHMENT_MIME, JSON.stringify(ref));
    dt.effectAllowed = 'copy';
    return true;
  } catch {
    return false;
  }
}

/** Read one back, or null when this drag is not ours / is malformed. */
export function readInternalAttachment(
  dt: DataTransfer | null | undefined,
): InternalAttachmentRef | null {
  if (!dt || typeof dt.getData !== 'function') return null;
  let raw = '';
  try {
    raw = dt.getData(INTERNAL_ATTACHMENT_MIME) || '';
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const { messageId, index, space } = parsed as Record<string, unknown>;
    // Both are used to index our own in-memory store, so both are validated
    // rather than trusted: this string arrives from a DataTransfer, and a page
    // does not get to assume it wrote everything it reads.
    if (typeof messageId !== 'string' || !messageId) return null;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      return null;
    }
    return space === 'image' ? { messageId, index, space } : { messageId, index };
  } catch {
    return null;
  }
}

/** Is this drag carrying one of our own attachments? */
export function dragHasInternalAttachment(
  dt?: DataTransfer | null,
): boolean {
  if (!dt) return false;
  // `types` is the only witness available DURING a drag — getData is empty
  // until the drop in every browser that follows the spec.
  return Array.from(dt.types ?? []).includes(INTERNAL_ATTACHMENT_MIME);
}

export type DropIntent =
  | { action: 'files'; files: File[]; directories: number }
  | { action: 'directories'; directories: number }
  /** 4B: one of our own sent attachments, by reference. */
  | { action: 'internal'; ref: InternalAttachmentRef }
  | { action: 'file-uri'; uri: string }
  | { action: 'ignore' };

export function dropIntent(dt?: DataTransfer | null): DropIntent {
  if (!dt) return { action: 'ignore' };
  const { files, directories } = filesFromDrop(dt);
  // Real bytes always win. A source that offers both a File and a link to it
  // is offering one file twice, and the File is the half we can actually use.
  if (files.length) return { action: 'files', files, directories };
  if (directories > 0) return { action: 'directories', directories };

  // 4B, and deliberately AFTER real files: a drag carrying both is a file the
  // OS is offering, and the bytes in hand always beat a reference we would
  // have to go and resolve.
  const internal = readInternalAttachment(dt);
  if (internal) return { action: 'internal', ref: internal };

  const text = dragText(dt);
  if (!text) return { action: 'ignore' };
  if (isFileLikeUri(text)) return { action: 'file-uri', uri: text };
  // A drag that ADVERTISED files and then produced none: whatever link it also
  // carried stands in for the file, so it is not text the user meant to type.
  if (dragHasFiles(dt)) return { action: 'file-uri', uri: text };
  return { action: 'ignore' };
}

/** Test seam. */
export function clearAttachments(): void {
  sent.clear();
  held.clear();
}
