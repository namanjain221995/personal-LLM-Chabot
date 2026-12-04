'use client';

/**
 * Message rendering (§9): quiet right-aligned user bubbles; full-width
 * assistant rows (no bubble) with markdown, streaming caret, pre-first-token
 * shimmer, "Stopped" marker, inline error rows with Retry, and a
 * ChatGPT-style icon action row (2026-08-05): copy · like · dislike · try
 * again, plus a "Sources" book button that opens the right-side
 * ActivityPanel (thinking + web research + time taken). Thinking and
 * research render inline only WHILE streaming; finished answers keep them
 * behind the Sources button instead.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '@/lib/types';
import type { VersionInfo } from '@/lib/branching';
import { parseClarification } from '@/lib/clarification';
import { ClarificationRecord } from './ClarificationCard';
import { Loader } from './Loader';
import { LiveStatus } from './LiveStatus';
import { MemoryDialog } from './MemoryPanel';
import { ReasoningStar } from './ReasoningStar';
import { SalesforceSourceLine } from './SalesforceSourceLine';
import {
  loadFeedback,
  saveFeedback,
  toggleFeedback,
  type MessageFeedback,
} from '@/lib/feedback';
import { keepsCitations, linkCitations, stripCitations } from '@/lib/citations';
import {
  attachmentFile,
  mediaKindFor,
  previewKindFor,
  resolveAttachmentAsync,
  streamedPlayerFor,
  uploadRefFor,
  writeInternalAttachment,
  fileBadgeFor,
  resolveAttachment,
  type AttachmentSpace,
  type ResolvedAttachment,
} from '@/lib/attachments';
import {
  chatMediaUrl,
  localImagesOf,
  storedImagesOf,
  thumbBox,
  type MediaRef,
} from '@/lib/chatMedia';
import type { MessageImage } from '@/lib/types';
import { AttachmentPreview, type ServerPreviewLoaders } from './AttachmentPreview';
import { fetchDocumentText, fetchUploadProfile } from '@/lib/previewData';
import { summaryFromProfile } from '@/lib/myfiles';
import { AgentTimeline } from './AgentTimeline';
import { ActivityPanel } from './ActivityPanel';
import { AnswerModelLabel } from './AnswerModelLabel';
import { countSources, ResearchPanel } from './ResearchPanel';
import { Markdown } from './Markdown';
import { PastedChip } from './PastedChip';
import { QuotedContext } from './QuotedContext';
import { ProofDrawer } from './ProofDrawer';
import { ChartView } from './ChartView';
import { ChartStreamingContext } from './chart/ChartStreamingContext';
import { ArtifactCards, type OpenArtifact } from './artifacts/ArtifactCards';
import { CopyButton } from './CopyButton';
import { ReasoningAccordion } from './ReasoningAccordion';
import { continuationNotice, friendlyError, trimNotice } from '@/lib/errors';
import { copyForCategory } from '@/lib/errorTypes';
import {
  IconAlert,
  IconBook,
  IconChevronRight,
  IconFileText,
  IconPencil,
  IconRefresh,
  IconThumbDown,
  IconThumbUp,
  IconPlay,
} from './icons';

/**
 * The message action row, shared by both roles so they cannot drift apart.
 *
 * Assistant rows pin the LAST answer's actions open; every other row — and
 * every user row — reveals them on hover or keyboard focus. Same classes,
 * same spacing, same reveal, whoever sent the message.
 */
const ACTION_ROW =
  'mt-1.5 flex items-center gap-0.5 transition-opacity duration-ts';
/**
 * `focus-within` twice, on purpose: once for the row itself (tabbing onto Edit
 * reveals the row it lives in) and once for the whole message group, so
 * focusing an ATTACHMENT CARD reveals the same row a mouse would. Without the
 * group form, a keyboard user on a file-only turn is standing on the card with
 * the actions still at opacity 0 until they tab past them blind.
 */
const ACTION_ROW_HIDDEN =
  'opacity-0 focus-within:opacity-100 group-focus-within/msg:opacity-100 group-hover/msg:opacity-100';
/**
 * `‹ 2 / 2 ›` — which version of an edited turn is on screen.
 *
 * Deliberately tiny and quiet: it sits in the message's existing action row,
 * borrows its icon button styling, and adds no new spacing or colour of its
 * own. An end of the range simply disables its arrow rather than hiding it,
 * so the control does not change width as you move through versions.
 */
function VersionNav({
  versions,
  onSelect,
}: {
  versions: VersionInfo;
  onSelect: (parent: string, id: string) => void;
}) {
  const step = (target: string | undefined) => () => {
    if (target) onSelect(versions.parent, target);
  };
  return (
    <span className="mr-0.5 inline-flex items-center gap-0.5 text-xs text-muted">
      <button
        type="button"
        onClick={step(versions.previous)}
        disabled={!versions.previous}
        aria-label="Previous version"
        title="Previous version"
        className={VERSION_ARROW}
      >
        <IconChevronRight size={14} className="rotate-180" />
      </button>
      <span aria-live="polite" className="tabular-nums">
        {versions.number} / {versions.total}
      </span>
      <button
        type="button"
        onClick={step(versions.next)}
        disabled={!versions.next}
        aria-label="Next version"
        title="Next version"
        className={VERSION_ARROW}
      >
        <IconChevronRight size={14} />
      </button>
    </span>
  );
}

const VERSION_ARROW =
  'rounded p-1 text-icon transition-colors duration-ts hover:bg-surface-2 hover:text-ink disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent';

/** The ghost icon button used by every action in that row. */
const ACTION_BUTTON =
  'rounded-lg p-2 text-icon transition-colors duration-ts hover:bg-surface-2 hover:text-ink';

/** The inline editor grows with its text, then scrolls (~12 rows). */
const EDIT_MAX_HEIGHT = 288;
/** Cancel · Send under the inline editor — ChatGPT's pill pair. */
const EDIT_BUTTON =
  'rounded-full px-4 py-1.5 text-sm font-medium transition-all duration-ts';

/**
 * NEW-09 / NEW-09A: an attachment on a sent message, as a control that
 * PREVIEWS it.
 *
 * Everything here used to be a `<span>` and an `<img>` — no role, no focus, no
 * handler — so the most obvious gesture in the thread, clicking the file you
 * just sent, did nothing at all. A native `<button>` is the fix and not a
 * detail of it: it brings the mouse, Enter, Space, the focus ring and the
 * screen-reader announcement along in one step.
 *
 * NEW-09A corrected what the button DOES. It used to open a tab or, for
 * anything a browser cannot render, save the file — and manual testing found
 * both spellings putting attachments in the Downloads tray. It now opens an
 * in-app dialog and nothing else. There is no path from this card to a
 * download, which is why the click handler resolves bytes and sets state
 * rather than touching `window` at all.
 *
 * 2026-09-02: the visible "Attach again" button that sat under the card was
 * removed on owner request. Only the button went — the card is still the drag
 * SOURCE for re-attaching (`draggable` + `onDragStart` below), and ChatApp's
 * `reuseAttachment` is still the single handler behind every internal drop.
 */
