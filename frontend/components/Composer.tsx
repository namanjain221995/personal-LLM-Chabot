'use client';

/**
 * Pinned composer (§9 + V2 §4c): auto-growing textarea (1→10 rows), a
 * ChatGPT-style "+" menu (AttachMenu, 2026-08-05: Add photos & files · Web
 * search · Salesforce) with upload chips + remove, and a controls row —
 * the toggles LIVE in the "+" menu, and a dismissible pill appears here only
 * while its tool is ON (Salesforce and Web search alike, both OFF on a new
 * chat since 2026-09-03) — plus the effort picker (Fast/Think/Max on one model)
 * and the send button that morphs to Stop while streaming.
 * There is no Agent toggle: the model decides when to plan steps (2026-07-28).
 * Enter=send / Shift+Enter=newline. The trust footer line dims when the
 * Salesforce toggle is off.
 */

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type ReactNode,
} from 'react';
import type { ChatPrefs } from '@/lib/prefs';
import { dataUrlByteLength, downscaleImageFile } from '@/lib/images';
import { MAX_DOCUMENTS, MAX_IMAGES } from '@/lib/orchestrator';
import { measureDataUrl } from '@/lib/chatMedia';
import { inPickOrder } from '@/lib/pickOrder';
import {
  applySlashCommand,
  completeCommand,
  matchingCommands,
  parseSlashCommand,
  type SlashCommand,
} from '@/lib/slashCommands';
import {
  cancelChunkedUpload,
  uploadDocumentFile,
  type DocumentRef,
  type UploadProgress,
} from '@/lib/uploadDocument';
import { formatBytes } from '@/lib/format';
import { MEDIA_ACCEPT, mediaKindFor } from '@/lib/attachments';
import { imageExtFromMime } from '@/lib/pasted';
import type { SelectedContext } from '@/lib/types';
import { accuracyLine, activateComposerMenuItem, trustLine } from '@/lib/composerMenu';
import { AttachMenu } from './AttachMenu';
import { VoiceBar, VoiceFollowUpLine } from './VoiceBar';
import { useVoiceRecorder } from './useVoiceRecorder';
import {
  mergeTranscriptAt,
  placeRetranscript,
  shiftSpan,
  type DraftSpan,
} from '@/lib/voice';
import { ComposerModelControls } from './ModelPicker';
import { QuotedContext } from './QuotedContext';
import { useToast } from './Providers';
import {
  IconBook,
  IconCloud,
  IconFileText,
  IconGlobe,
  IconMic,
  IconSend,
  IconStop,
  IconX,
  IconPlay,
} from './icons';

/**
 * The size rule for a photo, on the bytes that are SENT (2026-10-03,
 * docs/chat-media/LIMITS.md). A photo the browser shrinks to MAX_IMAGE_EDGE
 * is accepted whatever its original size; only one it cannot shrink (a HEIC
 * in desktop Chrome, a huge GIF that already fits) is held to this, the
 * server's chat_media.MAX_IMAGE_BYTES.
 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Photos and documents per message: no limit (owner, 2026-10-03, LIMITS.md;
    was 5). MAX_IMAGES and MAX_DOCUMENTS (lib/orchestrator.ts) are only the
    999 technical ceiling the server validates against; nobody is told of it
    until a pick goes past it. */
const MAX_DOCS = MAX_DOCUMENTS;
/** The only words about a count, said only past the ceiling. */
const CEILING_PHOTOS = `One message can carry ${MAX_IMAGES} photos — send the rest in the next message.`;
const CEILING_FILES = `One message can carry ${MAX_DOCS} files — send the rest in the next message.`;
const LINE_HEIGHT = 24;
const MAX_ROWS = 10;
/**
 * The LEGACY dictation ceiling, ten minutes, used only when the server has no
 * recording sessions (POST /audio/transcribe refuses anything longer). A
 * session has no ceiling: the owner asked for an hour and more on 2026-09-28,
 * and the recorder sends it in parts while the person talks.
 */
const VOICE_MAX_MS = 10 * 60 * 1000;

/** A draft attachment's composer-local identity. See Attachment.clientId. */
function newClientId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `att-${crypto.randomUUID()}`;
  }
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The DURABLE identity of one attachment (2026-09-10). See
 * Attachment.attachment_id: unlike `clientId` this one is persisted with the
 * turn and is how a landed upload finds its own entry again.
 *
 * `crypto.randomUUID` needs a secure context, which a plain-http LAN
 * deployment is not, so the fallback is a real fallback and not decoration.
 */
function newAttachmentId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** What the chip knows about one attachment's bytes, live. */
interface ChipUpload {
  state: 'uploading' | 'finalizing' | 'uploaded' | 'rejected';
  bytesSent: number;
  bytesTotal: number;
  partsDone: number;
  partsTotal: number;
  /** Chunked sessions only — its presence means "this can be resumed". */
  sessionId?: string;
  /** The safe sentence for a refusal, shown next to Retry. */
  error?: string;
}

/**
 * The one line a chip shows about its bytes.
 *
 * Only a chunked upload gets numbers, and it gets them because they are
 * MEASURED: a part is done when the server has said so. A single request has
 * nothing to measure — there is no progress event on a fetch body — so it
 * says what is true and no more.
 */
function uploadLine(upload: ChipUpload): string {
  if (upload.state === 'rejected') return upload.error ?? 'Upload failed.';
  if (upload.state === 'uploaded') return 'Uploaded';
  if (upload.state === 'finalizing') return 'Finishing…';
  if (upload.sessionId && upload.partsTotal > 1) {
    return `Uploading — ${upload.partsDone} of ${upload.partsTotal} parts · ${formatBytes(
      upload.bytesSent,
    )} of ${formatBytes(upload.bytesTotal)}`;
  }
  return 'Uploading…';
}

export interface ComposerHandle {
  focus: () => void;
  /** Focus, and append `seed` to whatever is already typed. */
  insert: (seed?: string) => void;
  /**
   * Load `text` into the input, then focus with the caret at the end.
   *
   * No longer wired to anything: "Edit" on a sent message was its one caller
   * and now rewrites the message in place instead, which is where a rewrite
   * belongs — at the bottom of the screen it landed on top of whatever was
   * already typed, and re-opening it stacked copy after copy of the same
   * prompt in the box.
   *
   * Kept because it is the only safe way to put a whole prompt into the
   * composer from outside: `insert` appends single keystrokes with no
   * separator (right for the clarification panel, wrong here — it would weld
   * a prompt onto the end of a half-typed word), while this starts the loaded
   * text on its own paragraph and never destroys an unsent draft.
   */
  prefill: (text: string) => void;
  /**
   * NEW-10: attach files that arrived from somewhere other than the hidden
   * input — today, a drag-and-drop onto the conversation column.
   *
   * This is deliberately the WHOLE entry point, not a "validate these for me"
   * helper: it runs the same type and extension checks, the same size caps,
   * the same MAX_IMAGES ceiling, the same one-dataset-per-message rule and the
   * same toasts as the "+" menu, because it IS the code the "+" menu runs. A second
   * upload route may not come with a second rulebook — that is how the two
   * paths drift until one of them accepts a file the other refuses.
   *
   * It also owns the refusal: a caller cannot talk it into attaching while an
   * answer is streaming, a chat is loading, or an upload is already in flight.
   */
  acceptFiles: (files: File[]) => void;
  /**
   * 2026-10-03 (STORE-ALWAYS §3): would a reload lose anything typed,
   * attached, still being read, or being dictated? The page reloads by itself
   * after a deploy only when this is false.
   */
  hasDraft: () => boolean;
}

export interface Attachment {
  /**
   * This draft chip's identity IN THE COMPOSER, and nothing else.
   *
   * Deliberately NOT called `id`: the server's durable `upload_id` — the one
   * persisted on `meta.attachments[i].id` and resent in `pdf_uploads[]` —
   * lives somewhere else entirely, is minted by /api/upload, and must never
   * be confused with this. This one exists before any upload does, never
   * leaves the browser, and is dropped the moment the message is sent.
   *
   * It exists because the chip list was keyed on `${name}-${index}`. Attach
   * two files called report.png, remove the first, and the survivor inherits
   * the removed chip's key — so React reuses that component instance for a
   * different file instead of unmounting it.
   */
  clientId: string;
  /**
   * The attachment's DURABLE identity, minted here at selection and persisted
   * on `meta.attachments[].attachment_id` (see docs/upload-reliability).
   *
   * Distinct from `clientId`, which dies with the send: this one is how an
   * upload that lands later finds the entry it belongs to. Matching by
   * position could not do it — a sibling that fails is filtered out of
   * `meta.attachments` and every index under it moves — and matching by name
   * could not either, since two `invoice.pdf` in one turn is legal.
   */
  attachment_id: string;
  name: string;
  /** The file's size at selection, so a resumed session can be checked
      against the file that is being re-selected before a byte is sent. */
  bytes: number;
  /**
   * image = sent to the vision path; pdf = rendered server-side;
   * dataset = uploaded separately and referenced by id (never base64).
   */
  kind: 'image' | 'pdf' | 'dataset' | 'video';
  /** Full data: URL for previews. */
  dataUrl: string;
  /** Raw base64 payload (no data: prefix) — what POST /chat expects. */
  base64: string;
  /**
   * 2026-10-02 (chat media): an image's pixel size AS SENT, recorded on the
   * turn's `meta.images` so another device can reserve the thumbnail's box
   * before a byte arrives. Known at once for a downscaled image; measured
   * just after attaching otherwise, and simply absent if a send beats it.
   */
  width?: number;
  height?: number;
  /**
   * The original browser File.
   *
   * Datasets have always needed it: they stream to /api/upload rather than
   * being base64'd into the chat body. NEW-09 keeps it for images and
   * documents too, and for one reason only — so the card on the sent message
   * can be OPENED. It never changes what is uploaded or how: images still send
   * their (possibly downscaled) base64, documents still send theirs, datasets
   * still stream. The handle is handed to lib/attachments' in-memory viewing
   * store and dropped when the tab closes.
   */
  file?: File;
  /**
   * 2026-09-03: a streamed document starts uploading the moment it is
   * attached — the way ChatGPT processes a file while you are still typing
   * the question — so the send that follows only has to reference it.
   * Resolves to the server reference, or null when the early upload failed;
   * the send then uploads again instead of failing.
   */
  uploadPromise?: Promise<DocumentRef | null>;
  /**
   * The conversation the early upload was started IN (fe-attach F2).
   *
   * The composer keeps its chips across a conversation switch, so a video
   * attached in chat A and sent from chat B used to be uploaded and analysed
   * under A while its id was linked into B's history — where the bytes it
   * names cannot be read. Carrying the id makes the mismatch visible to the
   * sender, which is the only place that can decide what to do about it.
   */
  uploadConversationId?: string | null;
  /** Chunked uploads only: the server's session id, so an interrupted upload
      can be resumed instead of restarted from byte 0. */
  sessionId?: string;
  /** When the file was picked (C6, lib/pickOrder): its chip's place, however
      long its shrink or read takes. */
  pickOrder?: number;
}

/** 2026-09-03: what a slash command decided about THIS send. */
export interface SendOptions {
  /** The prefs the send must run under (e.g. Deep research armed). */
  prefs?: ChatPrefs;
}

// 2026-09-02: small documents still ride inline as base64 (one FileReader
// pass, zero extra round trips); anything above INLINE_DOC_BYTES keeps its
// File handle and STREAMS to /api/upload on send, exactly like a dataset —
// reading half a gigabyte with readAsDataURL would hold ~700 MB of string in
// the tab before the first byte left it.
//
// 2026-10-03 (docs/chat-media/LIMITS.md, owner: "no limit"): the composer has
// NO size rule for a document, dataset, archive, video or audio file (they
// were 512 MB and 4 GB). The server's own UPLOAD_MAX_MB is the only one, and
// its refusal reaches the chip in its own words. Big files take the chunked
// rail (lib/uploadDocument.ts), so no single request crosses Cloudflare's
// 100 MB edge cap.
const INLINE_DOC_BYTES = 25 * 1024 * 1024;
const DATASET_SUFFIXES = [
  '.zip', '.tar', '.tar.gz', '.tgz', '.csv', '.tsv', '.parquet',
  '.xlsx', '.json', '.jsonl', '.ndjson',
];

/**
 * One active-tool pill: [icon] [label] [×].
 *
 * The modes rendered through this — Salesforce, Web search, Deep research —
 * had byte-identical copies of the same markup and class list. They share
 * this now so the pill's appearance, and its responsive behaviour, are
 * defined ONCE. Each caller keeps its own `onClick`, because turning a mode
 * off is not the same action for all of them: Salesforce goes through
 * activateComposerMenuItem's toggle rules.
 *
 * WHY THE LABEL IS `sr-only` AND NOT `hidden` BELOW md (2026-09-04).
 * On a 375px screen a long pill label ate the control row and pushed
 * the effort picker and Send out of line, so the label is dropped there. It
 * is dropped with `sr-only`, not `display:none`, because every icon in this
 * app is `aria-hidden` (components/icons.tsx) — the label IS this button's
 * accessible name, and `display:none` would leave nameless buttons on
 * every phone. `sr-only` is absolutely positioned, so it is not a flex item:
 * it contributes no width and no gap, which is the real layout removal the
 * row needed, while the accessible name stays "Salesforce" at every width.
 * `md:not-sr-only` returns it to the flow at 768px — the same boundary the
 * sidebar uses (md:hidden / matchMedia('(max-width: 767px)')).
 */
function ModeChip({
  icon,
  label,
  title,
  onClick,
}: {
  /** The mode's OWN icon — never a generic one. */
  icon: ReactNode;
  label: string;
  title: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed
      title={title}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-accent/50 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent transition-colors duration-ts"
    >
      {icon}
      <span className="sr-only md:not-sr-only">{label}</span>
      <IconX size={11} />
    </button>
  );
}

/** An audio file on the video rail: same upload and job, its own label. */
function isAudio(attachment: Pick<Attachment, 'name' | 'file'>): boolean {
  return mediaKindFor(attachment.name, attachment.file?.type) === 'audio';
}

function isDatasetName(name: string): boolean {
  const lower = name.toLowerCase();
  return DATASET_SUFFIXES.some((s) => lower.endsWith(s));
}