function OpenableAttachment({
  messageId,
  index,
  name,
  dataUrl,
  className,
  onReuse,
  upload,
  media,
  space = 'file',
  rail,
  loaders,
  children,
}: {
  messageId: string;
  index: number;
  /** What to call the file in the accessible name. */
  name: string;
  /**
   * 2026-10-02: the rail the file travelled on (`meta.attachments[i].kind`).
   * Only `video` matters: such a file opens in a player even when its name
   * does not say what it is.
   */
  rail?: string;
  /** The message's own persisted preview, when it has one (images do). */
  dataUrl?: string;
  /**
   * 2026-10-02: a photo the server stores — opened at full size from there
   * when this tab holds neither the file nor a preview of it.
   */
  media?: MediaRef | null;
  /** RC-3a: which list `index` counts in — photos and files are separate. */
  space?: AttachmentSpace;
  className: string;
  /**
   * PHASE 4A/4B — can this file be put back in the composer?
   *
   * Read as a CAPABILITY FLAG, not as a click handler: the visible "Attach
   * again" button this used to render was removed on owner request
   * (2026-09-02), leaving the internal drag as the gesture. Its presence is
   * still what makes the card `draggable` and what lets `onDragStart` write
   * the reference, so omitting it (previews, tests) correctly leaves a row
   * that cannot offer to fill a composer that is not there. Keep it wired:
   * deleting it would silently make every historical card undraggable.
   */
  onReuse?: () => void;
  /** PHASE 3: where the bytes can be fetched from, when this is an upload. */
  upload?: ReturnType<typeof uploadRefFor>;
  /**
   * PHASE 4C — where to ask for a preview a browser cannot render itself.
   * Absent (no conversation behind this row) the dialog keeps its honest
   * "no preview" card, exactly as before.
   */
  loaders?: ServerPreviewLoaders;
  children: React.ReactNode;
}) {
  // Resolved on click, not on render: reading the store during render would
  // mint nothing but would tie the row to a mutable module-level map.
  const [source, setSource] = useState<ResolvedAttachment | null>(null);
  const label = `${name} — preview`;

  /**
   * PHASE 3/4C. Opening a card is now allowed to go to the network, because
   * after a reload that is the only place the bytes are — this used to report
   * a file the server was still holding as "no longer available".
   *
   * A format with its OWN server-backed preview (a workbook's profile, a
   * document's extracted text) skips the byte fetch entirely: the dialog is
   * about to ask for something smaller and more useful, and downloading 50 MB
   * of .xlsx to then not read it would be pure waste.
   *
   * 2026-10-02 (CONTRACT §10), the same rule for everything else:
   *   · a video or audio file is PLAYED, by URL — the player streams byte
   *     ranges as it plays, and this fetches nothing (it used to pull the
   *     whole file, up to 4 GB, into a Blob to then say "no preview");
   *   · a format the dialog cannot draw from bytes at all (.zip, .pptx,
   *     .html, .parquet) is not downloaded just to say so;
   *   · a PDF or text file still fetches its bytes, and only if those are
   *     gone does the dialog fall back to the text the chat read (`loaders`).
   */
  function open() {
    const player = streamedPlayerFor(name, upload, rail);
    if (player) {
      setSource(player);
      return;
    }
    const local = resolveAttachment(messageId, index, { name, dataUrl, space });
    // A stored photo is drawable whatever it is called ("Attached image 1").
    const drawable = Boolean(media) || previewKindFor(name) !== 'none';
    if (!drawable && local.kind === 'unavailable' && !mediaKindFor(name)) {
      // No bytes here, and none would help: what the dialog can say about a
      // .zip is the same on every device, so it is not blamed on this one.
      // (A video with no upload id yet keeps `unavailable`: it may play once
      // its upload lands.) A .xlsx or .docx still gets its server preview —
      // the dialog asks for it on `none` exactly as on `unavailable`.
      setSource({ ...local, kind: 'none' });
      return;
    }
    if (!drawable || local.kind !== 'unavailable' || (!upload && !media)) {
      setSource(local);
      return;
    }
    setSource({ ...local, kind: 'loading' });
    void resolveAttachmentAsync(messageId, index, {
      name,
      dataUrl,
      upload,
      media,
      space,
    }).then(setSource);
  }
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={label}
        // 4B: the card is the drag SOURCE. A <button> is not draggable by
        // default, which is why dragging one previously did nothing at all.
        draggable={Boolean(onReuse)}
        onDragStart={(e) => {
          if (!onReuse) return;
          // Identity only — never a path, a blob: URL, or anything in
          // text/plain (NEW-10A: a drag whose readable part was text got
          // typed into the prompt).
          const ref = space === 'image'
            ? { messageId, index, space }
            : { messageId, index };
          if (!writeInternalAttachment(e.dataTransfer, ref)) {
            e.preventDefault();
          }
        }}
        onClick={open}
        className={className}
      >
        {children}
      </button>
      {source && (
        <AttachmentPreview
          source={source}
          onClose={() => setSource(null)}
          {...(loaders ?? {})}
        />
      )}
    </>
  );
}

/** A photo card's own classes: the local preview's frame, plus its focus ring. */
const IMAGE_CARD =
  'block rounded-ts focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

/**
 * The fixed box a stored photo takes when its turn recorded no pixel size: a
 * square the height of every other thumbnail, cropped to fill. It cannot
 * shift either, it is merely less faithful to the photo's shape.
 */
const SQUARE_BOX = { width: '160px', height: '160px', maxWidth: '100%' } as const;

/**
 * 2026-10-02 (chat media): a photo this device never held, shown from the
 * server's copy (docs/chat-media/CONTRACT.md §10).
 *
 * Fast is the whole brief, and each attribute below is part of it:
 *   · the THUMBNAIL (long edge 512 px), never the original, in the bubble;
 *   · `loading="lazy"`: a long chat fetches only what scrolls into view;
 *   · `decoding="async"`: decoding never holds up the frame that paints it;
 *   · the box is sized from the stored width and height BEFORE a byte
 *     arrives (`thumbBox`), so nothing below it moves when it lands;
 *   · the URL is stable and immutable, so the browser's cache serves every
 *     later view without a request.
 *
 * A 404 or 410 becomes an "Image unavailable" tile of the same size — after
 * three retries, 2, 6 and 15 seconds apart: the orchestrator stores a sent
 * photo in the background, behind the turn, and a second device polling the
 * chat can see the reference before the row lands. Five large photos on a
 * busy server take longer than one two-second retry covered. Each retry has
 * its own URL (`&retry=N`, dropped by the proxy), so no cached failure
 * answers it.
 */
const STORED_IMAGE_RETRY_MS = [2_000, 6_000, 15_000] as const;

function StoredImage({
  messageId,
  index,
  image,
  media,
  onReuse,
}: {
  messageId: string;
  index: number;
  image: MessageImage;
  media: MediaRef;
  onReuse?: () => void;
}) {
  const [state, setState] = useState<'loading' | 'shown' | 'retrying' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (state !== 'retrying') return;
    const timer = window.setTimeout(() => {
      setAttempt((n) => n + 1);
      setState('loading');
    }, STORED_IMAGE_RETRY_MS[attempt] ?? 0);
    return () => window.clearTimeout(timer);
  }, [state, attempt]);

  const alt = `Attached image ${index + 1}`;
  const box = thumbBox(image) ?? SQUARE_BOX;
  if (state === 'failed') {
    return (
      <div
        role="img"
        aria-label={`${alt} — unavailable`}
        data-testid="stored-image-unavailable"
        style={box}
        className="flex flex-col items-center justify-center gap-1 rounded-ts border border-dashed border-border bg-surface-2 px-2 text-center text-xs text-muted"
      >
        <IconAlert size={14} className="shrink-0 text-faint" />
        <span>Image unavailable</span>
      </div>
    );
  }
  const src = chatMediaUrl(media, 'thumb');
  return (
    <OpenableAttachment
      messageId={messageId}
      index={index}
      name={image.name ?? alt}
      media={media}
      space="image"
      onReuse={onReuse}
      className={IMAGE_CARD}
    >
      {/* A same-origin URL with its own cache lifetime — next/image would
          only add a second, server-side copy of a private photo. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={attempt === 0 ? src : `${src}&retry=${attempt}`}
        alt={alt}
        width={image.width}
        height={image.height}
        loading="lazy"
        decoding="async"
        data-testid="stored-image"
        style={box}
        onLoad={() => setState('shown')}
        onError={() =>
          setState(attempt < STORED_IMAGE_RETRY_MS.length ? 'retrying' : 'failed')
        }
        className={`rounded-ts border border-border bg-surface-2 object-cover ${
          state === 'retrying' ? 'opacity-0' : ''
        }`}
      />
    </OpenableAttachment>
  );
}

/**
 * PHASE 4C — where a preview should ask for what the browser cannot read.
 *
 * Chosen by EXTENSION, like every other classification in this feature: a
 * workbook comes from the profile the orchestrator stored at upload time, a
 * .docx from the text it extracted with the standard library. Anything else
 * gets no loader at all, which is what keeps the honest "no preview" card for
 * .zip, .parquet and the executable formats — they are not merely unhandled
 * here, they are deliberately unreachable.
 *
 * Returns undefined without a conversation to ask about, so a row rendered
 * outside a chat behaves exactly as it did before this existed.
 *
 * 2026-10-02 (CONTRACT §10): the same two sources are now also the FALLBACK
 * for a file the dialog draws from bytes, once those bytes turn out to be
 * gone — a PDF or text document reads as the text the chat read from it, and
 * a CSV dataset as the table the server profiled. The dialog asks only then
 * (AttachmentPreview runs a loader for `expired` and `unavailable`, never
 * over a PDF it can show). The formats above stay unreachable: nothing here
 * is offered for a name `previewKindFor` answers `none` for, .xlsx and .docx
 * aside.
 */
function serverPreviewLoaders(
  conversationId: string | null,
  message: ChatMessage,
  index: number,
  name: string,
): ServerPreviewLoaders | undefined {
  if (!conversationId) return undefined;
  const rail = message.meta?.attachments?.[index]?.kind;
  const drawable = previewKindFor(name) !== 'none';
  if (/\.xlsx$/i.test(name) || (rail === 'dataset' && drawable)) {
    const upload = uploadRefFor(conversationId, message, index);
    if (!upload) return undefined;
    return {
      loadWorkbook: async (signal) => {
        const found = await fetchUploadProfile(
          upload.conversationId,
          upload.uploadId,
          signal,
        );
        if (!found) return { value: null };
        // The profile is a database row and OUTLIVES the bytes, so a swept
        // workbook still previews from it. This used to return null for an
        // `expired` row, and the dialog then blamed "this browser session";
        // the flag now goes with the summary, and the dialog says the file
        // itself is gone.
        return {
          value: summaryFromProfile(found.profile, found.filename || name),
          expired: found.expired,
        };
      },
    };
  }
  if (/\.docx$/i.test(name) || (rail !== 'dataset' && rail !== 'video' && drawable)) {
    // A small document rides INSIDE the chat request and its upload is best
    // effort, so on another device (or after the sweep) a PDF may have no
    // bytes anywhere — but the chat stored the text it read, by name.
    return {
      loadDocumentText: async (signal) => ({
        value: await fetchDocumentText(conversationId, name, signal),
      }),
    };
  }
  return undefined;
}

/**
 * H-01: what a dataset turn is doing right now.
 *
 * Lives on the ROW rather than on the message because it describes an
 * in-flight request, not the message itself — it must never be persisted, and
 * it must survive the stream manager replacing every message object.
 */
export type UploadStatus = 'uploading' | 'failed';

/**
 * 2026-09-10: what the row must SAY about the send this turn belongs to —
 * the "What the person sees" table of docs/upload-reliability/CONTRACT.md.
 *
 * The kinds are deliberately not one flag. "Never sent", "the server is
 * working on it", "the connection died and we are resuming" and "we cannot
 * reach the server to find out" were all rendered as the same red notice,
 * and three of the four were wrong — the state and the sentence are the same
 * decision, so they are made together, once, by the host (ChatApp's
 * `userTurnView`).
 */
export type UserTurnKind =
  | 'unsent'
  | 'working'
  | 'interrupted'
  /** Held for the main model's recovery (CONTRACT §8.3) — waiting, not lost. */
  | 'queued'
  | 'failed'
  | 'status_unknown';

export interface UserTurnView {
  kind: UserTurnKind;
  /** Files this turn names whose bytes never reached the server. */
  missing: string[];
  /** Files that DID land — the server has them, and may have analysed them. */
  kept: string[];
  /** Can the same question go out again as it stands? */
  canResend: boolean;
  /** The safe public sentence for a failure, when there is one. */
  reason?: string;
  /** An interrupted turn whose reconnect is actively running. */
  resuming?: boolean;
}

function MessageRowImpl({
  message,
  isLast,
  onRegenerate,
  onShowSummary,
  onRetry,
  uploadStatus = null,
  turn = null,
  onStopTurn,
  onSendWithLanded,
  versions = null,
  onSelectVersion,
  onEditStart,
  editing = false,
  onEditCancel,
  onEditSubmit,
  onFeedback,
  clarificationPending = false,
  clarificationAnswer = '',
  onReuseAttachment,
  conversationId = null,
  legacyPhoto = false,
  serverImages = null,
  onOpenArtifact,
  activeArtifactKey = null,
  onEditArtifact,
}: {
  message: ChatMessage;
  isLast: boolean;
  onRegenerate: () => void;
  /** Opens the read-only rolling-summary panel (compaction notice). */
  onShowSummary?: () => void;
  onRetry: () => void;
  /**
   * H-01: the dataset attached to this turn is still uploading, or failed.
   *
   * A dataset does not travel in the chat request — it streams to /api/upload
   * first — so the turn can sit on screen for a long time with nothing
   * happening yet. Without this the thread showed a question and no sign that
   * anything was in progress, which read as a frozen app.
   */
  uploadStatus?: UploadStatus | null;
  /**
   * 2026-09-10: what became of this turn's send, when there is anything to
   * say. Null for every turn that is simply part of the transcript.
   *
   * The row NEVER decides this for itself: whether a send is lost, running,
   * resuming or merely unknown is a fact about the server and about this
   * tab's knowledge of it, and inferring it from what is on screen is the bug
   * this whole exercise exists to remove.
   */
  turn?: UserTurnView | null;
  /** Stop the generation this turn is waiting on (the `working` state). */
  onStopTurn?: () => void;
  /**
   * Send an unsent turn with only the attachments that reached the server —
   * the explicit choice offered when one file of several never landed. It is
   * a different action from Send now on purpose: the ordinary resend refuses
   * a turn with a missing file rather than quietly asking about less.
   */
  onSendWithLanded?: () => void;
  /**
   * "Edit" on a USER message: rewrite it IN PLACE, ChatGPT-style.
   *
   * The pencil swaps the bubble for a textarea seeded with the exact text,
   * over a Cancel · Send pair. This IS the destructive path the old
   * composer-prefill version deliberately avoided — sending really does
   * replace this turn and discard every turn after it — so the host owns the
   * state: it confirms when turns would be lost, drives the server's truncate
   * endpoint, and keeps at most one editor open. Omitting `onEditStart`
   * (previews, tests) hides the control and leaves the row read-only.
   */
  onEditStart?: () => void;
  /**
   * The alternatives of this turn, when it has more than one.
   *
   * Editing a message adds a version beside it instead of replacing it, so a
   * turn can have several. null — the usual case — renders no control at all:
   * `1 / 1` is not a navigator.
   */
  versions?: VersionInfo | null;
  /** Show a different version. Pure view selection — see ChatApp. */
  onSelectVersion?: (parent: string, id: string) => void;
  /** Is THIS row the one open for editing? Owned by the host. */
  editing?: boolean;
  /** Close the editor and change nothing at all. */
  onEditCancel?: () => void;
  /** Commit the rewrite. Always trimmed and non-empty. */
  onEditSubmit?: (text: string) => void;
  /**
   * Is THIS message's question the one the thread is waiting on?
   *
   * Computed by the parent from the whole thread (`cardState`), because a
   * message cannot know what came after it. A live question renders NOTHING
   * here: it is a temporary control and it belongs to the composer. Only an
   * answered one leaves a record behind.
   */
  clarificationPending?: boolean;
  /** What was chosen, for the record of an answered question. */
  clarificationAnswer?: string;
  /** Persist a thumb server-side. Omitted in contexts with no store
   *  (previews, tests), where the localStorage fallback still applies. */
  onFeedback?: (feedback: MessageFeedback | null) => void;
  /**
   * PHASE 4A/4B: put the Nth attachment of this turn back in the composer.
   *
   * Omitted in contexts with no composer (previews, tests), which is what
   * makes those rows' cards undraggable — a row cannot offer to fill an input
   * that is not there. The host's `reuseAttachment` is still reached on every
   * internal drop; this prop is what tells the card it may start such a drag.
   */
  onReuseAttachment?: (index: number, space?: 'image') => void;
  /**
   * PHASE 4C: which conversation this row belongs to, so a preview can ask the
   * server for a workbook profile or a document's extracted text. null (a row
   * rendered outside a chat) simply means no server-backed preview.
   *
   * 2026-10-02: also where a turn's stored photos are shown from. Without one
   * a photo this device never held has no URL, and the row shows nothing for
   * it — exactly what it showed before photos were stored.
   */
  conversationId?: string | null;
  /**
   * 2026-10-02: this turn's photo was sent before photos were stored, and
   * this device does not hold it (no `meta.images`, no local bytes, and the
   * answer below came from the vision route). Decided by the host, which can
   * see the NEXT message — a row cannot (lib/chatMedia showsLegacyPhotoNote).
   */
  legacyPhoto?: boolean;
  /**
   * 2026-10-03 (STORE-ALWAYS §2): the photos the server stored for this turn
   * by itself (`ix-<intent>-<index>`), found by the host in the chat's list,
   * for a turn sent by a page too old to write `meta.images`. Shown exactly
   * like `meta.images` until the host has written them there. Used only when
   * the turn has no references of its own; must be STABLE (the row is
   * memoised).
   */
  serverImages?: MessageImage[] | null;
  /**
   * 2026-09-11 (Artifact Studio): open a generated file in ChatApp's side
   * panel. Omitted in contexts with no panel (previews, tests), where the
   * cards still render and Download still works — Open then does nothing
   * visible, which is the honest behaviour of a control with no host.
   */
  onOpenArtifact?: OpenArtifact;
  /**
   * The key (lib/artifacts.ts fileKey — the file id, or the legacy
   * derivation) of the FILE the panel is showing, to mark its card. One
   * card per file since 2026-09-12 (CONTRACT-2 §9), so the mark is per
   * file too.
   */
  activeArtifactKey?: string | null;
  /**
   * AS3: the host's send for "Edit with a prompt" and "Restore vN" — a
   * normal chat turn carrying `artifact_id`. Omitted where there is no chat
   * host (previews, tests): the cards then hide both controls instead of
   * showing a button that does nothing. Must be STABLE (the row is memoised).
   */
  onEditArtifact?: (artifactId: string, text: string) => void;
}) {
  // Hooks live above the user-bubble early return (rules of hooks).
  const [activityOpen, setActivityOpen] = useState(false);
  // B11: the "Memory updated" chip opens the memory panel. Focus goes back to
  // the chip on close, so a keyboard user lands where they left.
  const [memoryOpen, setMemoryOpen] = useState(false);
  const memoryChipRef = useRef<HTMLButtonElement>(null);
  const closeMemory = useCallback(() => {
    setMemoryOpen(false);
    memoryChipRef.current?.focus({ preventScroll: true });
  }, []);
  /**
   * The answer as it is DISPLAYED: [n] markers removed (the numbered sources
   * live in the ActivityPanel; the stored content keeps them).
   *
   * Computed once per content change rather than twice per render. It is used
   * by the markdown body and by Copy, and `stripCitations` is two nested
   * regex splits over the whole answer — on the streaming row that was two
   * full scans of a growing answer on every single frame.
   */
  // Memoised because this runs on every streamed frame (l-6), and
  // conditional because a Deep Research report keeps its citations where a
  // chat answer sheds them. `sources` is read for the link targets, so it
  // belongs in the dependencies: a report whose sources arrive with the final
  // meta must re-render with them.
  const displayText = useMemo(
    () =>
      keepsCitations(message.meta?.route)
        ? linkCitations(message.content, message.meta?.sources ?? [])
        : stripCitations(message.content),
    [message.content, message.meta?.route, message.meta?.sources],
  );
  // The SERVER's value wins when the message has one: it is the copy that
  // survives a reload. localStorage is the fallback for messages that have
  // not been stored yet (and for anything rendering without a store), which
  // is also the whole reason thumbs used to disappear on refresh — a
  // rehydrated message is keyed differently from the live one it replaced.
  const [feedback, setFeedback] = useState<MessageFeedback | null>(() => {
    if (message.feedback === 'up' || message.feedback === 'down') {
      return message.feedback;
    }
    if (message.feedback === null) return null;
    return typeof window === 'undefined'
      ? null
      : loadFeedback(window.localStorage, message.id);
  });

  // A conversation loaded after this row first rendered (or refreshed by a
  // detached generation) brings the stored thumb with it.
  useEffect(() => {
    if (message.feedback === 'up' || message.feedback === 'down') {
      setFeedback(message.feedback);
    } else if (message.feedback === null) {
      setFeedback(null);
    }
  }, [message.feedback]);

  function onThumb(kind: MessageFeedback) {
    const next = toggleFeedback(feedback, kind);
    setFeedback(next);
    // Keep writing localStorage: it is what covers a message with no server
    // row yet, and it costs nothing for one that has one.
    saveFeedback(window.localStorage, message.id, next);
    onFeedback?.(next);
  }

  /**
   * The inline editor's own text: seeded from the message when the pencil
   * opens it, dropped when it closes. Re-opening therefore always starts from
   * what was actually sent, never from an abandoned half-edit.
   */
  const [editDraft, setEditDraft] = useState('');
  const editRef = useRef<HTMLTextAreaElement>(null);
  /** Armed when the editor opens; consumed once the seeded text has landed. */
  const focusOnOpen = useRef(false);

  // Opening seeds the box from the message; closing empties it. Keyed on
  // `editing` ALONE — `message.content` must not be a dependency or a
  // re-render mid-edit (a sibling stream tick, a history refresh) would throw
  // away what is being typed. Seeding here rather than in the click handler
  // is what makes the row a real controlled component: whoever opens it, the
  // box is correct.
  useEffect(() => {
    setEditDraft(editing ? (message.content ?? '') : '');
    if (editing) focusOnOpen.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const autogrowEdit = useCallback((ta: HTMLTextAreaElement | null) => {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, EDIT_MAX_HEIGHT)}px`;
    ta.style.overflowY = ta.scrollHeight > EDIT_MAX_HEIGHT ? 'auto' : 'hidden';
  }, []);

  // Size, focus and drop the caret after the last character — deferred to the
  // render AFTER the seed lands. `value` is React state, so doing this when
  // the node mounts would measure and select against a textarea React has not
  // written the text into yet, parking the caret at position 0.
  useEffect(() => {
    if (!focusOnOpen.current) return;
    const ta = editRef.current;
    if (!ta) return;
    focusOnOpen.current = false;
    autogrowEdit(ta);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, [editDraft, autogrowEdit]);

  function beginEdit() {
    onEditStart?.();
  }

  function commitEdit() {
    const next = editDraft.trim();
    // An empty box is not an edit — Cancel is how you back out of one. What
    // an UNCHANGED text means is the host's call; it gets the trimmed string.
    if (!next) return;
    onEditSubmit?.(next);
  }

  if (message.role === 'user') {
    /**
     * What the action row is FOR decides when it appears — and it is not
     * "there is text here".
     *
     * It was, and that was the bug: `Boolean(userText.trim())` meant a turn
     * made only of files got no row, so someone who attached two documents
     * and forgot to type the question had no way back to it. That is the one
     * case where Edit matters most, because the missing prompt is precisely
     * what they returned to add.
     *
     * The predicate is now about the TURN rather than its prose, and it has
     * to name every way this row already renders an attachment further up:
     * the two image spellings, `pdfName` for a lone document or dataset, and
     * `meta.attachments` for the multi-document case. Pasted blocks count for
     * the same reason files do — a paste-only turn is a real turn with a
     * missing instruction.
     *
     * COPY is deliberately NOT part of this. It still means "copy what I
     * wrote", so it stays tied to the text; a Copy button on a fileonly turn
     * would either do nothing or have to invent a meaning for copying a file,
     * and neither is a thing to ship. See `rowHasSomething` below, which keeps
     * an empty row from rendering when Edit is the only candidate and the host
     * has not offered one.
     */
    const userText = message.content ?? '';
    const hasText = Boolean(userText.trim());
    // 2026-10-02: a turn's photos are this device's own bytes when it still
    // has them (instant, and the only copy of a photo sent before photos were
    // stored), otherwise the server's copies through `meta.images`.
    const localUrls = localImagesOf(message);
    const ownRefs = storedImagesOf(message);
    const storedImages = ownRefs.length ? ownRefs : (serverImages ?? []);
    const hasAttachments = Boolean(
      localUrls.length ||
        storedImages.length ||
        message.pdfName ||
        message.meta?.attachments?.length,
    );
    const hasPasted = Boolean(message.meta?.pasted?.length);
    const turnIsActionable = hasText || hasAttachments || hasPasted;
    // Every control this row can hold. Without this an attachment-only turn
    // rendered outside a chat (previews, tests) would emit an empty flex box
    // with margin — invisible, but real, and it would move the layout.
    const rowHasSomething =
      hasText || Boolean(onEditStart) || Boolean(versions && onSelectVersion);
    const showUserActions = turnIsActionable && rowHasSomething;
    return (
      // `group/msg` only marks the hover scope — it paints nothing. The
      // bubble below is untouched.
      <div className="group/msg flex justify-end">
        {/* The editor needs room to be typed in, so it takes the full thread
            width; the sent bubble keeps hugging its own text. */}
        <div className={editing ? 'w-full' : 'max-w-[85%] sm:max-w-[70%]'}>
          {localUrls.length > 0 ? (
            <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
              {/* 2026-08-05: several images per turn (any number since 2026-10-03) — `imageDataUrls` when
                  several, the legacy single `imageDataUrl` otherwise.
                  data: URL previews — next/image can't optimize these. */}
              {localUrls.map((url, i) => {
                // The real filename when this tab still holds the file, then
                // the name the turn recorded, then the position. Photos count
                // in their OWN index space (RC-3a): photo 0 and document 0
                // are different files.
                const held = attachmentFile(message.id, i, 'image');
                const name =
                  held?.name ?? storedImages[i]?.name ?? `Attached image ${i + 1}`;
                return (
                  <OpenableAttachment
                    key={i}
                    messageId={message.id}
                    index={i}
                    name={name}
                    dataUrl={url}
                    space="image"
                    onReuse={
                      onReuseAttachment ? () => onReuseAttachment(i, 'image') : undefined
                    }
                    className={IMAGE_CARD}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={url}
                      alt={`Attached image ${i + 1}`}
                      className="max-h-40 rounded-ts border border-border object-cover"
                    />
                  </OpenableAttachment>
                );
              })}
            </div>
          ) : storedImages.length > 0 && conversationId ? (
            <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
              {storedImages.map((image, i) => (
                <StoredImage
                  key={`${image.attachment_id}-${i}`}
                  messageId={message.id}
                  index={i}
                  image={image}
                  media={{ conversationId, attachmentId: image.attachment_id }}
                  onReuse={
                    onReuseAttachment ? () => onReuseAttachment(i, 'image') : undefined
                  }
                />
              ))}
            </div>
          ) : legacyPhoto ? (
            <p
              className="mb-1.5 text-right text-xs text-muted"
              data-testid="legacy-photo-note"
            >
              Photo not stored on the server (sent before photos were saved), so
              it only shows on the device that sent it.
            </p>
          ) : null}
          {(() => {
            // 2026-09-02: several documents per message. Each meta entry gets
            // its OWN chip at its own index, so every card opens, previews
            // and re-attaches the right file. The single-pdfName block below
            // keeps rendering one-document and legacy messages unchanged.
            //
            // Option B (2026-12-02): a dataset can sit next to documents and
            // videos, so it gets a card here too, and every card carries its
            // REAL index in `meta.attachments` — the index the file space,
            // the upload ref and the reuse path all count in.
            const docEntries = (message.meta?.attachments ?? [])
              .map((entry, index) => ({ entry, index }))
              .filter(
                ({ entry }) =>
                  entry.kind === 'pdf' || entry.kind === 'video' || entry.kind === 'dataset',
              );
            if (docEntries.length <= 1) return null;
            return (
              <div className="mb-1.5 flex flex-col items-end gap-1.5">
                {docEntries.map(({ entry, index: i }) => (
                  <OpenableAttachment
                    key={i}
                    messageId={message.id}
                    index={i}
                    name={entry.name ?? `Document ${i + 1}`}
                    rail={entry.kind}
                    onReuse={
                      onReuseAttachment ? () => onReuseAttachment(i) : undefined
                    }
                    upload={uploadRefFor(conversationId, message, i)}
                    loaders={serverPreviewLoaders(
                      conversationId,
                      message,
                      i,
                      entry.name ?? `Document ${i + 1}`,
                    )}
                    className="inline-flex items-center gap-2 rounded-2xl border border-border bg-surface-2 py-1.5 pl-1.5 pr-3 text-left transition-colors duration-ts hover:border-accent/50 hover:bg-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    {entry.kind === 'video' ? (
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent/15 text-accent">
                        <IconPlay size={16} />
                      </span>
                    ) : (
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-danger/15 text-danger">
                        <IconFileText size={16} />
                      </span>
                    )}
                    <span className="flex flex-col">
                      <span className="max-w-[220px] truncate text-xs text-ink">
                        {entry.name ?? `Document ${i + 1}`}
                      </span>
                      <span className="text-[10px] uppercase tracking-wide text-faint">
                        {fileBadgeFor(entry.name ?? '')}
                      </span>
                    </span>
                  </OpenableAttachment>
                ))}
              </div>
            );
          })()}
          {message.pdfName &&
            ((message.meta?.attachments ?? []).filter(
              (a) => a.kind === 'pdf' || a.kind === 'video' || a.kind === 'dataset',
            ).length ?? 0) <= 1 && (
            <div className="mb-1.5 flex flex-col items-end">
              {/* Same chip, now a real control (NEW-09). The classes below are
                  the ones it already had; only the hover tint and the focus
                  ring are new, because a thing that can be clicked has to look
                  and behave like it. */}
              <OpenableAttachment
                messageId={message.id}
                index={0}
                name={message.pdfName}
                rail={message.meta?.attachments?.[0]?.kind}
                onReuse={
                  onReuseAttachment ? () => onReuseAttachment(0) : undefined
                }
                upload={uploadRefFor(conversationId, message, 0)}
                loaders={serverPreviewLoaders(
                  conversationId,
                  message,
                  0,
                  message.pdfName,
                )}
                className="inline-flex items-center gap-2 rounded-2xl border border-border bg-surface-2 py-1.5 pl-1.5 pr-3 text-left transition-colors duration-ts hover:border-accent/50 hover:bg-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                {message.meta?.attachments?.[0]?.kind === 'video' ? (
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent/15 text-accent">
                    <IconPlay size={16} />
                  </span>
                ) : (
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-danger/15 text-danger">
                    <IconFileText size={16} />
                  </span>
                )}
                <span className="flex flex-col">
                  <span className="max-w-[220px] truncate text-xs text-ink">
                    {message.pdfName}
                  </span>
                  {/* pdfName carries EVERY non-image attachment (datasets
                      included) — a .csv labelled "PDF" was just wrong. */}
                  <span className="text-[10px] uppercase tracking-wide text-faint">
                    {fileBadgeFor(message.pdfName)}
                  </span>
                </span>
              </OpenableAttachment>
            </div>
          )}
          {/* The excerpt this turn replies to. Above the bubble and OUTSIDE
              the quotable region below, so it reads as provenance for the
              question rather than as part of it — and so quoting a quote is
              not a thing anyone can do by accident. */}
          {message.meta?.selected_context && (
            <div className="mb-1.5 flex justify-end">
              <div className="max-w-full">
                <QuotedContext
                  context={message.meta.selected_context}
                  align="right"
                />
              </div>
            </div>
          )}
          {message.meta?.pasted?.map((p) => (
            <div key={p.id} className="mb-1.5 flex justify-end">
              <PastedChip pasted={p} />
            </div>
          ))}
          {editing ? (
            /* The in-place editor: the bubble becomes a textarea over
               Cancel · Send, keeping the bubble's own shape and colour so the
               turn still reads as the user's while it is being rewritten. */
            <div className="rounded-[20px] bg-bubble px-4 py-3">
              <textarea
                ref={editRef}
                value={editDraft}
                onChange={(e) => {
                  setEditDraft(e.target.value);
                  autogrowEdit(e.target);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    // Swallowed here so it cannot ALSO reach the window-level
                    // shortcut handler sitting behind the thread.
                    e.preventDefault();
                    e.stopPropagation();
                    onEditCancel?.();
                    return;
                  }
                  // Enter sends, Shift+Enter breaks the line — the composer's
                  // own contract, so the two boxes never disagree.
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    commitEdit();
                  }
                }}
                rows={1}
                aria-label="Edit your message"
                className="block w-full resize-none bg-transparent text-base leading-relaxed text-ink focus:outline-none"
              />
              <div className="mt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => onEditCancel?.()}
                  className={`${EDIT_BUTTON} border border-border text-ink hover:bg-surface-2`}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={commitEdit}
                  disabled={!editDraft.trim()}
                  className={`${EDIT_BUTTON} bg-accent-strong text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40`}
                >
                  Send
                </button>
              </div>
            </div>
          ) : (
            <>
              {message.content && (
                /* Selecting inside THIS marks the region "Ask TechSara AI"
                   may quote (lib/selectedContext.ts). Only message prose
                   carries it; nothing in the chrome around it does. */
                <div
                  data-chat-message-id={message.id}
                  data-chat-message-role="user"
                  className="whitespace-pre-wrap break-words rounded-[20px] bg-bubble px-4 py-2.5 text-base leading-relaxed"
                >
                  {message.content}
                </div>
              )}
              {/* Edit · Copy, in the assistant row's own classes and its
                  hover-to-reveal behaviour, right-aligned under the bubble to
                  follow it. Copy reaches nothing; Edit only opens the box
                  above — neither sends or stores anything by itself. */}
              {showUserActions && (
                <div
                  className={`${ACTION_ROW} ${
                    // A turn WITH versions keeps its navigator visible: it is
                    // the only sign that another answer exists, and hiding it
                    // until hover would hide the fact itself.
                    versions ? '' : ACTION_ROW_HIDDEN
                  } justify-end`}
                >
                  {versions && onSelectVersion && (
                    <VersionNav versions={versions} onSelect={onSelectVersion} />
                  )}
                  {onEditStart && (
                    <button
                      type="button"
                      onClick={beginEdit}
                      aria-label="Edit message"
                      title="Edit"
                      className={ACTION_BUTTON}
                    >
                      <IconPencil size={18} />
                    </button>
                  )}
                  {/* The user's own words, verbatim: no citation stripping
                      (there are none to strip) and no trimming.

                      Gated on the TEXT, not on the row. A turn made only of
                      files has nothing to copy, and a button that quietly
                      wrote an empty string to the clipboard would be worse
                      than no button — so the row shows Edit alone there. */}
                  {hasText && (
                    <CopyButton
                      text={userText}
                      label="Copy message"
                      variant="icon"
                    />
                  )}
                </div>
              )}
            </>
          )}
          {/* H-01: a dataset turn is on screen long before its file has even
              finished uploading, so the turn says so itself. Indeterminate on
              purpose — /api/upload reports no byte progress, and a percentage
              we cannot measure would be a fiction. */}
          {/* H-01: a turn is on screen long before its files have finished
              uploading, so the turn says so itself — per FILE since
              2026-09-10, because "Uploading video…" over a two-video turn
              said nothing about which one the wait was for. Indeterminate on
              purpose where the rail cannot measure: a percentage we do not
              have is a fiction. */}
          {uploadStatus && !(uploadStatus === 'failed' && turn) && (
            <div
              className="mt-1.5 flex items-center justify-end gap-2 text-xs"
              aria-live="polite"
              data-testid="upload-status"
            >
              {uploadStatus === 'uploading' ? (
                <>
                  <Loader size={16} />
                  <span className="text-muted">{uploadingLabel(message)}</span>
                </>
              ) : (
                <>
                  <IconAlert size={13} className="shrink-0 text-danger" />
                  <span className="text-danger">
                    Upload failed — nothing was sent to the model.
                  </span>
                </>
              )}
            </div>
          )}
          {turn && (
            <div
              className="mt-1.5 flex flex-wrap items-center justify-end gap-2 text-xs"
              role="status"
              data-testid={
                turn.kind === 'unsent' || turn.kind === 'failed'
                  ? 'unsent-turn'
                  : `turn-${turn.kind}`
              }
            >
              {turn.kind === 'working' ||
              turn.kind === 'interrupted' ||
              turn.kind === 'queued' ? (
                <Loader size={16} />
              ) : turn.kind === 'status_unknown' ? null : (
                <IconAlert size={13} className="shrink-0 text-danger" />
              )}
              <span
                className={
                  turn.kind === 'unsent' || turn.kind === 'failed'
                    ? 'text-danger'
                    : 'text-muted'
                }
              >
                {turnSentence(turn)}
              </span>
              {/* One action per state, and only where it can actually do
                  something. Send now goes through the regenerate path, which
                  re-sends the SAME intent — so pressing it twice, or pressing
                  it while the server is still holding the request, converges
                  on one answer instead of starting a second. */}
              {(turn.kind === 'unsent' || turn.kind === 'failed') &&
                turn.canResend && (
                  <button
                    type="button"
                    onClick={onRegenerate}
                    className="rounded-md border border-border px-2 py-0.5 text-xs text-ink transition-colors duration-ts hover:bg-surface"
                  >
                    {turn.kind === 'failed' ? 'Retry' : 'Send now'}
                  </button>
                )}
              {(turn.kind === 'unsent' || turn.kind === 'failed') &&
                !turn.canResend &&
                turn.kept.length > 0 && (
                  <button
                    type="button"
                    onClick={onSendWithLanded ?? onRegenerate}
                    className="rounded-md border border-border px-2 py-0.5 text-xs text-ink transition-colors duration-ts hover:bg-surface"
                  >
                    Send with {listNames(turn.kept)}
                  </button>
                )}
              {turn.kind === 'interrupted' && !turn.resuming && (
                <button
                  type="button"
                  onClick={onRegenerate}
                  className="rounded-md border border-border px-2 py-0.5 text-xs text-ink transition-colors duration-ts hover:bg-surface"
                >
                  Resume
                </button>
              )}
              {turn.kind === 'status_unknown' && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="rounded-md border border-border px-2 py-0.5 text-xs text-ink transition-colors duration-ts hover:bg-surface"
                >
                  Retry
                </button>
              )}
              {/* No action on a queued turn, on purpose: the server resumes
                  THIS generation when the model is back, and a Retry here
                  would only queue the question a second time behind it. */}
              {turn.kind === 'queued' && <QueuedIndicator />}
              {turn.kind === 'working' && onStopTurn && (
                <button
                  type="button"
                  onClick={onStopTurn}
                  className="rounded-md border border-border px-2 py-0.5 text-xs text-ink transition-colors duration-ts hover:bg-surface"
                >
                  Stop
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  const streaming = message.status === 'streaming';
  // Parked for the main model (see the block below): the live status while
  // the stream layer holds the row, the persisted code after a reload.
  const queued =
    message.status === 'queued' ||
    message.meta?.error?.code === 'MODEL_RECOVERING';
  // V2: reasoning + steps live on the message while streaming and inside
  // meta once persisted (§4d/§4e) — read whichever is present.
  const reasoningText = message.meta?.reasoning ?? message.reasoning ?? '';
  const reasoningSeconds =
    message.meta?.reasoning_seconds ?? message.reasoningSeconds;
  const steps = message.steps ?? message.meta?.steps ?? [];
  // Live while streaming, from the stored meta once persisted.
  const research = message.research ?? message.meta?.research;
  // The Sources book button opens the ActivityPanel; it appears only when
  // the finished answer actually has thinking, an agent plan, web research,
  // or numbered [n] citations (meta.sources) behind it — none of which show
  // inline once the answer is done.
  const webSources = message.meta?.sources;
  const hasActivity =
    Boolean(reasoningText) ||
    steps.length > 0 ||
    Boolean(research && countSources(research) > 0) ||
    Boolean(webSources?.length) ||
    Boolean(message.meta?.document) ||
    Boolean(message.meta?.video?.videos?.length);
  // Salesforce Intelligence Mode: the live phase, or the one the finished
  // answer ended on. Only the LIVE one animates — a reopened chat shows the
  // final phase as history, not as work still in progress.
  const phaseStatus = message.phaseStatus ?? null;
  const clarification = parseClarification(message.meta?.clarification);
  // A turn whose ONLY content is a live question renders nothing at all: the
  // question itself is a temporary control and the composer is showing it.
  // Without this the transcript kept an empty assistant row under the request,
  // complete with copy / thumbs / retry buttons for a message with no text —
  // which reads as an answer that failed rather than a question being asked.
  if (clarification && clarificationPending && !hasActivity && !message.meta?.data) {
    return null;
  }
  const showShimmer =
    streaming &&
    message.content.length === 0 &&
    reasoningText.length === 0 &&
    steps.length === 0 &&
    // The research panel is itself a progress indicator — showing the
    // shimmer underneath it would read as two things loading.
    !research &&
    !message.searchStatus &&
    // …and so is the Reasoning Star, which carries a real phase label.
    !phaseStatus;

  return (
    <div className="group/msg w-full">
      {phaseStatus && streaming && (
        <ReasoningStar
          status={phaseStatus}
          size={message.content.length === 0 ? 'lg' : 'sm'}
          className="mb-2"
        />
      )}
      {message.searchStatus && streaming && message.content.length === 0 && (
        <LiveStatus
          text={message.searchStatus}
          effortNote={
            // `meta.effort` does not exist yet while streaming, so the phase
            // text itself is the signal: only the planning path runs several
            // full model passes before it can show a step. Measured: 213 s to
            // the first step on a 23,520-character paste (2026-08-29).
            /^planning/i.test(message.searchStatus)
              ? 'It plans first, then runs each step — a long input can take a few minutes before the first step appears.'
              : undefined
          }
        />
      )}
      {showShimmer ? (
        /* The ordinary "waiting for the first token" state. It used to be three
           shimmering bars pretending to be text; it is the same event as every
           other kind of work, so it now says so with the same artwork. */
        <div className="py-1">
          <Loader size={28} label="Waiting for the first token" />
        </div>
      ) : (
        <>
          {/* Inline thinking/research are LIVE progress only (2026-08-05):
              once the answer is done they move behind the Sources button so
              finished messages stay clean, ChatGPT-style. */}
          {reasoningText && streaming && (
            <ReasoningAccordion
              text={reasoningText}
              seconds={reasoningSeconds}
              thinking={streaming && message.content.length === 0}
            />
          )}

          {research && (streaming || research.active) && (
            <ResearchPanel research={research} />
          )}

          {/* The agent plan card is live progress too (owner request
              2026-08-05): once the answer is done it moves into the
              ActivityPanel behind the Sources button. */}
          {steps.length > 0 && streaming && <AgentTimeline steps={steps} />}

          {/* The question is streamed as TEXT as well as carried on the card,
              so that a client with no card renderer — and the stored history a
              future one reads back — still shows a usable question. When the
              card IS rendering, showing both means the user reads the same
              question and the same four options twice, one of them inert. The
              card wins; nothing is lost, because the text is still in
              `message.content` and still goes to the model on the next turn. */}
          {message.content && !clarification && (
            /* `chat-answer` sets the reading size: --ts-fs-chat, 17px from md
               up and 16px on a phone, line height 1.7 (globals.css). It was
               hardcoded to 15px once, which is why assistant prose read
               dimmer than it should — thin stems at 15px on pure black lose
               weight to greyscale antialiasing, and #ffffff stops looking
               white. The headings inside it are em-sized, so an h3 never
               renders smaller than the body it heads. */
            <div
              className="chat-answer"
              data-chat-message-id={message.id}
              data-chat-message-role="assistant"
            >
              {/* [n] citation markers are stripped for display (2026-08-05)
                  — the numbered sources live in the ActivityPanel instead.
                  The stored content keeps them, so nothing is lost.
                  EXCEPT a Deep Research report, where the citation is the
                  product: the engine resolves claims against each other and
                  writes per-claim markers, and stripping them delivered a
                  12 KB sourced report as an uncited essay. There they become
                  links to the source instead. */}
              {/* Charts design v2 §10: a Mermaid number chart stays a
                  "Drawing the chart…" box until the answer has finished
                  streaming, so a half-written pie never flashes wrong
                  numbers and a failing prefix never loads mermaid. */}
              <ChartStreamingContext.Provider value={streaming}>
                <Markdown text={displayText} />
              </ChartStreamingContext.Provider>
              {streaming && <span aria-hidden className="stream-caret" />}
            </div>
          )}

          {message.meta?.context?.compacted && (
            <button
              type="button"
              onClick={onShowSummary}
              className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs text-muted transition-colors duration-ts hover:bg-surface-2 hover:text-ink"
            >
              <IconFileText size={12} className="shrink-0" />
              Conversation compacted — older messages were summarized to free up
              space.
              <span className="text-faint underline">See summary</span>
            </button>
          )}

          {/* A LIVE question is not rendered here at all — the composer owns
              it (see ClarificationCard). What the transcript keeps is the
              record of one already answered, so the user turn after it
              ("Interview") reads as an answer rather than a non sequitur. */}
          {clarification && !clarificationPending && (
            <ClarificationRecord
              question={clarification.question}
              answer={clarificationAnswer || 'Answered'}
            />
          )}

          {/* `assumptions_applied`: the engine checked these against the statement
              that ran. An older answer's list is only what the planner assumed,
              with no source line it was never shown, and reopening it must not
              start claiming it now. */}
          {(message.meta?.salesforce_sources ||
            message.meta?.assumptions_applied) && (
            <SalesforceSourceLine
              sources={message.meta.salesforce_sources}
              scope={message.meta.salesforce_scope}
              assumptions={message.meta.assumptions}
            />
          )}


          {message.meta?.input_trimmed && (
            <p className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs text-muted">
              <IconAlert size={12} className="shrink-0 text-warn" />
              {trimNotice(message.meta.input_trimmed)}
            </p>
          )}

          {/* A long answer is written across several model calls. Say so ONLY
              when it stopped before the model had finished — that the text
              was stitched is an implementation detail, but that it ends
              early is something the reader cannot otherwise tell. */}
          {message.meta?.continuation &&
            continuationNotice(message.meta.continuation) && (
              <p className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs text-muted">
                <IconAlert size={12} className="shrink-0 text-warn" />
                {continuationNotice(message.meta.continuation)}
              </p>
            )}

          {/* B11: a button, not a label — until 2026-09-18 it opened nothing,
              so a person told their memory changed had no way to see what
              was saved or to delete it. */}
          {(message.meta?.memory_updated?.length ?? 0) > 0 && (
            <>
              <button
                ref={memoryChipRef}
                type="button"
                aria-haspopup="dialog"
                onClick={() => setMemoryOpen(true)}
                className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1 text-xs text-muted transition-colors duration-ts hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                title={message.meta!.memory_updated!.join('\n')}
              >
                Memory updated
              </button>
              <MemoryDialog
                open={memoryOpen}
                onClose={closeMemory}
                highlight={message.meta!.memory_updated}
              />
            </>
          )}

          {message.status === 'stopped' && (
            <p className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-0.5 text-xs text-muted">
              Stopped
            </p>
          )}

          {/* 2026-09-12: the request is parked for the main model's recovery
              (CONTRACT §8.3 step 5). Live, the stream marks the row `queued`;
              after a reload only `meta.error` with the MODEL_RECOVERING code
              survives — the same record, and neither is a failure. The
              server's own sentence is the status; no red, no Retry (the
              server resumes this very generation), one small honest
              indicator of what is being waited for. */}
          {queued && (
            <div
              role="status"
              data-testid="queued-turn"
              className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted"
            >
              <Loader size={16} />
              <span className="min-w-0">
                {message.meta?.error?.message ||
                  copyForCategory('MODEL_RECOVERING').message}
              </span>
              <QueuedIndicator />
            </div>
          )}

          {!queued &&
            (message.status === 'error' || message.meta?.error) &&
            (() => {
              // Raw upstream payloads ("Error code: 400 - {'error': …}") are
              // unreadable in a chat thread AND are not the user's business:
              // they can quote a DSN, a header or a traceback. Only the plain
              // sentence is rendered. The original is written to the server
              // log instead (lib/serverLog.ts), which is where an engineer
              // can actually use it.
              //
              // `meta.error` is the same failure AFTER a reload (RC-2): the
              // live fields do not survive the history round trip, so a row
              // that once said "the connection was interrupted" came back as
              // an empty bubble with no error and no way out. It reads
              // whichever is present, so a reloaded failure keeps its
              // sentence and its Retry.
              const friendly = friendlyError(
                message.errorMessage ?? message.meta?.error?.message,
              );
              return (
                <div
                  role="alert"
                  className="mt-2 rounded-ts border bg-surface px-3.5 py-2.5"
                  style={{ borderColor: 'color-mix(in srgb, var(--ts-danger) 40%, transparent)' }}
                >
                  <div className="flex flex-wrap items-center gap-3">
                    <IconAlert size={16} className="shrink-0 text-danger" />
                    <span className="min-w-0 flex-1 text-sm">
                      {friendly.message}
                    </span>
                    <button
                      type="button"
                      onClick={onRetry}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium transition-colors duration-ts hover:bg-surface-2"
                    >
                      <IconRefresh size={13} />
                      {/* A resumable failure is the server still holding the
                          request: pressing this re-joins that one rather
                          than asking again. */}
                      {message.meta?.error?.resumable ? 'Resume' : 'Retry'}
                    </button>
                  </div>
                </div>
              );
            })()}

          {/* An sf_assistant chart shows like an image in the answer, in its own space. */}
          {message.meta?.engine === 'sf_assistant' &&
            message.meta.chart &&
            !!(message.meta.chart_data?.length || message.meta.data?.length) && (
              <div
                data-testid="answer-chart"
                // No fixed min-height (charts design v2 §5.2): the figure
                // measures its width, plans, and reserves its own planned
                // height before the ECharts chunk arrives.
                className="my-3 w-full min-w-0 max-w-full rounded-lg border border-border bg-surface p-3"
              >
                <ChartView
                  spec={message.meta.chart}
                  data={(message.meta.chart_data?.length ? message.meta.chart_data : message.meta.data)!}
                  context="inline"
                />
              </div>
            )}

          {message.meta && <ProofDrawer meta={message.meta} />}

          {/* 2026-09-11: generated files (Artifact Studio). Beside the proof
              drawer, not inside it — the drawer is the Salesforce proof
              trail by owner decision (ProofDrawer.tsx), and a file card is a
              deliverable, not evidence. `noopOpen` keeps the cards rendering
              wherever the row is rendered without a host panel.

              The older engines' `meta.report_files` render through the SAME
              card component, inside the drawer's Files section
              (FileCards → legacyAdapter → FileCard), and the drawer skips any
              name that also appears here — a file is shown once
              (CONTRACT-2 §9). The "Memory updated" chip above renders only
              when `meta.memory_updated` is non-empty; an artifact turn's meta
              never carries it (§8) and nothing here synthesises one. */}
          {message.meta?.artifacts && message.meta.artifacts.length > 0 && (
            <ArtifactCards
              artifacts={message.meta.artifacts}
              onOpen={onOpenArtifact ?? noopOpen}
              activeKey={activeArtifactKey}
              onEditPrompt={onEditArtifact}
            />
          )}

          {!streaming && !queued && message.content && message.status !== 'error' && (
            <div
              className={`${ACTION_ROW} ${
                isLast || versions ? 'opacity-100' : ACTION_ROW_HIDDEN
              }`}
            >
              {/* An answer gets alternatives too: retrying inside a branched
                  conversation adds one beside the old answer rather than
                  destroying it, so it needs the same way back. */}
              {versions && onSelectVersion && (
                <VersionNav versions={versions} onSelect={onSelectVersion} />
              )}
              {/* ChatGPT-style icon row (2026-08-05): quiet ghost icons
                  instead of labelled chip buttons. */}
              {/* A pasted research report keeps its markers: they are what
                  make it checkable by whoever receives it. */}
              <CopyButton
                text={displayText}
                label="Copy message"
                variant="icon"
              />
              <button
                type="button"
                onClick={() => onThumb('up')}
                aria-label="Good response"
                aria-pressed={feedback === 'up'}
                title="Good response"
                className={`rounded-lg p-2 transition-colors duration-ts hover:bg-surface-2 ${
                  feedback === 'up'
                    ? 'text-accent'
                    : 'text-icon hover:text-ink'
                }`}
              >
                <IconThumbUp size={18} />
              </button>
              <button
                type="button"
                onClick={() => onThumb('down')}
                aria-label="Bad response"
                aria-pressed={feedback === 'down'}
                title="Bad response"
                className={`rounded-lg p-2 transition-colors duration-ts hover:bg-surface-2 ${
                  feedback === 'down'
                    ? 'text-danger'
                    : 'text-icon hover:text-ink'
                }`}
              >
                <IconThumbDown size={18} />
              </button>
              <button
                type="button"
                onClick={onRegenerate}
                aria-label="Try again"
                title="Try again"
                className={ACTION_BUTTON}
              >
                <IconRefresh size={18} />
              </button>
              {hasActivity && (
                <button
                  type="button"
                  onClick={() => setActivityOpen(true)}
                  aria-label="Show sources and thinking"
                  aria-expanded={activityOpen}
                  title="Sources — searches and thinking behind this answer"
                  className="ml-0.5 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-medium text-icon transition-colors duration-ts hover:bg-surface-2 hover:text-ink"
                >
                  <IconBook size={16} />
                  Sources
                </button>
              )}
              {/* ALT-MODEL §5: which model wrote this, from the stored meta. */}
              <AnswerModelLabel meta={message.meta} />
            </div>
          )}

          <ActivityPanel
            documentRead={message.meta?.document}
            video={message.meta?.video}
            open={activityOpen}
            onClose={() => setActivityOpen(false)}
            reasoning={reasoningText || undefined}
            reasoningSeconds={reasoningSeconds}
            steps={steps}
            research={research}
            researchRun={message.meta?.research_run}
            sources={webSources}
          />
        </>
      )}
    </div>
  );
}

/**
 * M-08 — a historical row must not re-render because the LAST answer received
 * another token.
 *
 * A 100-message thread re-rendered all 100 rows on every streaming delta:
 * measured 50,200 row renders for a 500-delta answer, ~100 of them wasted per
 * token. Each one re-ran `stripCitations`, `parseClarification` and a deep
 * JSX tree, then made React reconcile it — long enough per commit that the
 * browser dropped frames, which is what the stutter actually was.
 *
 * The default shallow comparison is exactly right here, and it is only SAFE
 * because of the two things done for it on the other side: `updateAssistant`
 * keeps the object identity of every message it did not change, and ChatApp
 * hands each row per-id callbacks that are created once and read their
 * targets through a ref. Nothing is frozen — a row whose OWN message object
 * changes (feedback, an edit, attachment metadata, a branch switch, the
 * clarification card, the row becoming last) still re-renders, because that
 * is a prop change like any other.
 */
/** A stable stand-in for `onOpenArtifact` when the row has no host panel. */
const noopOpen: OpenArtifact = () => undefined;

/** "a.mp4", "a.mp4 and b.mp4", "a.mp4, b.mp4 and c.mp4" — for the unsent notice. */
function listNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Which file the wait is for, by name.
 *
 * "Uploading video…" was the whole story for a turn with two videos, so the
 * 400 MB one and the 21 MB one were indistinguishable — and when the page was
 * reloaded, nothing on screen had ever said which was which.
 */
function uploadingLabel(message: ChatMessage): string {
  const attachments = message.meta?.attachments ?? [];
  const inFlight = attachments
    .filter(
      (a) =>
        a.upload_state === 'uploading' ||
        a.upload_state === 'finalizing' ||
        (a.upload_state === undefined && !a.id),
    )
    .map((a) => a.name);
  if (inFlight.length > 0) return `Uploading ${listNames(inFlight)}…`;
  if (attachments.some((a) => a.kind === 'video')) return 'Uploading video…';
  return 'Uploading dataset…';
}

/**
 * The one thing a parked turn is waiting for, said in as few words as it
 * takes. Small and quiet on purpose: the sentence beside it is the status;
 * this only names the wait so the row does not read as a frozen spinner.
 */
function QueuedIndicator() {
  return (
    <span className="text-xs text-faint" data-testid="queued-indicator">
      Waiting for the main model to recover…
    </span>
  );
}

/**
 * The sentence for each state, written to be TRUE of every case that reaches
 * it (T-02 / F9).
 *
 * The single sentence this replaces — "the page closed while its files were
 * still uploading" — was shown for a refused upload, a 413 at the edge, a
 * quota rejection and a dead network alike. Where the failure has a reason of
 * its own, that reason is what the person reads.
 */
function turnSentence(turn: UserTurnView): string {
  if (turn.kind === 'working') return 'Working on this — the server has it.';
  if (turn.kind === 'interrupted') {
    return turn.resuming
      ? 'The connection dropped while this was being answered. Resuming…'
      : 'The connection dropped while this was being answered.';
  }
  if (turn.kind === 'status_unknown') {
    return 'Checking with the server…';
  }
  if (turn.kind === 'queued') {
    // The server's own sentence when the turn carries it; the category's
    // copy says the same thing when only the status is known.
    return turn.reason || copyForCategory('MODEL_RECOVERING').message;
  }
  // The reason, when there is one, already names the files it is about —
  // repeating them underneath it reads as two different problems.
  const lead =
    turn.reason ??
    (turn.kind === 'failed'
      ? 'This message could not be answered.'
      : turn.missing.length
        ? `${listNames(turn.missing)} never finished uploading, so this message was never sent.`
        : 'This message was never sent.');
  const kept =
    turn.missing.length && turn.kept.length
      ? ` ${listNames(turn.kept)} ${turn.kept.length === 1 ? 'is' : 'are'} on the server, so you can send with ${turn.kept.length === 1 ? 'it' : 'them'} instead.`
      : '';
  return `${lead}${kept}`.trim();
}

export const MessageRow = memo(MessageRowImpl);