interface ComposerProps {
  streaming: boolean;
  disabled?: boolean;
  /**
   * H-01: a send is in flight but the MODEL has not started yet — a dataset is
   * still uploading.
   *
   * Distinct from `streaming` on purpose. `streaming` swaps Send for Stop, and
   * during an upload that button was a lie twice over: no generation had begun,
   * and pressing it did nothing (there is no registered stream to abort). This
   * blocks a second send without claiming the model is running.
   */
  busy?: boolean;
  /** Phase C: live context meter shown next to the send button. */
  meter?: React.ReactNode;
  /** Draft text changes drive the meter's live estimate (debounced). */
  onDraftChange?: (text: string) => void;
  prefs: ChatPrefs;
  /** Resolved tool access from /auth/me (orchestrator authn/features.py). */
  features?: Record<string, boolean>;
  onPrefsChange: (next: ChatPrefs) => void;
  onSend: (
    text: string,
    /**
     * Up to MAX_IMAGES images and MAX_DOCS documents/videos, plus at most one
     * dataset, all together (option B, 2026-12-02).
     */
    attachments: Attachment[],
    /** A slash command's decision for this send (2026-09-03). */
    options?: SendOptions,
  ) => void;
  onStop: () => void;
  /**
   * The conversation a streamed document may upload into as soon as it is
   * attached (2026-09-03). Null for a brand-new chat, which has no id until
   * its first send — those documents upload at send time, in parallel.
   */
  uploadConversationId?: string | null;
  /**
   * Salesforce Intelligence Mode: the placeholder while a clarifying question
   * is waiting ("Enter another date range…"). Text already typed is NEVER
   * cleared by this — only the hint changes.
   */
  clarificationPlaceholder?: string;
  /**
   * The excerpt the next message replies to, captured by "Ask TechSara AI".
   *
   * Owned by ChatApp, not by this component: it outlives the composer's own
   * draft state (it survives attachments being added, modes being toggled and
   * the box being retyped) and it has to be readable at send time by the code
   * that builds the turn. The composer only SHOWS it and offers the ×.
   */
  selectedContext?: SelectedContext | null;
  onClearSelectedContext?: () => void;
  /**
   * The Salesforce starter card. Rendered above the input and only while the
   * composer is EMPTY, so it can suggest without ever being in the way.
   */
  starter?: React.ReactNode;
  /**
   * The live clarification panel, rendered INSIDE the composer's own container
   * so the question and the input read as one control.
   *
   * It belongs here rather than in the message list because it is not a
   * message: it is a temporary control that must stay reachable at the bottom
   * of a conversation of any length, must not scroll away mid-answer, and must
   * leave nothing clickable behind once it is answered.
   */
  clarification?: React.ReactNode;
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(
  function Composer(
    {
      streaming,
      disabled = false,
      busy = false,
      meter,
      onDraftChange,
      prefs,
      onPrefsChange,
      features,
      onSend,
      onStop,
      selectedContext,
      onClearSelectedContext,
      clarificationPlaceholder,
      starter,
      clarification,
      uploadConversationId = null,
    },
    ref,
  ) {
    const [text, setText] = useState('');
    /** Highlighted row of the slash-command picker while it is showing. */
    const [commandIndex, setCommandIndex] = useState(0);
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    /**
     * The chips as the NEXT render will see them, for the MAX_DOCS ruling.
     * One pick of six files calls appendDocument six times before React has
     * run a single setAttachments updater, so neither `attachments` nor a
     * flag set inside the updater can say "that was the sixth" in time: the
     * toast never showed and the sixth file vanished (QA, 2026-09-18).
     * appendDocument advances this synchronously; the effect below re-syncs
     * it with every committed change (removals, datasets, inline reads).
     */
    const acceptedRef = useRef<Attachment[]>([]);
    useEffect(() => {
      acceptedRef.current = attachments;
    }, [attachments]);
    /** Files still being read/downscaled; a send must wait for them. */
    const [pendingAttach, setPendingAttach] = useState(0);
    /** Files picked so far, every entry point counted: the next `pickOrder`. */
    const pickCountRef = useRef(0);
    /**
     * What each chip's bytes are doing, keyed by clientId (2026-09-10).
     *
     * Deliberately NOT on the Attachment: progress ticks several times a
     * second and rewriting the attachment array on every one of them would
     * race every add and remove that happens meanwhile.
     */
    const [uploads, setUploads] = useState<Record<string, ChipUpload>>({});
    /**
     * The live upload behind each chip: the promise the send hands on, the
     * controller a removal aborts, the conversation the bytes are going to
     * (F2), and the chunked session id a retry resumes from (F6).
     */
    const uploadsRef = useRef(
      new Map<
        string,
        {
          promise: Promise<DocumentRef | null>;
          controller: AbortController;
          conversationId: string;
          sessionId?: string;
        }
      >(),
    );
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    /** Armed by `prefill`; consumed by the effect that runs after `text` lands. */
    const caretToEnd = useRef(false);
    const { toast } = useToast();

    // Voice dictation (2026-09-04). The transcript is merged into whatever is
    // already in the box and NEVER sent: it is a draft the person edits, the
    // same as if they had typed it. `voiceAllowed` is the feature gate — the
    // orchestrator refuses regardless, this only avoids offering a button
    // that cannot work.
    const voiceAllowed = features?.voice_input !== false;
    // 2026-09-09: same shape for video. /auth/me folds the deployment switch
    // in, so this is false both when an admin turned it off for this person
    // and when the deployment has no video pipeline at all.
    const videoAllowed = features?.video_analysis !== false;
    // WHERE THE LAST TRANSCRIPT WENT (2026-09-29). Retry on a transcript with
    // gaps returns the whole recording's text again; it has to replace the
    // first one, not follow it. Looking for the first text verbatim failed as
    // soon as the person changed one character, and the fallback appended a
    // second copy: a 9,000-word draft went from 79,889 to 159,786 characters.
    // The span is carried through every edit of the draft (shiftSpan), so the
    // new text lands exactly where the old one is, with the person's own edits
    // merged in, or the recorder asks.
    const voiceSpan = useRef<DraftSpan | null>(null);
    const committedText = useRef(text);
    useLayoutEffect(() => {
      if (committedText.current === text) return;
      voiceSpan.current = shiftSpan(voiceSpan.current, committedText.current, text);
      committedText.current = text;
    }, [text]);
    const voice = useVoiceRecorder({
      maxMs: VOICE_MAX_MS,
      onTranscript: (transcript, notice, replaces) => {
        // Read from the last committed draft, not a state updater: whether
        // the text could be placed has to be known now, to ask if it cannot.
        const prev = committedText.current;
        let next: string;
        let span: DraftSpan | null;
        if (replaces) {
          // A saved recording transcribed again (Retry, Upload the rest): its
          // first transcript is already in the draft.
          const placed = placeRetranscript(prev, voiceSpan.current, replaces, transcript);
          if (!placed) return false;
          next = placed.text;
          span = placed.span;
        } else {
          const merged = mergeTranscriptAt(prev, transcript);
          next = merged.text;
          span = merged.span;
        }
        committedText.current = next;
        voiceSpan.current = span;
        setText(next);
        onDraftChange?.(next);
        // Same handoff `prefill` uses: the textarea is controlled, so the
        // caret has to move after the new text has actually landed.
        caretToEnd.current = true;
        // A draft the server was not sure of still goes in — the words are
        // editable and a person can judge them — with one line beside it.
        // `info`, not `error`: nothing failed, and the same toast surface
        // every other composer message uses, so it is never a dialog and
        // never blocks the send.
        if (notice) toast(notice, 'info');
        return true;
      },
    });
    const voiceActive =
      voice.state === 'requesting' ||
      voice.state === 'recording' ||
      voice.state === 'finishing';

    // One place to surface a recording failure, so it reads like every other
    // error in the app rather than inventing a second error surface inside
    // the composer.
    useEffect(() => {
      if (voice.state !== 'error' || !voice.error) return;
      toast(voice.error.message, 'error');
      voice.dismissError();
    }, [voice, toast]);

    useImperativeHandle(ref, () => ({
      focus: () => textareaRef.current?.focus(),
      /**
       * Focus the input and append `seed`.
       *
       * The clarification panel takes focus when a question appears, so the
       * number keys work immediately. `seed` is what makes that safe: the
       * first letter of a typed answer arrives here instead of being swallowed
       * by a button that only understands digits.
       */
      insert: (seed = '') => {
        const ta = textareaRef.current;
        ta?.focus();
        if (!seed) return;
        setText((prev) => {
          const next = prev + seed;
          onDraftChange?.(next);
          return next;
        });
      },
      prefill: (seed: string) => {
        if (!seed) return;
        setText((prev) => {
          // Empty box: the text IS the draft. Occupied box: keep what is
          // there and start the loaded text on its own paragraph.
          const next = prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${seed}` : seed;
          onDraftChange?.(next);
          return next;
        });
        // Focus and caret are deferred to the effect below: `value` is React
        // state, so the textarea does not hold the new text until after this
        // render and setting the range here would clamp to the OLD length.
        caretToEnd.current = true;
      },
      acceptFiles,
      hasDraft: () =>
        Boolean(text.trim() || attachments.length || pendingAttach > 0 || voiceActive),
    }));

    const autogrow = useCallback(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.style.height = 'auto';
      const max = LINE_HEIGHT * MAX_ROWS;
      ta.style.height = `${Math.min(ta.scrollHeight, max)}px`;
      ta.style.overflowY = ta.scrollHeight > max ? 'auto' : 'hidden';
    }, []);

    useEffect(autogrow, [text, autogrow]);

    // After `prefill` lands: focus the input and put the caret after the text
    // that was just loaded, so typing continues the prompt rather than
    // inserting at position 0.
    useEffect(() => {
      if (!caretToEnd.current) return;
      caretToEnd.current = false;
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }, [text]);

    const hasContent = Boolean(text.trim() || attachments.length);

    function submit() {
      let trimmed = text.trim();
      if (streaming || disabled || busy) return;
      // An attachment is still being prepared — sending now would post the
      // message without it.
      if (pendingAttach > 0) return;
      // A recording is in flight. Sending now would post the message WITHOUT
      // the words being spoken into it, which is the one outcome dictation
      // must never produce. Same guard, same line, as the attachment above.
      if (voiceActive) return;
      if (!trimmed && attachments.length === 0) return;
      // A slash command sets the mode for THIS send (2026-09-03):
      // "/deep-research <question>" arms research, "/search" forces the
      // web, "/crawl <url>" becomes the crawler's trigger phrase. The
      // command word never reaches the model.
      let options: SendOptions | undefined;
      const parsed = trimmed ? parseSlashCommand(trimmed) : null;
      if (parsed) {
        const out = applySlashCommand(parsed, prefs);
        if (out.error) {
          toast(out.error, 'error');
          return;
        }
        trimmed = out.text;
        options = { prefs: out.prefs };
      }
      // Each chip hands over what its bytes are doing: the promise to await,
      // the conversation they were uploaded INTO (F2 — the sender compares it
      // with the conversation it is sending to), and the chunked session id
      // so a send interrupted here can be resumed rather than restarted.
      const outgoing = attachments.map((att) => {
        const record = uploadsRef.current.get(att.clientId);
        return record
          ? {
              ...att,
              uploadPromise: record.promise,
              uploadConversationId: record.conversationId,
              sessionId: record.sessionId,
            }
          : att;
      });
      onSend(trimmed, outgoing, options);
      setText('');
      onDraftChange?.(''); // the draft is gone — drop it from the meter
      acceptedRef.current = [];
      setAttachments([]);
      // The uploads belong to the send now: its promises are already held by
      // the caller, and nothing here may abort them any more.
      uploadsRef.current.clear();
      setUploads({});
    }

    // The slash-command picker: rows for what is typed after "/".
    const commands: SlashCommand[] = matchingCommands(text);
    const picking = commands.length > 0;

    function pickCommand(command: SlashCommand) {
      const next = completeCommand(command);
      setText(next);
      onDraftChange?.(next);
      setCommandIndex(0);
      textareaRef.current?.focus();
    }

    /**
     * Start (or resume) one attachment's upload NOW rather than on send —
     * the way ChatGPT processes a file while you are still typing.
     *
     * A failure resolves to null, exactly as it did before, so the send
     * uploads again rather than failing; what is new is that the chip SAYS
     * so, keeps the session id, and offers Retry — which resumes rather than
     * re-sending 400 MB from byte 0 (fe-attach F6). An abort resolves to null
     * silently: the person removed the chip, and there is nothing to report.
     */
    const startUpload = useCallback(
      (att: Attachment, conversationId: string, resume?: { uploadId: string }) => {
        const controller = new AbortController();
        const known = uploadsRef.current.get(att.clientId)?.sessionId;
        const sessionId = resume?.uploadId ?? known;
        setUploads((prev) => ({
          ...prev,
          [att.clientId]: {
            state: 'uploading',
            bytesSent: 0,
            bytesTotal: att.bytes,
            partsDone: 0,
            partsTotal: 1,
            sessionId,
          },
        }));
        const promise = uploadDocumentFile(
          att.file as File,
          conversationId,
          att.kind === 'video' ? 'video' : 'document',
          {
            attachmentId: att.attachment_id,
            signal: controller.signal,
            resume,
            onProgress: (progress: UploadProgress) => {
              if (progress.sessionId) {
                const held = uploadsRef.current.get(att.clientId);
                if (held) held.sessionId = progress.sessionId;
              }
              setUploads((prev) => {
                // A chip the person has already removed must never be
                // resurrected by an event that was still in flight.
                const current = prev[att.clientId];
                if (!current) return prev;
                return {
                  ...prev,
                  [att.clientId]: {
                    state: progress.state,
                    bytesSent: progress.bytesSent,
                    bytesTotal: progress.bytesTotal,
                    partsDone: progress.partsDone,
                    partsTotal: progress.partsTotal,
                    sessionId: progress.sessionId ?? current.sessionId,
                  },
                };
              });
            },
          },
        ).catch((err: unknown) => {
          if (err instanceof Error && err.name === 'AbortError') return null;
          const message =
            err instanceof Error ? err.message : 'That file could not be uploaded.';
          setUploads((prev) => {
            const current = prev[att.clientId];
            if (!current) return prev;
            return { ...prev, [att.clientId]: { ...current, state: 'rejected', error: message } };
          });
          return null;
        });
        uploadsRef.current.set(att.clientId, {
          promise,
          controller,
          conversationId,
          sessionId,
        });
        return promise;
      },
      [],
    );

    /**
     * Every accepted document/video starts uploading; nothing else does.
     *
     * fe-attach F7: this used to run INSIDE the chip-appending update, before
     * the MAX_DOCS cap had ruled — so a sixth video was refused on screen and
     * uploaded (and analysed) on the server anyway. Starting from the
     * accepted list makes that impossible: a chip that does not exist has no
     * upload.
     */
    useEffect(() => {
      if (!uploadConversationId) return;
      for (const att of attachments) {
        if (uploadsRef.current.has(att.clientId)) continue;
        // Images and small documents travel inline as base64; a dataset has
        // its own rail (ChatApp streams it at send time).
        if (!att.file || att.base64) continue;
        if (att.kind !== 'pdf' && att.kind !== 'video') continue;
        // A video's upload is what starts its analysis on the server, so by
        // the time the person presses Send the transcript is under way.
        void startUpload(att, uploadConversationId);
      }
    }, [attachments, uploadConversationId, startUpload]);

    /** Drop a chip: stop its upload here AND give the session back. */
    function removeAttachment(clientId: string) {
      const record = uploadsRef.current.get(clientId);
      if (record) {
        // Aborting stops this tab sending. It does NOT tell the server that
        // the parts it holds will never be completed — the DELETE does.
        record.controller.abort();
        if (record.sessionId) {
          void cancelChunkedUpload(record.conversationId, record.sessionId);
        }
        uploadsRef.current.delete(clientId);
      }
      setUploads((prev) => {
        if (!prev[clientId]) return prev;
        const next = { ...prev };
        delete next[clientId];
        return next;
      });
      acceptedRef.current = acceptedRef.current.filter((a) => a.clientId !== clientId);
      setAttachments((prev) => prev.filter((a) => a.clientId !== clientId));
    }

    /** Try a refused upload again — resuming its session when it has one. */
    function retryUpload(att: Attachment) {
      const record = uploadsRef.current.get(att.clientId);
      const resume = record?.sessionId ? { uploadId: record.sessionId } : undefined;
      // A resume belongs to the conversation its session was opened in; a
      // fresh attempt goes wherever the person is now.
      const conversationId = resume ? record?.conversationId : uploadConversationId;
      if (!conversationId) return;
      void startUpload(att, conversationId, resume);
    }

    /**
     * Documents, videos and a dataset stack to MAX_DOCS together, next to
     * images (option B, 2026-12-02: a dataset no longer displaces anything,
     * and nothing displaces it). A message still carries at most ONE dataset:
     * a new one replaces the old dataset only, never a document or an image.
     */
    function appendDocument(att: Attachment) {
      const streamed = (list: Attachment[]) =>
        list.filter((a) => a.kind === 'pdf' || a.kind === 'video' || a.kind === 'dataset')
          .length;
      const replacesDataset = (list: Attachment[]) =>
        att.kind === 'dataset' ? list.filter((a) => a.kind !== 'dataset') : list;
      const accepted = replacesDataset(acceptedRef.current);
      if (streamed(accepted) >= MAX_DOCS) {
        toast(CEILING_FILES, 'error');
        return;
      }
      acceptedRef.current = inPickOrder(accepted, att);
      setAttachments((prev) => {
        const kept = replacesDataset(prev);
        if (streamed(kept) >= MAX_DOCS) return prev; // raced past the cap
        return inPickOrder(kept, att);
      });
    }

    function handleFile(file: File) {
      // Taken before anything is read: the chip's place is where it was
      // picked, not when its shrink or read finishes (C6, lib/pickOrder).
      const pickOrder = (pickCountRef.current += 1);
      const isImage = file.type.startsWith('image/');
      const lower = file.name.toLowerCase();
      // 2026-08-07: .docx/.txt/.md ride the document path too — the server
      // sniffs the real format (PDF magic vs zip-with-word/document.xml vs
      // plain text), so they share the `pdf` wire field and the 25 MB cap.
      const isPdf =
        file.type === 'application/pdf' ||
        lower.endsWith('.pdf') ||
        lower.endsWith('.docx') ||
        lower.endsWith('.txt') ||
        lower.endsWith('.md');
      // 2026-09-02: archives open on the DOCUMENT rail — the server unzips
      // them (same hardened extractor the dataset rail trusts), reads every
      // text-bearing member, attaches images found inside, and lists the
      // rest — ChatGPT-style. .docx/.xlsx ARE zip containers; the extension
      // has already claimed those for their own paths above.
      // 2026-09-09: a video is its own kind — transcribed, read off the
      // screen and summarised on the server — BEFORE the "upload anything"
      // fallback below can swallow it as an unreadable document.
      // B12 (2026-09-18): audio is the same kind. It was missing here, so a
      // voice memo fell to that fallback and was answered as a binary file;
      // it is claimed now, before the archive and dataset checks run.
      const isVideo = !isImage && !isPdf && mediaKindFor(file.name, file.type) !== null;
      if (isVideo && !videoAllowed) {
        toast(
          'Video understanding is turned off for your account. Ask an administrator.',
          'error',
        );
        return;
      }
      const isArchive =
        !isImage && !isPdf && !isVideo && /\.(zip|tar|tar\.gz|tgz)$/.test(lower);
      const isDataset =
        !isImage && !isPdf && !isVideo && !isArchive && isDatasetName(file.name);
      // Anything that is none of the above — code, logs, unknown binaries —
      // is ALSO a document now ("upload anything"): the server reads text
      // honestly and names binaries instead of rejecting them at the door.
      const isOtherDoc = !isImage && !isPdf && !isVideo && !isArchive && !isDataset;
      // No size check here (2026-10-03, LIMITS.md). A photo is measured
      // AFTER the browser shrinks it (below), on the bytes actually sent: a
      // 30 MB phone photo is a few hundred KB at MAX_IMAGE_EDGE. Everything
      // else streams, and only the server's own size rule applies to it.
      const isPhoto = isImage && !isPdf;
      if (isVideo) {
        // File handle only; streamed (chunked) on attach or on send. Never
        // read into memory — a two-hour recording is gigabytes.
        appendDocument({
          clientId: newClientId(),
          attachment_id: newAttachmentId(),
          name: file.name,
          bytes: file.size,
          kind: 'video',
          dataUrl: '',
          base64: '',
          file,
          pickOrder,
        });
        return;
      }
      if (isArchive || isOtherDoc) {
        // Streamed like a big document: File handle only, referenced on send.
        appendDocument({
          clientId: newClientId(),
          attachment_id: newAttachmentId(),
          name: file.name,
          bytes: file.size,
          kind: 'pdf',
          dataUrl: '',
          base64: '',
          file,
          pickOrder,
        });
        return;
      }
      if (isDataset) {
        // Never read a dataset into memory, whatever its size: keep the File
        // handle and stream it to /api/upload when the message is sent. Since
        // option B (2026-12-02) a dataset sits next to documents and images
        // (the server reads it as tables for that message); a second dataset
        // replaces the first one only.
        appendDocument({
          clientId: newClientId(),
          attachment_id: newAttachmentId(),
          name: file.name,
          bytes: file.size,
          kind: 'dataset',
          dataUrl: '',
          base64: '',
          file,
          pickOrder,
        });
        return;
      }
      if (isPdf && file.size > INLINE_DOC_BYTES) {
        // A BIG document takes the dataset's road: File handle only, no
        // base64, streamed on send and referenced in the chat request.
        appendDocument({
          clientId: newClientId(),
          attachment_id: newAttachmentId(),
          name: file.name,
          bytes: file.size,
          kind: 'pdf',
          dataUrl: '',
          base64: '',
          file,
          pickOrder,
        });
        return;
      }
      if (
        !isPdf &&
        attachments.filter((a) => a.kind === 'image').length >= MAX_IMAGES
      ) {
        toast(CEILING_PHOTOS, 'error');
        return;
      }
      if (
        isPdf &&
        attachments.filter((a) => a.kind === 'pdf').length >= MAX_DOCS
      ) {
        toast(CEILING_FILES, 'error');
        return;
      }
      const name =
        file.name && file.name.trim()
          ? file.name
          : `pasted-image-${Date.now()}.${imageExtFromMime(file.type)}`;
      const attach = (dataUrl: string, size?: { width: number; height: number }) => {
        const att: Attachment = {
          clientId: newClientId(),
          attachment_id: newAttachmentId(),
          name,
          bytes: file.size,
          kind: isPdf ? 'pdf' : 'image',
          dataUrl,
          base64: dataUrl.slice(dataUrl.indexOf(',') + 1),
          // NEW-09: kept so the card on the sent message can be opened. The
          // request payload above is unchanged.
          file,
          ...(size ?? {}),
          pickOrder,
        };
        setAttachments((prev) => {
          // Documents stack to MAX_DOCS, images to MAX_IMAGES, and since
          // 2026-09-02 the two COEXIST — the document engine takes attached
          // images as extra context ("compare the chart to the report").
          // Since option B (2026-12-02) a dataset coexists with both too, so
          // adding either kind displaces nothing.
          const kept = prev;
          const same = kept.filter((a) => a.kind === att.kind);
          const cap = att.kind === 'pdf' ? MAX_DOCS : MAX_IMAGES;
          if (same.length >= cap) return prev; // raced past the cap
          return inPickOrder(kept, att);
        });
        if (!isPdf && !size) {
          // Measured AFTER the chip exists, so a send is never held up by it:
          // the size only lets another device draw the bubble without a jump.
          void measureDataUrl(dataUrl).then((measured) => {
            if (!measured) return;
            setAttachments((prev) =>
              prev.map((a) => (a.clientId === att.clientId ? { ...a, ...measured } : a)),
            );
          });
        }
      };
      const readOriginal = () =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
      // 2026-08-29: images larger than MAX_IMAGE_EDGE on the long edge are
      // downscaled in the browser before they become base64 — fewer prompt
      // tokens, smaller upload, faster first token; `null` = send as is.
      // Decoding + re-encoding a 4K screenshot takes tens of milliseconds, so
      // the attachment is counted as pending until it lands: `submit()` and
      // the Send button wait for it instead of posting the message without
      // the image (the classic Ctrl+V-then-Enter race).
      //
      // 2026-10-03: the photo size rule applies HERE, to what would be sent.
      // A shrunk photo is accepted whatever the original weighed; one the
      // browser cannot shrink (it cannot decode it, or it already fits in
      // MAX_IMAGE_EDGE) is sent as it is, so it keeps MAX_IMAGE_BYTES, and is
      // refused before a byte of it is read.
      const tooBig = (bytes: number, shrunk: boolean) => {
        const mb = (bytes / (1024 * 1024)).toFixed(1);
        const label = file.name || 'That photo';
        toast(
          shrunk
            ? `${label} is still ${mb} MB after shrinking, and a photo can be at most 10 MB.`
            : `${label} is ${mb} MB and this browser couldn’t make it smaller. A photo sent as it is can be at most 10 MB.`,
          'error',
        );
      };
      setPendingAttach((n) => n + 1);
      void (async () => {
        try {
          const scaled = isPdf ? null : await downscaleImageFile(file);
          if (scaled) {
            const sent = dataUrlByteLength(scaled.dataUrl);
            if (sent > MAX_IMAGE_BYTES) {
              tooBig(sent, true);
              return;
            }
            attach(scaled.dataUrl, { width: scaled.width, height: scaled.height });
          } else if (isPhoto && file.size > MAX_IMAGE_BYTES) {
            tooBig(file.size, false);
          } else {
            attach(await readOriginal());
          }
        } catch {
          try {
            if (isPhoto && file.size > MAX_IMAGE_BYTES) {
              tooBig(file.size, false);
              return;
            }
            attach(await readOriginal());
          } catch {
            /* unreadable file: nothing to attach, exactly as before */
          }
        } finally {
          setPendingAttach((n) => Math.max(0, n - 1));
        }
      })();
    }

    /**
     * The ONE way a batch of files becomes attachments (NEW-10).
     *
     * Every entry point lands here — the "+" menu's hidden input, a
     * drag-and-drop onto the conversation column, and anything added later —
     * so there is exactly one place that decides what is allowed and exactly
     * one set of words for refusing it.
     *
     * The image room is counted HERE, synchronously, rather than inside
     * `handleFile`: that function's own cap check reads `attachments`, which
     * does not update until the whole batch has been dispatched, so a
     * drop past the MAX_IMAGES ceiling would otherwise sail through it.
     */
    function acceptFiles(incoming: File[]) {
      if (!incoming.length) return;
      // A drop must not be able to do what the picker cannot.
      //
      // `streaming` is the load-bearing one: composerMenuItems marks "Add
      // photos & files" disabled mid-stream, so accepting a dropped file then
      // would be a second entry point quietly overruling the first — the exact
      // divergence this shared function exists to prevent. `disabled` is a chat
      // still being restored; `busy` is a dataset already uploading, where a
      // second file would race the request that owns the turn.
      if (streaming || disabled || busy) {
        toast(
          streaming
            ? 'Wait for the answer to finish — you can’t attach a file right now.'
            : disabled
              ? 'This chat is still loading — you can’t attach a file right now.'
              : 'An upload is already in progress — you can’t attach a file right now.',
          'error',
        );
        return;
      }
      let room =
        MAX_IMAGES - attachments.filter((a) => a.kind === 'image').length;
      let dropped = 0;
      for (const f of incoming) {
        if (f.type.startsWith('image/')) {
          if (room <= 0) {
            dropped += 1;
            continue;
          }
          room -= 1;
        }
        handleFile(f);
      }
      if (dropped > 0) {
        toast(
          `${dropped} ${dropped === 1 ? 'photo was' : 'photos were'} left out. ${CEILING_PHOTOS}`,
          'error',
        );
      }
    }

    // Paste into the composer: an image blob becomes an attachment; TEXT is
    // never intercepted.
    //
    // Until 2026-09-04 a paste over 1,200 characters or 12 lines was swallowed
    // into a "PASTED" chip. Owner decision: text belongs in the box the user
    // is typing in, whatever its length, so they can see it, edit it, and
    // write around it. There is no size threshold here any more, and no cap on
    // what may be pasted — the textarea takes the lot and grows to its ten-row
    // maximum, then scrolls.
    //
    // History still renders chips: turns already stored with `meta.pasted`
    // keep working (MessageRow), and their blocks are still folded into the
    // model text on resend (lib/pasted foldModelContent).
    function handlePaste(e: ReactClipboardEvent<HTMLTextAreaElement>) {
      const dt = e.clipboardData;
      if (!dt) return;
      const imageItem = Array.from(dt.items).find(
        (it) => it.kind === 'file' && it.type.startsWith('image/'),
      );
      if (!imageItem) return; // plain text: let the browser insert it
      const file = imageItem.getAsFile();
      if (!file) return;
      e.preventDefault();
      handleFile(file);
    }

    // The bottom padding clears the home indicator on a phone. `max()` rather
    // than an add: on every other device the inset is 0, and the spacing must
    // stay exactly what it was.
    return (
      <div className="bg-bg px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2">
        <div className="mx-auto w-full max-w-thread">
          {/* Only while the composer is genuinely empty. A suggestion strip
              sitting above half-typed text is clutter, not help — and toggling
              Salesforce must never disturb what someone is writing. */}
          {!clarification && starter && !hasContent && starter}
          {/* The pending reference. Its own row above the attachment chips, so
              adding a file does not reflow it and removing it does not reflow
              them. Nothing else about the composer's width or structure
              changes — this sits inside the same max-w-thread column. */}
          {selectedContext && (
            <div className="mb-2">
              <QuotedContext
                context={selectedContext}
                onRemove={onClearSelectedContext}
              />
            </div>
          )}
          {attachments.length > 0 && (
            // Any number of files may be attached (2026-10-03): past three
            // rows the chips scroll in place, so the box and Send stay on
            // screen even on a phone.
            <div className="mb-2 flex max-h-48 flex-wrap items-start gap-2 overflow-y-auto">
              {attachments.map((attachment) => (
                <div
                  key={attachment.clientId}
                  className="inline-flex items-center gap-2 rounded-ts border border-border bg-surface p-1.5 pr-2"
                >
                  {attachment.kind === 'video' ? (
                    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-md bg-accent/15 text-accent">
                      {isAudio(attachment) ? <IconMic size={18} /> : <IconPlay size={18} />}
                    </span>
                  ) : attachment.kind === 'pdf' || attachment.kind === 'dataset' ? (
                    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-md bg-danger/15 text-danger">
                      <IconFileText size={18} />
                    </span>
                  ) : (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img
                      src={attachment.dataUrl}
                      alt={`Attached: ${attachment.name}`}
                      className="h-10 w-10 rounded-md border border-border object-cover"
                    />
                  )}
                  <span className="flex flex-col">
                    <span className="max-w-[200px] truncate text-xs text-ink">
                      {attachment.name}
                    </span>
                    {attachment.kind !== 'image' && (
                      <span className="text-[10px] uppercase tracking-wide text-faint">
                        {attachment.kind === 'pdf'
                          ? 'PDF'
                          : attachment.kind === 'video'
                            ? isAudio(attachment)
                              ? 'AUDIO'
                              : 'VIDEO'
                            : 'DATASET'}
                      </span>
                    )}
                    {/* Where this file's BYTES are, in the person's words.
                        One live region per chip: the line is replaced in
                        place as the upload moves, so a screen reader hears
                        "3 of 7 parts" rather than the whole chip again. A
                        chunked upload can say how far it is because parts
                        are measurable; a single request cannot, and inventing
                        a percentage for it would be a lie the person then
                        has to unlearn. */}
                    {uploads[attachment.clientId] && (
                      <span
                        aria-live="polite"
                        className={`max-w-[200px] truncate text-[10px] ${
                          uploads[attachment.clientId].state === 'rejected'
                            ? 'text-danger'
                            : 'text-faint'
                        }`}
                      >
                        {uploadLine(uploads[attachment.clientId])}
                      </span>
                    )}
                    {uploads[attachment.clientId]?.state === 'rejected' && (
                      <button
                        type="button"
                        onClick={() => retryUpload(attachment)}
                        aria-label={`Retry uploading ${attachment.name}`}
                        className="self-start text-[10px] font-medium text-accent underline-offset-2 transition-colors duration-ts hover:underline"
                      >
                        Retry
                      </button>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(attachment.clientId)}
                    aria-label={`Remove attachment ${attachment.name}`}
                    className="rounded-md p-1 text-faint max-sm:p-2.5 transition-colors duration-ts hover:bg-surface-2 hover:text-ink"
                  >
                    <IconX size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* One clean rounded container — no inner box, no divider line
              (ChatGPT-style composer, owner request 2026-07-23). A live
              clarification joins it ABOVE the input, inside the same surface
              and behind the same corners, so the question and the answer field
              read as one control rather than a card that happens to be nearby.

              NEVER put `overflow-hidden` on this element. Both popups anchored
              inside it — the effort picker and the "+" menu — open UPWARD with
              `absolute bottom-full`, so clipping the box decapitates them: the
              effort list rendered with "Fast" and "Low" sheared off. Nothing
              here needs clipping anyway. The clarification panel has no
              background and no corners of its own (it inherits this surface),
              and its divider is a horizontal rule in the MIDDLE of the box,
              nowhere near the rounded corners. */}
          <div className="rounded-[26px] bg-surface">
            {clarification}
            <div className="px-4 py-3">
            {/* Slash commands (2026-09-03): "/" lists them, typing narrows,
                Enter/Tab completes. ChatGPT-style — the command applies to
                the next send and never reaches the model as text. */}
            {picking && (
              <div
                role="listbox"
                aria-label="Commands"
                className="mb-2 overflow-hidden rounded-ts border border-border bg-surface shadow-sm"
              >
                {commands.map((c, i) => (
                  <button
                    key={c.id}
                    type="button"
                    role="option"
                    aria-selected={i === commandIndex}
                    onMouseDown={(e) => {
                      // mousedown, not click: a click would first blur the
                      // textarea and the picker would unmount under it.
                      e.preventDefault();
                      pickCommand(c);
                    }}
                    onMouseEnter={() => setCommandIndex(i)}
                    className={`flex w-full items-baseline gap-3 px-3 py-2 text-left text-sm transition-colors duration-ts ${
                      i === commandIndex ? 'bg-surface-2' : 'hover:bg-surface-2'
                    }`}
                  >
                    <span className="shrink-0 whitespace-nowrap font-medium text-ink">/{c.name}</span>
                    <span className="shrink-0 whitespace-nowrap text-xs text-faint">{c.argument}</span>
                    <span className="ml-auto min-w-0 truncate text-xs text-muted">
                      {c.hint}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {/* What a finished dictation left to do: Retry a saved
                recording's missing parts, end one left running elsewhere, or
                insert one a closed tab finished. */}
            {voice.followUp && !voiceActive && <VoiceFollowUpLine followUp={voice.followUp} />}
            <textarea
              ref={textareaRef}
              value={text}
              rows={1}
              onChange={(e) => {
                setText(e.target.value);
                onDraftChange?.(e.target.value);
              }}
              onKeyDown={(e) => {
                if (picking) {
                  // The picker owns the keys while it is showing: Enter/Tab
                  // complete the highlighted command instead of sending
                  // "/de" to the model.
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setCommandIndex((i) => (i + 1) % commands.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setCommandIndex((i) => (i - 1 + commands.length) % commands.length);
                    return;
                  }
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    e.preventDefault();
                    pickCommand(commands[Math.min(commandIndex, commands.length - 1)]);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
              onPaste={handlePaste}
              disabled={disabled}
              placeholder={
                disabled
                  ? 'Restoring this chat…'
                  : // A waiting question changes only the HINT. The text
                    // already in the box is untouched, so someone who was
                    // mid-sentence when the card appeared loses nothing.
                    (clarificationPlaceholder ??
                    (prefs.salesforce
                      ? 'Ask about your Salesforce data…'
                      : 'Ask anything…'))
              }
              aria-label="Message"
              className="max-h-[240px] min-h-[24px] w-full resize-none bg-transparent px-1.5 py-1.5 text-base leading-6 placeholder:text-faint focus:outline-none disabled:cursor-not-allowed"
              style={{ height: 24 }}
            />

            {/* RECORDING IS A MODE. While it is on the controls row is
                REPLACED — the model picker and the attachment button cannot
                do anything useful mid-recording, and leaving them there
                invites a click that silently does nothing. The bar keeps the
                same height, so entering and leaving moves nothing. The
                textarea above stays mounted and keeps its draft: the whole
                point is that the transcript joins what is already typed. */}
            {voiceActive ? (
              <VoiceBar
                state={voice.state as 'requesting' | 'recording' | 'finishing'}
                levels={voice.levels}
                elapsedMs={voice.elapsedMs}
                maxMs={voice.limitMs}
                progress={voice.progress}
                hint={voice.hint}
                warning={voice.warning}
                onCancel={voice.cancel}
                onStop={voice.stop}
              />
            ) : (
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={`image/*,application/pdf,.pdf,.docx,.txt,.md,.zip,.tar,.tar.gz,.tgz,.csv,.tsv,.parquet,.xlsx,.json,.jsonl,.ndjson,${MEDIA_ACCEPT}`}
                className="sr-only"
                aria-hidden
                tabIndex={-1}
                onChange={(e) => {
                  // Multi-select (2026-08-05): each file goes through the
                  // same rules — images stack to MAX_IMAGES, documents to
                  // MAX_DOCS, one dataset per message, oversized files toast
                  // individually. Those
                  // rules live in `acceptFiles` (NEW-10) so that a
                  // drag-and-drop runs exactly this code and not a copy of it.
                  acceptFiles(Array.from(e.target.files ?? []));
                  e.target.value = '';
                }}
              />
              {/* ChatGPT-style "+" menu (2026-08-05): Add photos & files ·
                  Web search · Salesforce. It replaces the bare paperclip —
                  the file picker now lives behind its first item. */}
              <AttachMenu
                prefs={prefs}
                streaming={streaming}
                features={features}
                onPrefsChange={onPrefsChange}
                onPickFiles={() => fileInputRef.current?.click()}
              />

              {/* Context meter sits by the "+", effort picker by Send
                  (owner request 2026-08-05 — swapped sides). */}
              {meter}

              {/* Active-tool chips, ChatGPT-style (owner request 2026-08-05):
                  the toggles LIVE in the "+" menu — a pill here appears only
                  while its tool is ON, and clicking it turns the tool off.
                  No pill means off; there is no second always-visible toggle.
                  Turning off goes through activateComposerMenuItem, NOT a
                  bare prefs spread, so the toggle rules stay in one place
                  (lib/composerMenu.ts). */}
              {/* sfLive is always false now (lib/prefs.ts): Live Salesforce
                  was removed, so Salesforce mode shows this one pill. */}
              {prefs.salesforce && !prefs.sfLive && (
                <ModeChip
                  icon={<IconCloud size={13} />}
                  label="Salesforce"
                  title="Salesforce mode is on — answers come from your synced data. Click to turn it off."
                  onClick={() => {
                    const out = activateComposerMenuItem('salesforce', prefs);
                    if (out.kind === 'prefs') onPrefsChange(out.prefs);
                  }}
                />
              )}

              {/* The always-visible Web search toggle was REMOVED
                  (2026-07-28) — by default the level decides ("auto"). The
                  "+" menu (2026-08-05) reintroduced an explicit FORCE
                  ("on"), available only while Salesforce is OFF: Salesforce
                  mode never searches the web, so the pill (like the menu
                  item) exists only outside it. While forced, this pill shows
                  the active tool, ChatGPT-style; clicking returns to auto. */}
              {!prefs.salesforce && prefs.webSearch === 'on' && (
                <ModeChip
                  icon={<IconGlobe size={13} />}
                  label="Web search"
                  title="Web search is forced on — click to let the model decide again"
                  onClick={() => {
                    onPrefsChange({ ...prefs, webSearch: 'auto' });
                    // This click unmounts the pill — without a handoff,
                    // keyboard focus silently drops to <body>.
                    textareaRef.current?.focus();
                  }}
                />
              )}

              {/* Deep Research (2026-08-30). Like the Web search pill this
                  appears only while the tool is ON, and only outside
                  Salesforce mode — research IS web work. It says "next
                  answer" because the pref is deliberately one-shot: a
                  multi-minute report the user forgot they armed would be a
                  worse surprise than an extra click. */}
              {!prefs.salesforce && prefs.deepResearch && (
                <ModeChip
                  icon={<IconBook size={13} />}
                  label="Deep research"
                  title="The next answer will be a researched, cited report — click to cancel"
                  onClick={() => {
                    onPrefsChange({ ...prefs, deepResearch: false });
                    // Same focus handoff as the pills above: this click
                    // unmounts the button it is on.
                    textareaRef.current?.focus();
                  }}
                />
              )}

              {/* The Agent toggle was REMOVED (2026-07-28). Deciding when a
                  request needs multi-step work is the model's job, not a
                  switch the user has to understand: at medium/high effort the
                  orchestrator classifies each request and escalates by itself.
                  Escalation stays visible through the step timeline and the
                  status line, so it is automatic, not hidden. */}

              <span className="ml-auto flex min-w-0 items-center gap-1.5">
                {/* Model (when the server offers more than one) and thinking
                    effort, both from GET /chat/models (docs/ALT-MODEL.md §5).
                    `model: 'smart'` is the legacy ModelChoice field, which a
                    pick has always reset (there is one "smart" path); it is not
                    the answer model, which travels as `answerModel`. */}
                <ComposerModelControls
                  prefs={prefs}
                  onPrefsChange={(next) => onPrefsChange({ ...next, model: 'smart' })}
                />
                {/* Dictation. Between the effort picker and the send button
                    (owner request 2026-09-07 — it used to lead the group),
                    where a thumb already is, and hidden entirely when the
                    browser cannot record or the account may not — an offered
                    control that always fails is worse than no control. */}
                {voiceAllowed && voice.supported && (
                  <button
                    type="button"
                    onClick={voice.start}
                    disabled={disabled || streaming || busy}
                    aria-label="Start voice input"
                    title="Dictate a message"
                    className="shrink-0 rounded-lg p-2 text-icon transition-colors duration-ts hover:bg-surface-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <IconMic size={20} />
                  </button>
                )}
                {streaming ? (
                  <button
                    type="button"
                    onClick={onStop}
                    aria-label="Stop generating"
                    title="Stop (Esc)"
                    className="shrink-0 rounded-lg bg-surface-2 p-2 text-ink transition-colors duration-ts hover:bg-border"
                  >
                    <IconStop size={17} />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={submit}
                    disabled={disabled || busy || !hasContent || pendingAttach > 0}
                    aria-label="Send message"
                    title="Send (Enter)"
                    className="shrink-0 rounded-lg bg-accent-strong p-2 text-white transition-all duration-ts hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <IconSend size={17} />
                  </button>
                )}
              </span>
            </div>
            )}
            </div>
          </div>

          <p
            className={`mt-2 text-center text-xs transition-opacity duration-ts ${
              // The RELAXED state (Salesforce off, model may search) is the
              // quieter one. With search FORCED on this line is the strongest
              // internet warning shown anywhere, so it takes the brighter ink.
              // A colour step, not `opacity-50`: half-opacity faint text was
              // 2.19:1 on the dark page and 1.69:1 on white — this line is the
              // privacy promise, and it was below AA in both themes.
              prefs.salesforce || prefs.webSearch === 'on'
                ? 'text-muted'
                : 'text-faint'
            }`}
          >
            {/* This line is the only place the privacy promise is made, and
                it must track BOTH toggles: Salesforce ON blocks AUTO search,
                but the "+" menu can force search on, and then "nothing
                leaves this machine" would be untrue. The wording lives in
                lib/composerMenu.ts so it is unit-tested. */}
            {trustLine(prefs)}
          </p>
          {/* The accuracy reminder (owner 2026-11-18). Its own line, so the
              privacy promise above keeps its wording and its colour. */}
          <p
            data-testid="accuracy-line"
            className="mt-0.5 text-center text-xs text-faint"
          >
            {accuracyLine(prefs)}
          </p>
        </div>
      </div>
    );
  },
);
