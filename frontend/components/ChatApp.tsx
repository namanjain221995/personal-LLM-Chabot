'use client';

/**
 * The chat shell (§9 + V2 §4): sidebar + bare header (engine badge only) +
 * centered 768px thread + pinned composer. Owns streaming state (token /
 * reasoning / step events), server-backed history (offline cache +
 * one-time migration), per-conversation composer prefs (Salesforce toggle,
 * model, effort, agent), the V4 §2 search
 * palette and the keyboard shortcuts (Ctrl/Cmd+K search · Ctrl/Cmd+Shift+O
 * new chat · Esc close palette / stop · "/" focus composer).
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

/** useLayoutEffect on the client, useEffect on the server (no SSR warning). */
const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;
import { DEFAULT_APP_NAME } from '@/lib/appName';
import { fetchMe, handleSessionEnd, userScopeKey } from '@/lib/auth';
import { copyForCategory, toClientError, type ClientError } from '@/lib/errorTypes';
import { downloadMarkdown } from '@/lib/exportMarkdown';
import {
  getHistoryStore,
  newId,
  rebuildHistoryStore,
  setEvictListener,
} from '@/lib/history';
import { reconcileThread } from '@/lib/threadReconcile';
import {
  adoptDraftPrefs,
  DEFAULT_PREFS,
  loadPrefs,
  removePrefs,
  savePrefs,
  type ChatPrefs,
} from '@/lib/prefs';
import { prefsForFeatures } from '@/lib/composerMenu';
import {
  attachmentsForResend,
  resendOptionsFor,
  carryAttachmentFiles,
  dragHasFiles,
  dropIntent,
  dragHasInternalAttachment,
  previewMimeFor,
  rememberAttachments,
  rememberAttachmentFiles,
  resolveAttachmentAsync,
  uploadRefFor,
  withAttachmentPatched,
} from '@/lib/attachments';
import {
  createBackfill,
  createMediaListCache,
  imagesMetaFor,
  legacyPhotoNoteId,
  needsServerPhotoLookup,
  serverPhotoIntentOf,
  serverPhotoLookup,
  serverPhotosByIntent,
  storedAttachmentIds,
  storedImagesOf,
  withAdoptedPhotos,
  withImagesMeta,
  type Backfill,
  type ListedMediaItem,
} from '@/lib/chatMedia';
import { CHUNK_THRESHOLD_BYTES, uploadDocumentFile } from '@/lib/uploadDocument';
import { saveReloadDraft, takeReloadDraft } from '@/lib/buildCheck';
import { useBuildCheck } from './useBuildCheck';
import type { SendOptions as ComposerSendOptions } from './Composer';
import {
  ARTIFACT_EDIT_EVENT,
  editInstruction,
  invalidateArtifactVersions,
  isArtifactId,
  registerArtifactEditHost,
  type ArtifactEditRequest,
} from '@/lib/artifacts';
import {
  answerBranchFor,
  branchForAppend,
  branchForVersion,
  hasBranches,
  metaWithBranch,
  ROOT,
  threadIndices,
  treeShape,
  versionMap,
  selectVersion,
  type BranchSelection,
} from '@/lib/branching';
import type { MessageFeedback } from '@/lib/feedback';
import { intentAnswered, planRegenerate } from '@/lib/regenerate';
import ChatErrorPage from './ChatErrorPage';
import { shortcutAction } from '@/lib/searchPalette';
import {
  attachStream,
  clarificationAlreadySubmitted,
  fetchChatRequest,
  fetchServerActive,
  getLiveStream,
  isStreaming,
  markClarificationSubmitted,
  startStream,
  stopStream,
  streamingIds,
  subscribeStreams,
  type AttachOutcome,
  type ReconnectView,
} from '@/lib/streams';
import {
  buildResponse,
  cardState,
  pendingClarification,
  type ClarificationRequest,
  type ClarificationResponse,
} from '@/lib/clarification';
import {
  cancelClarification,
  fetchSalesforceContext,
  shouldShowStarter,
  type StarterOption,
} from '@/lib/salesforceApi';
import {
  latestUsage,
  meterView,
  readFoldableCounts,
} from '@/lib/contextMeter';
import { isCompacting, requestCompact } from '@/lib/compact';
import type {
  ArtifactRef,
  ChatMessage,
  ConversationSummary,
  MessageImage,
  SelectedContext,
  SendIntent,
  SendIntentState,
} from '@/lib/types';
import type { SelectionCandidate } from '@/lib/selectedContext';
import { Composer, type Attachment, type ComposerHandle } from './Composer';
import { SelectionAsk } from './SelectionAsk';
import { SalesforceStarterCard } from './SalesforceStarterCard';
import { ContextMeter } from './ContextMeter';
import { SummaryPanel } from './SummaryPanel';
import { ArtifactPanel } from './artifacts/ArtifactPanel';
import { type OpenArtifact } from './artifacts/ArtifactCards';

/**
 * A send's options: the composer's, plus (AS3) the artifact an "Edit with a
 * prompt" turn targets — sent as `artifact_id` on the /chat body.
 */
type SendOptions = ComposerSendOptions & { artifactId?: string | null };

/**
 * The file panel's width (CONTRACT-2 §9): a share of the workspace row,
 * clamped 45–55 %, and in pixels never under 520 nor over 960.
 */
const PANEL_MIN_PCT = 45;
const PANEL_MAX_PCT = 55;
const PANEL_MIN_PX = 520;
const PANEL_MAX_PX = 960;
/**
 * 2026-09-13 (fe audit, chat HIGH): the conversation beside an open panel is
 * never narrower than this. Without a floor, a 768–1024 px screen with the
 * sidebar still open left the thread 187–284 px wide: card titles collapsed
 * to 0 px, the composer's controls broke onto two rows. 360 px is a phone's
 * width, where the thread and composer are already known to work.
 */
const THREAD_MIN_PX = 360;
/** The divider's width (`w-1.5`), part of the row the floor is carved from. */
const DIVIDER_PX = 6;
/**
 * Between `md` (where the panel becomes a column) and this width, opening a
 * file hides the sidebar so the thread keeps a readable column; closing the
 * panel puts it back. At 1280 px and up both fit beside the panel.
 */
const PANEL_SIDEBAR_AUTOCLOSE =
  '(min-width: 768px) and (max-width: 1279px)';
/**
 * The panel column's min-width. The 520 px floor yields to 62 % of the row
 * (see artifactPanelPct) AND to whatever keeps THREAD_MIN_PX for the thread,
 * but never below the 45 % clamp, which is what the divider can reach.
 */
const PANEL_MIN_WIDTH_CSS = `max(${PANEL_MIN_PCT}%, min(${PANEL_MIN_PX}px, 62%, calc(100% - ${
  THREAD_MIN_PX + DIVIDER_PX
}px)))`;
/**
 * The panel column's max-width: 960 px, AND never so wide that the thread
 * keeps less than THREAD_MIN_PX — the divider's 55 % otherwise walked past the
 * floor with the sidebar open on a 768–1279 px screen (measured 338 px at
 * 1024 with the old 260 px sidebar, 325 px with the 288 px one). The 45 % term
 * keeps the ceiling from ever dropping below the floor's own min-width.
 */
const PANEL_MAX_WIDTH_CSS = `min(${PANEL_MAX_PX}px, max(${PANEL_MIN_PCT}%, calc(100% - ${
  THREAD_MIN_PX + DIVIDER_PX
}px)))`;
import { EmptyState } from './EmptyState';
import { Loader } from './Loader';
import {
  MessageRow,
  type UploadStatus,
  type UserTurnView,
} from './MessageRow';
import { ClarificationCard } from './ClarificationCard';
import { SearchPalette } from './SearchPalette';
import { Sidebar } from './Sidebar';
import { useToast } from './Providers';
import { IconAlert, IconArrowDown, IconShare, IconSidebar, IconX } from './icons';
import { ShareDialog } from './ShareDialog';

/**
 * An attachment whose bytes started uploading when it was ATTACHED
 * (Composer.withEarlyUpload), read structurally.
 *
 * The early upload is keyed to the conversation that was open at the time,
 * and the composer keeps its chips when the conversation changes — so a video
 * attached in chat A and sent from chat B would otherwise ride A's upload id
 * into B's request (F11). Read as an optional field so this compiles against
 * a Composer that has not stamped it yet; missing simply means "assume it is
 * ours", which is the behaviour that predates the check.
 */
type EarlyUpload = Attachment & { uploadConversationId?: string | null };

/**
 * 2026-10-02 (second device): the least time between two "did another device
 * write?" list reads — opening chats from the sidebar, the tab coming back
 * into view. A focus and a visibilitychange arrive together; one read covers
 * both.
 */
const UPDATE_CHECK_MIN_MS = 5_000;

/**
 * STORE-ALWAYS (QA 2026-10-03): said instead of a regenerate or retry when the
 * turn may have photos the server stored by itself (`answeredFromPhoto`) and
 * the chat's list of them could not be read (see `serverPhotosForResend`).
 * Re-asking without them would cut the turn off from its photos for good.
 */
const PHOTOS_UNCHECKED = 'The server could not be reached. Check the connection and retry.';

/**
 * Was the answer under the question at `at` about a photo? The vision route's
 * mark, the same hint the legacy "not stored" line reads. Asked only when the
 * chat's list of photos could not be read: such a turn may have photos the
 * server stored by itself, so it waits; any other turn is re-asked as before,
 * rather than tying every regenerate to the photo list.
 */
function answeredFromPhoto(view: readonly ChatMessage[], at: number): boolean {
  const next = view[at + 1];
  return next?.role === 'assistant' && next.meta?.route === 'vision';
}

/** The row callbacks ChatApp caches per message id — see `rowHandlers`. */
interface RowHandlers {
  onRegenerate: () => void;
  onRetry: () => void;
  /** Send an unsent turn with the attachments that reached the server. */
  onSendWithLanded: () => void;
  onReuseAttachment: (index: number, space?: 'image') => void;
  onEditStart: () => void;
  onEditCancel: () => void;
  onEditSubmit: (text: string) => void;
  onShowSummary: () => void;
  onFeedback: (feedback: MessageFeedback | null) => void;
}

/**
 * 2026-09-09: what to tell a person about a turn that never went out.
 * `missing` are the files whose upload never finished (no server id — after
 * a reload their bytes are gone with the tab); `kept` are the ones that did
 * land, which the server has and may already have analysed.
 */
export function unsentTurnState(m: ChatMessage): {
  missing: string[];
  kept: string[];
  canResend: boolean;
} {
  const atts = m.meta?.attachments ?? [];
  const missing = atts.filter((a) => !a.id).map((a) => a.name);
  const kept = atts.filter((a) => Boolean(a.id)).map((a) => a.name);
  return { missing, kept, canResend: !resendOptionsFor(m).missing };
}

/**
 * One logical send, minted when Send is pressed (CONTRACT.md, Identities).
 *
 * The contract's shape: 1-64 characters of [A-Za-z0-9_-]. `randomUUID` is
 * not everywhere (it needs a secure context, and jsdom does not always have
 * it), so the fallback is time + randomness — this only has to be unique per
 * browser, and the server owns the generation id that has to be unique per
 * conversation.
 */
/**
 * The intent a RETRY of this question must carry.
 *
 * Re-using the id is what makes "Send now", "Retry" and a double click
 * converge on ONE generation: the server recognises the intent and attaches
 * to (or resumes) what it already has instead of starting a second answer.
 *
 * A regenerate of an ANSWERED turn is the opposite case and must mint a new
 * one — the server replays the stored answer for a completed intent, which is
 * precisely not what "try again" means.
 */
export function intentForRetry(question: ChatMessage | undefined): string {
  const intent = question?.meta?.intent;
  const reusable: (SendIntentState | undefined)[] = [
    'unsent',
    'failed',
    'interrupted',
    'waiting_for_attachments',
    'submitting',
    'accepted',
    'queued',
    'processing',
  ];
  return intent?.id && reusable.includes(intent.state)
    ? intent.id
    : newIntentId();
}

/**
 * The intent a "Try again" of `question` sends — 2026-09-13.
 *
 * `intentForRetry`, except that an intent whose answer is already stored is
 * never reused. The question's meta can be adopted from a server copy written
 * before the answer landed (`accepted`), and the server REPLAYS the stored
 * answer for a known intent: reusing it would turn "Try again" into a click
 * that does nothing. An answered intent is finished, whatever its label says.
 */
export function intentForRegenerate(
  all: ChatMessage[],
  question: ChatMessage,
): string {
  return intentAnswered(all, question) ? newIntentId() : intentForRetry(question);
}

/**
 * Where, in `view`, the question a regenerate of `messageId` re-asks sits; -1
 * when there is none.
 *
 * `messageId` is normally the ANSWER (the "Try again" button). Since
 * 2026-09-03 it may also be the USER turn itself — an edit submitted with its
 * text unchanged is a regenerate, and that turn may not have an answer under
 * it yet. Either way the question is the nearest user turn at or above the id.
 */
function questionIndex(view: readonly ChatMessage[], messageId: string): number {
  const idx = view.findIndex((m) => m.id === messageId);
  if (idx === -1) return -1;
  let userIdx = view[idx].role === 'user' ? idx : idx - 1;
  while (userIdx >= 0 && view[userIdx].role !== 'user') userIdx--;
  return userIdx;
}

export function newIntentId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return (
    uuid ??
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
  ).replace(/-/g, '');
}

/**
 * What the row must SAY about a user turn — the "What the person sees" table
 * of CONTRACT.md, decided in one place.
 *
 * The rule that matters most is the one that is not a state at all: nothing
 * here may conclude "never sent" from the absence of a stream in this tab.
 * That inference is fe-chat F1/F2 and RC-1 — it put a red notice over
 * generations that were running perfectly well, and offered a Send now that
 * cancelled them. "Never sent" is only ever the SERVER's answer (the intent
 * is unsent, or the intent is unknown to it); everything else that is not
 * running is "checking".
 */
export interface TurnContext {
  /** Is this the last message in the visible thread? */
  isLast: boolean;
  /** A stream for this conversation is live in THIS tab. */
  streamingHere: boolean;
  /** The server listed this conversation as generating. */
  serverBusy: boolean;
  /** This tab is uploading a file for this turn right now. */
  uploadingHere: boolean;
  /** The mount reconciliation has not finished yet. */
  reconciling: boolean;
  /** The last status question could not be asked. */
  statusUnknown: boolean;
  /** The stream layer's reconnect state for this conversation, if any. */
  reconnect: ReconnectView | null;
}

export function userTurnView(
  m: ChatMessage,
  ctx: TurnContext,
): UserTurnView | null {
  if (m.role !== 'user' || !ctx.isLast) return null;
  const files = unsentTurnState(m);
  const intent = m.meta?.intent;
  // A row saved by the 2026-09-09 build carries `send_state` and no intent.
  // It means the same thing — "the request had not gone out when this was
  // written" — but with nothing the server can be asked about, so it can only
  // ever become `unsent`, and only once the server has been heard from.
  const legacy = !intent && Boolean(m.meta?.send_state);
  if (!intent && !legacy) return null;

  // Work happening HERE outranks everything: the files are still going up,
  // or the request is about to. The upload indicator is the whole story.
  if (
    ctx.uploadingHere ||
    intent?.state === 'waiting_for_attachments' ||
    intent?.state === 'submitting'
  ) {
    return null;
  }
  if (intent?.state === 'completed' || intent?.state === 'cancelled') return null;
  if (ctx.streamingHere) return null;

  const base = { ...files, reason: intent?.reason };
  if (intent?.state === 'unsent') return { ...base, kind: 'unsent' };
  if (intent?.state === 'failed') return { ...base, kind: 'failed' };
  if (intent?.state === 'interrupted') {
    return {
      ...base,
      kind: ctx.reconnect?.statusUnknown ? 'status_unknown' : 'interrupted',
      resuming: Boolean(ctx.reconnect && !ctx.reconnect.exhausted),
    };
  }
  if (intent?.state === 'queued') {
    // Held for the main model's recovery (CONTRACT §8.3): the server has the
    // request and will resume it. Waiting, never a failure — and "checking"
    // only when the reconnect itself could not ask.
    return {
      ...base,
      kind: ctx.reconnect?.statusUnknown ? 'status_unknown' : 'queued',
    };
  }
  // The server is generating for this conversation, or said it accepted the
  // request: this turn is being worked on, whatever this tab is attached to.
  if (ctx.serverBusy || intent?.state === 'accepted' || intent?.state === 'processing') {
    return { ...base, kind: 'working' };
  }
  // Nothing running and nothing said. Only a definite answer from the server
  // may become "never sent"; while we are still asking — or could not ask —
  // the row says so instead.
  if (ctx.reconciling || ctx.statusUnknown) {
    return { ...base, kind: 'status_unknown' };
  }
  return legacy ? { ...base, kind: 'unsent' } : { ...base, kind: 'status_unknown' };
}

/**
 * `appName` is what the header calls the product when no conversation is
 * open.
 *
 * It arrives as a PROP from app/page.tsx, never from `process.env` here. This
 * is a client component: its browser bundle inlines NEXT_PUBLIC_APP_NAME as it
 * was at BUILD time (the default, since no image passes it as a build arg),
 * while the server renders it per request (app/layout.tsx reads headers() for
 * the CSP nonce) with the RUNTIME value. Where the two differ — the e2e stack
 * runs "TechSara AI (e2e)" — the h1's text did not match on hydration: React
 * error #418 on every chat load, and the root re-render wiped the theme class
 * off <html>, so a reader who chose light got dark (fe audit 2026-09-13).
 * A prop is serialised once by the server, so both sides render one string.
 * (DEFAULT_APP_NAME is only the fallback for a caller that passes nothing.)
 */
export function ChatApp({ appName = DEFAULT_APP_NAME }: { appName?: string } = {}) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [archived, setArchived] = useState<ConversationSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  /**
   * The conversation whose history is in flight with NOTHING yet to show.
   *
   * Selecting a chat this browser has never opened used to leave the previous
   * chat's messages on screen under the new chat's id, title and URL — the
   * cache seeds a server-listed conversation as `messages: []`, and the old
   * code only called setMessages when a cache entry existed. Where it did
   * fire, the empty array rendered EmptyState, so a chat with history claimed
   * to be a brand-new one.
   *
   * One id rather than a Set, deliberately: selecting anything overwrites it,
   * so a load that resolves for a conversation the user has already left
   * cannot revive a stale flag. Every write below is identity-guarded for the
   * same reason.
   */
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  /**
   * H-01: the dataset turn whose /api/upload is still in flight, or failed.
   *
   * Deliberately NOT `streaming`. A dataset uploads before any generation
   * exists, so treating the two as one state made the composer offer Stop for
   * a model that was not running — and pressing it did nothing, because no
   * stream had been registered to abort.
   */
  const [datasetUpload, setDatasetUpload] = useState<{
    /** The chat it belongs to — a first message CREATES this id mid-send. */
    conversationId: string;
    messageId: string;
    status: UploadStatus;
  } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  /**
   * The sidebar was hidden by opening a file (PANEL_SIDEBAR_AUTOCLOSE), not by
   * the person — so closing the panel gives it back. Cleared the moment they
   * reopen it themselves.
   */
  const sidebarAutoClosedRef = useRef(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [prefs, setPrefs] = useState<ChatPrefs>(DEFAULT_PREFS);
  /**
   * Which tools this account may use (orchestrator authn/features.py),
   * resolved by the boot probe. Empty until it lands, which `featureOn`
   * reads as "allowed" — the composer must not flicker its menu shorter for
   * a second on every load.
   */
  const [features, setFeatures] = useState<Record<string, boolean>>({});
  /** Conversations the SERVER is still generating for (polled; survives reloads). */
  const [serverActive, setServerActive] = useState<string[]>([]);
  /**
   * The last status question could not be ASKED (the proxy answered 502, the
   * network is gone). Not "nothing is running": the contract's
   * `status_unknown`, and the reason the red notice may not appear.
   */
  const [statusUnknown, setStatusUnknown] = useState(false);
  /** The stream layer's reconnect state for the conversation on screen. */
  const [reconnect, setReconnect] = useState<ReconnectView | null>(null);
  /** Bumped on every stream notification so sidebar spinners re-render. */
  const [, setStreamTick] = useState(0);
  /**
   * True until the mount effect has determined whether the restored chat has
   * a generation still running. The composer stays locked meanwhile: a send
   * in that window replaces (and destroys) the in-flight generation.
   * Only a ?c= restore can collide with one, so a bare "/" never waits.
   */
  const [reconciling, setReconciling] = useState(false);
  /**
   * The ?c= id the mount effect is still reconciling, or null once it is done.
   * The 8-second poll's first tick runs in the same commit as that effect and
   * used to reconcile the SAME id a second time — before the cache had even
   * hydrated — so every deep link asked /chat/active twice and fetched the
   * conversation twice (two console 404s for a deleted one, fe audit
   * 2026-09-13). The poll leaves that id to the mount effect until it is done.
   */
  const bootReconcileRef = useRef<string | null>(null);
  /**
   * 2026-10-02 (second device): `ready` once the mount has bound the store to
   * the signed-in account and refreshed it — a list read before that could
   * land in the previous account's cache; `at`/`running` space the reads
   * (checkForUpdates).
   */
  const updateCheckRef = useRef({ ready: false, at: 0, running: false });
  /**
   * A ?c= deep link named a conversation the server does not have (deleted, or
   * another account's — the same 404). Shown over the new chat that replaced
   * it, until the person moves on; the bad id is already gone from the URL.
   */
  const [missingConversation, setMissingConversation] = useState(false);

  // Set BEFORE first paint, so the composer is never briefly interactive.
  // A useState initializer cannot do this: it runs during SSR where there is
  // no location, and hydration keeps the server's value.
  useIsomorphicLayoutEffect(() => {
    if (new URLSearchParams(window.location.search).has('c')) {
      setReconciling(true);
    }
  }, []);
  /**
   * The user turn open for in-place editing, if any (ChatGPT-style).
   *
   * Owned HERE rather than inside the row so at most one editor can be open —
   * two boxes competing to add a version of the same turn is confusion with
   * no upside.
   */
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  /**
   * Which alternative is live at each fork of the conversation tree.
   *
   * Editing a turn no longer replaces it — it adds a version beside it — so
   * `messages` holds EVERY branch and this says which single path is on
   * screen. Empty means "the newest everywhere", which is what a freshly
   * opened conversation shows and what an edit selects.
   */
  const [branchSelection, setBranchSelection] = useState<BranchSelection>({});
  /** Debounced draft text — the meter's only estimated component. */
  const [draft, setDraft] = useState('');
  const [compacting, setCompacting] = useState(false);
  /**
   * Turns a compaction would fold RIGHT NOW, from the server. null means the
   * question has not been asked yet or could not be answered — the meter then
   * leaves the button enabled, which is the behaviour that predates this.
   */
  const [foldableTurns, setFoldableTurns] = useState<number | null>(null);
  /** Turns the last successful compaction folded — a lasting popover line. */
  const [summaryOpen, setSummaryOpen] = useState(false);
  const draftTimer = useRef<number | null>(null);
  /** The composer's text as of its last change, for a reload's draft. */
  const draftTextRef = useRef('');
  /** Salesforce starter-card suggestions for the OPEN chat (server-filtered). */
  const [starterOptions, setStarterOptions] = useState<StarterOption[]>([]);
  /**
   * The clarification whose answer is in flight, by id — NOT a boolean.
   *
   * A boolean was a latch: it was set on submit and only cleared when the
   * conversation changed, so the SECOND question in a chat rendered
   * permanently disabled and could not be clicked at all. Keying on the id
   * makes it self-healing — a new question has a new id, so it is never
   * covered by the previous answer's lock.
   */
  const [submittingClarificationId, setSubmittingClarificationId] = useState<
    string | null
  >(null);

  /**
   * 2026-09-11 (Artifact Studio): the generated file open in the side panel,
   * and the card that opened it — the DOM id focus returns to on close.
   * One panel for the whole shell, not one per row: a preview is a place the
   * conversation is READ FROM, like the composer, and it has to survive the
   * row that opened it scrolling away or re-rendering.
   */
  const [artifactPanel, setArtifactPanel] = useState<{
    /** Every ref of the message the card sits in — prev/next walk them. */
    refs: ArtifactRef[];
    artifactId: string;
    version: number;
    /** The file on show (lib/artifacts.ts fileKey). One card per file since 2026-09-12. */
    fileKey: string | null;
    originId: string | null;
  } | null>(null);
  /**
   * Width of the panel as a share of the WORKSPACE — the row to the right of
   * the sidebar — 45–55 % (CONTRACT-2 §9), and in pixels never under 520 nor
   * over 960 (the style on the column below). The conversation takes what
   * is left; at the 55 % ceiling that is 45 % of the same row, which is what
   * a 768 px thread column needs on a 1440 px screen to stay readable.
   *
   * Of the workspace, not the shell: measured against the whole shell the
   * minimums summed to 0.95·W + 266 px (the then 260 px sidebar + divider 6), which is
   * wider than every real screen (1440 px: 194 px over; 1920 px: 170 px
   * over), and `overflow-hidden` on the shell clipped exactly that much off
   * the panel's right edge — where Close, Download and the zoom buttons sit.
   * The 520 px floor is written as `min(520px, 62%)` for the same reason: on
   * a workspace narrower than ~840 px a hard 520 plus the thread's own
   * minimum would overflow the row, and the panel would be clipped again.
   */
  const [artifactPanelPct, setArtifactPanelPct] = useState(50);
  /**
   * Where the thread was scrolled when the panel opened or closed, as a
   * SHARE of its height. The column changes width, the text reflows, and
   * a pixel offset then points at a different paragraph; the ratio points
   * at roughly the same one. `bottom` is kept exactly: a reader following a
   * live answer must still be following it after the layout change.
   */
  const artifactScrollRef = useRef<{ ratio: number; bottom: boolean } | null>(null);
  /** NEW-10: a file is being dragged over the conversation column. */
  const [dragActive, setDragActive] = useState(false);
  /** How many nested elements that drag is currently inside — see onDragEnter. */
  const dragDepth = useRef(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  /**
   * The workspace row (conversation + divider + panel, NOT the sidebar) —
   * the divider measures against it, and the panel's percentage is of it.
   */
  const layoutRef = useRef<HTMLDivElement>(null);

  const rememberThreadScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    artifactScrollRef.current = {
      ratio: max > 0 ? el.scrollTop / max : 0,
      bottom: max - el.scrollTop < 8,
    };
  }, []);

  // Stable across renders (MessageRow is memoised on shallow props): a
  // per-render arrow here would re-render every row on every token.
  const openArtifact = useCallback<OpenArtifact>(
    (ref: ArtifactRef, originId: string, fileKey: string, siblings: ArtifactRef[]) => {
      rememberThreadScroll();
      if (
        typeof window.matchMedia === 'function' &&
        window.matchMedia(PANEL_SIDEBAR_AUTOCLOSE).matches
      ) {
        setSidebarOpen((open) => {
          // Idempotent, so a double-invoked updater (StrictMode) is harmless.
          if (open) sidebarAutoClosedRef.current = true;
          return false;
        });
      }
      setArtifactPanel({
        refs: siblings,
        artifactId: ref.artifact_id,
        version: ref.version,
        fileKey,
        originId,
      });
    },
    [rememberThreadScroll],
  );
  const closeArtifactPanel = useCallback(() => {
    rememberThreadScroll();
    setArtifactPanel(null);
    if (sidebarAutoClosedRef.current) {
      sidebarAutoClosedRef.current = false;
      // Not below `md`: there the sidebar is a modal drawer, and closing a
      // file must not throw one over the thread.
      if (
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(min-width: 768px)').matches
      ) {
        setSidebarOpen(true);
      }
    }
  }, [rememberThreadScroll]);
  // Prev/next inside the panel: the column keeps its width, so the thread's
  // scroll position is left alone — only the marked card changes.
  const navigateArtifact = useCallback((artifactId: string, version: number, fileKey: string) => {
    setArtifactPanel((prev) => (prev ? { ...prev, artifactId, version, fileKey } : prev));
  }, []);

  // Restore the thread's place after the column changed width — before
  // paint, so the reader never sees the jump.
  useIsomorphicLayoutEffect(() => {
    const el = scrollRef.current;
    const remembered = artifactScrollRef.current;
    if (!el || !remembered) return;
    artifactScrollRef.current = null;
    const max = el.scrollHeight - el.clientHeight;
    el.scrollTop = remembered.bottom ? el.scrollHeight : Math.round(remembered.ratio * max);
  }, [artifactPanel]);

  // A file belongs to the conversation it was made in; switching chats closes it.
  useEffect(() => {
    setArtifactPanel(null);
  }, [activeId]);

  /**
   * The resizable divider, as a keyboard-operable separator (WAI-ARIA
   * "window splitter"): arrow keys move it 2 % a step, Home/End snap to the
   * limits, and a pointer drags it. The value is a share of the workspace
   * row (`layoutRef`), the same box the CSS percentages resolve against, so
   * the sidebar's width never enters the arithmetic.
   */
  function clampPanelPct(pct: number): number {
    return Math.min(PANEL_MAX_PCT, Math.max(PANEL_MIN_PCT, Math.round(pct)));
  }
  function onDividerKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = artifactPanelPct + 2;
    else if (e.key === 'ArrowRight') next = artifactPanelPct - 2;
    else if (e.key === 'Home') next = PANEL_MAX_PCT;
    else if (e.key === 'End') next = PANEL_MIN_PCT;
    if (next === null) return;
    e.preventDefault();
    setArtifactPanelPct(clampPanelPct(next));
  }
  function onDividerPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    const root = layoutRef.current;
    if (!root) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    const rect = root.getBoundingClientRect();
    function onMove(ev: PointerEvent) {
      if (rect.width <= 0) return;
      setArtifactPanelPct(clampPanelPct(((rect.right - ev.clientX) / rect.width) * 100));
    }
    function onUp() {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    }
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  }
  /**
   * "Ask TechSara AI" (2026-09-03), in two pieces on purpose.
   *
   * `selectionCandidate` is the live thing under the cursor — it comes and
   * goes with the browser's own selection. `selectedContext` is the COMMITTED
   * reference: once the user has clicked the action it must survive the
   * selection being cleared (which clicking anything does), the composer being
   * typed in, files being attached and modes being toggled. Only an explicit
   * ×, a sent turn, or leaving the conversation ends it.
   */
  const [selectionCandidate, setSelectionCandidate] =
    useState<SelectionCandidate | null>(null);
  const [selectedContext, setSelectedContext] =
    useState<SelectedContext | null>(null);
  /** Read at send time, where a state value would be a render behind. */
  const selectedContextRef = useRef<SelectedContext | null>(null);
  selectedContextRef.current = selectedContext;
  /** The header toggle — where focus returns when the mobile drawer closes. */
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  /**
   * The thread AND the conversation it belongs to, together.
   *
   * `messagesRef` alone lies for one render after a switch: `activeIdRef` is
   * written synchronously by the click, while `messages` only changes when
   * React re-renders — so anything reading both would attribute the previous
   * chat's turns to the new one. Reconciliation asks about a specific
   * conversation, so it reads this pair or falls back to the store.
   */
  const viewRef = useRef<{ id: string | null; messages: ChatMessage[] }>({
    id: null,
    messages: [],
  });
  viewRef.current = { id: activeId, messages };
  /**
   * The conversation as READ: one path down the tree.
   *
   * `messages` is everything stored, sibling branches included, and is what
   * gets persisted. `thread` is what the user sees AND what the model is
   * sent — the two were the same list until edits stopped being destructive.
   * Anything about the conversation ON SCREEN reads this one.
   *
   * NEW-24 — the tree is re-walked when the CONVERSATION changes shape, not
   * when a token lands. `messages` gets a new array identity on every
   * streaming frame, which used to re-run the full walk here and again for
   * `versions` below: two complete rebuilds per token, for a structure that
   * had not moved. The walk reads only ids, order and branch pointers, so
   * keying it on exactly those (`treeShape`) skips both rebuilds for the
   * whole answer — and, just as importantly, keeps the objects they produce
   * identical, so the memoized rows downstream are not re-rendered by a
   * fresh-but-equal prop (M-08). Only the final index lookup, which is what
   * actually picks up the new text, runs per frame.
   */
  const treeKey = useMemo(() => treeShape(messages), [messages]);
  /**
   * STORE-ALWAYS (2026-10-03, docs/chat-media/STORE-ALWAYS.md §2): the
   * photos the server stored by itself for turns sent by a page too old to
   * write `meta.images` (`ix-<intent>-<index>`). The chat's list is read once
   * per conversation per page load (`mediaListRef`, shared with the
   * backfill, which then writes the references); until it answers, such a
   * turn shows nothing and says nothing.
   */
  const mediaListRef = useRef(createMediaListCache());
  const [listedMedia, setListedMedia] = useState<{
    conversationId: string;
    items: ListedMediaItem[] | null;
  } | null>(null);
  const photoLookup = useMemo(
    () =>
      serverPhotoLookup(
        listedMedia && listedMedia.conversationId === activeId && listedMedia.items
          ? serverPhotosByIntent(listedMedia.items)
          : undefined,
      ),
    [listedMedia, activeId],
  );
  const photoLookupRef = useRef(photoLookup);
  photoLookupRef.current = photoLookup;
  const threadPath = useMemo(
    () => threadIndices(messages, branchSelection),
    // `treeKey` is a complete description of everything the walk reads from
    // `messages`; content changes cannot move an index.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [treeKey, branchSelection],
  );
  const thread = useMemo(
    () => threadPath.map((i) => messages[i]),
    [threadPath, messages],
  );
  /**
   * The turn that says its photo was sent before photos were stored — at
   * most one, decided from the whole thread as read: a photo-less turn under a
   * vision answer is otherwise a text follow-up about an EARLIER photo, which
   * the orchestrator answers through the same vision route.
   */
  const legacyPhotoTurn = useMemo(
    () => legacyPhotoNoteId(thread, photoLookup),
    [thread, photoLookup],
  );
  const threadRef = useRef<ChatMessage[]>([]);
  threadRef.current = thread;
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;
  const prefsRef = useRef<ChatPrefs>(prefs);
  prefsRef.current = prefs;
  const serverActiveRef = useRef<string[]>([]);
  serverActiveRef.current = serverActive;
  /**
   * Conversations whose send is between "Send pressed" and "request out".
   *
   * A ref because it is read and written SYNCHRONOUSLY inside one event
   * handler: a double click delivers both submits before React has re-rendered
   * anything, so state cannot be the guard (F14 / QA 10a).
   */
  const pendingSendRef = useRef<Set<string>>(new Set());
  /** The in-tab upload, read from callbacks that must not re-subscribe. */
  const datasetUploadRef = useRef<typeof datasetUpload>(null);
  datasetUploadRef.current = datasetUpload;

  /**
   * Move the send intent on one turn and WRITE it.
   *
   * The reconciliation's conclusions are facts about the send, so they belong
   * on the message the same way the server's are: a reload must find the same
   * answer this tab just got, not ask again from scratch.
   */
  const markIntentState = useCallback(
    (
      conversationId: string,
      messageId: string,
      patch: Partial<SendIntent> & { state: SendIntentState },
    ) => {
      let changed = false;
      const source =
        viewRef.current.id === conversationId && viewRef.current.messages.length > 0
          ? viewRef.current.messages
          : (getHistoryStore().get(conversationId)?.messages ?? []);
      const next = source.map((m) => {
        if (m.id !== messageId) return m;
        const intent = m.meta?.intent;
        if (!intent) return m;
        if (
          intent.state === patch.state &&
          intent.generation_id === (patch.generation_id ?? intent.generation_id) &&
          intent.reason === patch.reason
        ) {
          return m;
        }
        changed = true;
        return {
          ...m,
          meta: { ...(m.meta ?? {}), intent: { ...intent, ...patch } },
        };
      });
      if (!changed) return;
      getHistoryStore().saveMessages(conversationId, next);
      if (activeIdRef.current === conversationId) setMessages(next);
    },
    [],
  );

  /** Stop showing the loader for `id` — unless the user has moved on since. */
  const settleLoading = useCallback((id: string) => {
    setLoadingId((current) => (current === id ? null : current));
  }, []);

  /** Keep the URL pointing at the open chat so a reload lands back on it. */
  const setUrlConversation = useCallback((id: string | null) => {
    window.history.replaceState(null, '', id ? `/?c=${id}` : '/');
  }, []);

  const { toast } = useToast();

  const refreshList = useCallback(() => {
    const store = getHistoryStore();
    setConversations(store.list());
    setArchived(store.listArchived());
  }, []);

  /**
   * Server truth, folded into what is on screen (fe-chat F1).
   *
   * NOT `setMessages(conv.messages)`. That replaced every message object —
   * and every id, since a hydrate renumbers them `srv-<conversation>-<i>` —
   * which is what made the upload indicator (keyed on the message id)
   * disappear from a turn whose files were still going up in this very tab,
   * and the turn itself reappear as a bare, unanswered question. Rows the
   * server did not change keep their identity; a turn this tab is still
   * working on keeps its own account of that work.
   */
  const adoptServerMessages = useCallback(
    (id: string, server: ChatMessage[]) => {
      const current =
        viewRef.current.id === id
          ? viewRef.current.messages
          : (getHistoryStore().get(id)?.messages ?? []);
      const merged = reconcileThread(current, server);
      // Nothing moved: no write, no state change, no re-render. The poll runs
      // every 8 seconds and most ticks are exactly this.
      const unchanged =
        merged.length === current.length && merged.every((m, i) => m === current[i]);
      if (unchanged) return;
      // A forced read replaces the cache with the server's copy, so anything
      // that survived the reconciliation because only WE have it has to be
      // written back — otherwise the load that was meant to recover an answer
      // would quietly delete the question waiting for it.
      if (merged.length > server.length) {
        getHistoryStore().saveMessages(id, merged);
      }
      if (activeIdRef.current === id) setMessages(merged);
    },
    [],
  );

  /** Load a conversation from the store and fold it into the view. */
  const loadInto = useCallback(
    async (id: string, force: boolean) => {
      const conv = await getHistoryStore()
        .load(id, { force })
        .catch(() => null);
      if (!conv || activeIdRef.current !== id || isStreaming(id)) {
        settleLoading(id);
        return;
      }
      adoptServerMessages(id, conv.messages);
      settleLoading(id);
      refreshList();
    },
    [adoptServerMessages, refreshList, settleLoading],
  );

  /**
   * Re-join a generation, and treat the three ways that can fail as three
   * different things (fe-chat F3).
   *
   * The old code took `false` from `attachStream` — returned for a 502, a
   * 401 and a dead socket alike — as "finished during the reload gap", turned
   * the spinner off and loaded history. The generation was still running: the
   * tab stayed detached for ever (the 8 s poll only loads when the id is NOT
   * active), and the next send cancelled the answer it was waiting for.
   */
  const attachOrExplain = useCallback(
    async (id: string): Promise<AttachOutcome> => {
      setStreaming(true);
      const outcome = await attachStream(id);
      if (activeIdRef.current !== id) return outcome;
      if (outcome === 'attached' || outcome === 'unauthenticated') return outcome;
      setStreaming(isStreaming(id));
      if (outcome === 'ended') {
        // The server SAID there is nothing live and nothing to resume, so the
        // answer is in history.
        setStatusUnknown(false);
        await loadInto(id, true);
      } else {
        // We could not find out. Say so; the poll asks again.
        setStatusUnknown(true);
        settleLoading(id);
      }
      return outcome;
    },
    [loadInto, settleLoading],
  );

  /**
   * Everything this tab does before it is entitled to claim anything about
   * the open conversation — on mount, on reopen, and on every poll.
   *
   * The order is the contract's (CONNECTION KNOWLEDGE): ask what is running,
   * then ask about the last turn's intent, and only then draw a conclusion.
   * A failure at either step is `status_unknown` and nothing else; the one
   * thing that may never happen is inferring "never sent" from silence.
   */
  const reconcileConversation = useCallback(
    async (id: string) => {
      let active: string[] | null = null;
      try {
        active = await fetchServerActive();
        if (activeIdRef.current !== id) return;
        setServerActive(active);
        setStatusUnknown(false);
      } catch {
        // Could not ask. NOT "nothing is running" (F4 / INF-2).
        if (activeIdRef.current !== id) return;
        setStatusUnknown(true);
      }
      if (activeIdRef.current !== id || isStreaming(id)) return;
      if (active?.includes(id)) {
        await attachOrExplain(id);
        return;
      }
      // The store is consulted whenever the view is not (yet) this
      // conversation's: on mount before React has flushed the cached thread
      // into state, and for the one render after a switch.
      const cached = getHistoryStore().get(id)?.messages ?? [];
      const thread =
        viewRef.current.id === id && viewRef.current.messages.length > 0
          ? viewRef.current.messages
          : cached;
      const last = thread.at(-1);
      if (!last || last.role !== 'user') {
        // The thread ends on an answer (or has nothing in it yet): an
        // ordinary refresh is enough, and it is safe even when the status
        // question failed — a non-forced load serves the cache whenever the
        // cache is what the server has.
        await loadInto(id, false);
        return;
      }
      // Work happening HERE — an upload in this tab, a send between the click
      // and the request — is newer than anything the server can tell us, and
      // replacing the turn under it is the critical bug (F1).
      if (
        datasetUploadRef.current?.messageId === last.id ||
        pendingSendRef.current.has(id)
      ) {
        return;
      }
      const intentId = last.meta?.intent?.id;
      if (!intentId) {
        // Nothing to look up: an old row, or one carrying only the
        // 2026-09-09 marker. Server truth is all there is to ask for — and a
        // FORCED read (which replaces what we hold) is only justified once
        // the server has actually said nothing is running.
        await loadInto(id, active !== null);
        return;
      }
      const report = await fetchChatRequest(intentId);
      if (activeIdRef.current !== id || isStreaming(id)) return;
      if (report.kind === 'unauthenticated') return; // sign-in is being routed
      if (report.kind === 'unavailable') {
        // Includes the 404 an orchestrator without this route answers with:
        // a new frontend against an old backend must fall back to the
        // /chat/active behaviour, never to "never sent" (CONTRACT.md).
        if (report.status === 404 && active) {
          await loadInto(id, true);
          return;
        }
        setStatusUnknown(true);
        settleLoading(id);
        return;
      }
      setStatusUnknown(false);
      if (report.kind === 'unknown-intent') {
        // The server states it never received this send. THIS is the only
        // route to "never sent".
        markIntentState(id, last.id, {
          state: 'unsent',
          reason: 'The request never reached the server.',
        });
        settleLoading(id);
        return;
      }
      if (report.live || (report.status === 'interrupted' && report.resumable)) {
        markIntentState(id, last.id, {
          state: report.live ? 'processing' : 'interrupted',
          ...(report.generationId ? { generation_id: report.generationId } : {}),
          attempt: report.attempt,
        });
        await attachOrExplain(id);
        return;
      }
      if (report.status === 'completed' || report.answerPersisted) {
        markIntentState(id, last.id, { state: 'completed' });
        await loadInto(id, true);
        return;
      }
      if (report.status === 'failed' || report.status === 'cancelled') {
        markIntentState(id, last.id, {
          state: report.status === 'cancelled' ? 'cancelled' : 'failed',
          reason: 'The server stopped working on this answer.',
        });
        await loadInto(id, true);
        return;
      }
      if (report.status === 'queued') {
        // Parked for the main model's recovery (CONTRACT §8.3 step 5): held,
        // not failed, not "never sent". The turn says so — in the server's
        // own words when it already has them — and the poll keeps looking;
        // the tick that finds `live` attaches to the resumed generation.
        markIntentState(id, last.id, {
          state: 'queued',
          // A reason carried over from an earlier failure of the same
          // intent describes something else; only a queued turn's is kept.
          reason:
            (last.meta?.intent?.state === 'queued'
              ? last.meta.intent.reason
              : undefined) ?? copyForCategory('MODEL_RECOVERING').message,
          ...(report.generationId ? { generation_id: report.generationId } : {}),
          attempt: report.attempt,
        });
        settleLoading(id);
        return;
      }
      // accepted / running with nothing live in this process yet: the answer
      // is coming. Keep the turn honest and let the next poll look again.
      markIntentState(id, last.id, {
        state: 'accepted',
        ...(report.generationId ? { generation_id: report.generationId } : {}),
        attempt: report.attempt,
      });
      settleLoading(id);
    },
    [attachOrExplain, loadInto, markIntentState, settleLoading],
  );

  // Initial load: cached history immediately, then auth check → one-time
  // migration → server refresh (V2 §4a/§4b); evict-toast wiring, ?c= deep
  // link, responsive sidebar default.
  useEffect(() => {
    // Only the no-IndexedDB fallback cache can still hit the localStorage
    // quota; when it trims, say so once — calmly — instead of the old
    // red-pill-per-conversation cascade. Server copies are unaffected.
    let lastEvictToast = 0;
    setEvictListener(() => {
      const now = Date.now();
      if (now - lastEvictToast > 60_000) {
        lastEvictToast = now;
        toast(
          'Browser cache is full — oldest cached conversations were trimmed locally. Your chats are safe on the server.',
        );
      }
      refreshList();
    });
    refreshList();

    // Reload keeps the open chat: adopt the ?c= id immediately; its cached
    // messages render right after the cache hydrates (below), and server
    // truth (plus any still-running generation) is reconciled after that.
    const wanted = new URLSearchParams(window.location.search).get('c');
    if (wanted) {
      bootReconcileRef.current = wanted;
      setActiveId(wanted);
      activeIdRef.current = wanted;
      setPrefs(loadPrefs(window.localStorage, wanted));
      // Before the cache has even hydrated there is an id and no messages,
      // which rendered the New Chat greeting for a conversation that has
      // history. Cleared below the moment we know what this chat holds.
      setLoadingId(wanted);
    } else {
      /**
       * No ?c= — the app opened straight onto a blank chat, and that chat's
       * prefs are DEFAULT_PREFS, because that is what `useState` above was
       * given. The STORED draft slot is not consulted for rendering, so it can
       * still hold whatever a previous session left in it; write the defaults
       * over it so storage says what the screen says.
       *
       * Not cosmetic. `send()` calls `adoptDraftPrefs` when it creates the
       * conversation, and that reads the slot from storage — so a stale draft
       * would leave the request correct (it goes through `prefsRef`) while
       * snapping the composer to Salesforce/Think the instant the first message
       * landed. Opening the app must not need a New Chat click to be neutral.
       */
      savePrefs(window.localStorage, null, DEFAULT_PREFS);
    }

    if (window.matchMedia('(max-width: 767px)').matches) {
      setSidebarOpen(false);
    }

    let cancelled = false;
    void (async () => {
      let store = getHistoryStore();
      // IndexedDB hydration (single-digit ms; instant for the fallback).
      await store.ready();
      if (cancelled) return;
      refreshList();
      if (wanted && activeIdRef.current === wanted) {
        const cached = store.get(wanted);
        if (cached && cached.messages.length > 0 && !isStreaming(wanted)) {
          setMessages(cached.messages);
          settleLoading(wanted);
        }
      }
      // Whatever happens with auth/refresh below, the running-generation
      // check MUST run before the composer unlocks — sending during that gap
      // cancels the detached generation and silently loses its answer.
      const settleReconcile = () => {
        if (!cancelled) setReconciling(false);
      };
      const me = await fetchMe();
      if (cancelled) return;
      if (!me.ok) {
        if (me.status === 401 || me.status === 403) {
          // Signed out. The cookie is HttpOnly, so only the server can say
          // so — hard-redirect rather than keep serving cached data to
          // whoever is at the keyboard now. A removed or deactivated
          // account is told WHY, on its own page (2026-09-03).
          void handleSessionEnd(me);
          return;
        }
        // Offline (status 0) or the orchestrator failing (5xx — still
        // booting, a network blip): carry on with the cache, but never
        // leave a running generation unguarded.
        //
        // fe-chat F5: this used to fetch /chat/active for the SIDEBAR and
        // then return without ever attaching — so a generation that was
        // running server-side rendered as a bare user turn (with the old
        // marker, the red notice), the composer unlocked, and only the poll
        // eventually brought the answer. A failed /auth/me says nothing at
        // all about the generation, so the same reconciliation runs.
        if (wanted) {
          try {
            await reconcileConversation(wanted);
          } finally {
            if (!cancelled) settleLoading(wanted);
          }
        }
        settleReconcile();
        return;
      }
      setFeatures(me.features);
      // Prefs are sticky. A member whose Salesforce access was removed
      // yesterday must not reopen the app in Salesforce mode with a trust
      // footer promising a mode the server will not run (composerMenu).
      setPrefs((current) => {
        const corrected = prefsForFeatures(current, me.features);
        return corrected === current ? current : corrected;
      });
      let switchedAccount = false;
      if (store.setActiveUser(userScopeKey(me))) {
        // A DIFFERENT account signed in on this browser: its local data was
        // just wiped — rebind to the new account's own database before
        // anything is written, and drop the stale view (the ?c= fast path
        // above may have already painted the previous account's cache).
        switchedAccount = true;
        store = await rebuildHistoryStore();
        if (cancelled) return;
        await store.ready();
        if (cancelled) return;
        setMessages([]);
        setActiveId(null);
        activeIdRef.current = null;
        setLoadingId(null);
        setUrlConversation(null);
        setPrefs({ ...DEFAULT_PREFS });
        refreshList();
      }
      try {
        const migrated = await store.migrateLocalConversations();
        if (migrated > 0) {
          toast(
            `Moved ${migrated} local conversation${migrated === 1 ? '' : 's'} to your account.`,
          );
        }
      } catch {
        // Migration retries on the next sign-in; nothing is lost locally.
      }
      await store.refresh();
      if (cancelled) return;
      refreshList();
      updateCheckRef.current.ready = true;

      try {
        // After an account switch `wanted` names the PREVIOUS account's
        // conversation — nothing of it may be reconciled for this one.
        if (wanted && !switchedAccount) {
          // Ask the server what is running and what became of the last send
          // BEFORE anything on screen is replaced or concluded — the whole
          // of the mount reconciliation now lives in one place, shared with
          // the poll and with reopening a chat, so the three can no longer
          // disagree about what "no stream in this tab" means.
          await reconcileConversation(wanted);
          if (
            !cancelled &&
            activeIdRef.current === wanted &&
            !isStreaming(wanted) &&
            store.get(wanted) === null &&
            store.wasNotFound?.(wanted) === true
          ) {
            // The server answered 404 and nothing of it is cached: there is no
            // such conversation for this account. Keeping the id on screen
            // opened a silent New Chat under it — a first message would have
            // been sent into a conversation that does not exist, and a reload
            // repeated the whole thing. Say so, drop the id from the URL, and
            // start the chat that is actually on screen from the defaults.
            setMessages([]);
            setActiveId(null);
            activeIdRef.current = null;
            setLoadingId(null);
            setUrlConversation(null);
            setPrefs({ ...DEFAULT_PREFS });
            savePrefs(window.localStorage, null, DEFAULT_PREFS);
            setMissingConversation(true);
          }
        }
      } finally {
        settleReconcile();
        // Every early return above (signed out, offline, account switch) also
        // ends the restore, so the loader can never outlive it — and a
        // reconciliation that threw must not leave a spinner behind either.
        // A live stream is the one thing allowed to keep it: it settles the
        // loader itself on delivery.
        if (wanted && !cancelled && !isStreaming(wanted)) settleLoading(wanted);
      }
    })().finally(() => {
      // Every exit, early returns included, hands the id back to the poll.
      // Not after a cleanup: a StrictMode re-run has claimed it again.
      if (!cancelled && bootReconcileRef.current === wanted) {
        bootReconcileRef.current = null;
      }
    });
    return () => {
      cancelled = true;
    };
    // settleLoading is useCallback([])-stable, so listing it keeps the effect
    // mount-only exactly as before; so is reconcileConversation and the
    // callbacks it is built from.
  }, [reconcileConversation, refreshList, setUrlConversation, toast, settleLoading]);

  const persist = useCallback(
    (conversationId: string, msgs: ChatMessage[]) => {
      getHistoryStore().saveMessages(conversationId, msgs);
      refreshList();
    },
    [refreshList],
  );

  // Mirror live streams into the view + sidebar (lib/streams.ts): tokens for
  // the OPEN chat update the thread; every chat's spinner state re-renders.
  useEffect(() => {
    return subscribeStreams((id) => {
      setStreamTick((t) => t + 1);
      const s = getLiveStream(id);
      if (!s) return;
      if (s.status !== 'streaming') {
        refreshList(); // finished → reorder list
        // Name the chat from the exchange that just completed. Fired here,
        // after the answer has fully streamed, rather than from the server:
        // nothing pulls a server-side title change into this cache except a
        // full refresh, so a title written behind our back would stay
        // invisible until the next page load. The store no-ops unless the
        // conversation still has its auto-derived title.
        if (s.status === 'done') {
          void getHistoryStore()
            .generateTitle(id)
            .then(refreshList)
            .catch(() => undefined);
        }
        // Clear it from the polled set NOW: waiting for the next 8s poll left
        // the sidebar spinner turning for seconds after the answer landed.
        setServerActive((prev) =>
          prev.includes(id) ? prev.filter((x) => x !== id) : prev,
        );
      }
      if (id !== activeIdRef.current) return;
      // What this tab knows about a stream it lost, mirrored so the turn can
      // say "Resuming…" or "Checking with the server…" instead of the app
      // pretending nothing is happening.
      setReconnect(s.reconnect ?? null);
      if (s.status !== 'streaming') {
        // The continuation this answer belongs to is over — however it ended.
        // The lock was only ever cleared when the CONVERSATION changed, so a
        // card whose run failed, was stopped, or lost its connection sat with
        // "Continuing your request…" under it and every control disabled,
        // permanently, with no way back except switching chats.
        setSubmittingClarificationId(null);
      }
      setMessages([...s.messages]);
      setStreaming(s.status === 'streaming');
      // The stream owns the screen now, so the history loader is done.
      setLoadingId((current) => (current === id ? null : current));
      if (s.status === 'unreachable') setUnreachable(true);
    });
  }, [refreshList]);

  // 2026-09-13: a refused whole-thread PUT adopts the SERVER's copy into the
  // cache (lib/history pushAll). Folded into the view at once, rather than on
  // the next 8-second poll: until then the screen showed this tab's copy
  // while the cache held the server's, and "Try again" in that window acted
  // on a thread that no longer existed. A conversation with a stream in this
  // tab is left to the stream, which owns the screen until it ends.
  useEffect(() => {
    const store = getHistoryStore();
    return store.subscribe?.((id) => {
      if (id !== activeIdRef.current || isStreaming(id)) return;
      const cached = store.get(id);
      if (cached) adoptServerMessages(id, cached.messages);
    });
  }, [adoptServerMessages]);

  // Poll for generations still running server-side: powers the sidebar
  // spinner across reloads and pulls in answers that finished while this
  // conversation wasn't on screen.
  useEffect(() => {
    let stopped = false;
    async function tick() {
      if (document.hidden) return;
      const id = activeIdRef.current;
      // The mount effect is reconciling this deep link right now.
      if (id && bootReconcileRef.current === id) return;
      if (!id) {
        // No conversation open: the sidebar still wants the busy set, and a
        // failure to get it is not news worth showing anywhere.
        try {
          const active = await fetchServerActive();
          if (!stopped) {
            setServerActive(active);
            setStatusUnknown(false);
          }
        } catch {
          if (!stopped) setStatusUnknown(true);
        }
        return;
      }
      // fe-chat F1: this is where the 8-second poll used to force-load
      // server history over a turn whose files were still uploading in THIS
      // tab — replacing the message (and its id), killing the upload
      // indicator and raising the "never sent" notice on a send that had not
      // even been made yet. The reconciliation below asks first, never
      // replaces a turn this tab is still working on, and folds server truth
      // into the view instead of overwriting it.
      await reconcileConversation(id);
    }
    void tick();
    const timer = window.setInterval(() => void tick(), 8000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [reconcileConversation]);

  /**
   * 2026-10-02 (second device): did another device write to the open chat?
   *
   * The poll above never asks: a non-forced load serves the cache, and only
   * the list says a chat moved on. So a desktop that had the chat open showed
   * its cached thread without the photo and PDF a phone had just sent, for
   * good. One list read here; the conversation itself is fetched only when
   * the list says the server wrote it after this browser last read it.
   * Called when a chat is opened from the sidebar and when the tab comes back
   * into view — never on a timer.
   */
  const checkForUpdates = useCallback(async () => {
    const check = updateCheckRef.current;
    const now = Date.now();
    if (!check.ready || check.running || now - check.at < UPDATE_CHECK_MIN_MS) return;
    check.running = true;
    check.at = now;
    try {
      const store = getHistoryStore();
      if (!(await store.refreshActive?.())) return;
      refreshList();
      const id = activeIdRef.current;
      if (!id || bootReconcileRef.current === id || isStreaming(id)) return;
      if (store.isStale?.(id)) {
        // Another device wrote to it: a turn sent from an old page may have
        // photos the server stored after this page read the chat's list.
        mediaListRef.current.forget(id);
        await reconcileConversation(id);
      }
    } finally {
      check.running = false;
    }
  }, [reconcileConversation, refreshList]);

  useEffect(() => {
    const onReturn = () => {
      if (!document.hidden) void checkForUpdates();
    };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    return () => {
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
    };
  }, [checkForUpdates]);

  // H-01: an upload indicator belongs to the chat it was started in; leaving
  // it on screen in another conversation would describe nothing.
  //
  // Compared rather than cleared outright: the FIRST message of a new chat
  // creates the conversation inside the same send that starts the upload, so
  // an unconditional reset here fired on that brand-new id and wiped the
  // indicator a moment after it was set.
  useEffect(() => {
    setDatasetUpload((prev) =>
      prev && prev.conversationId === activeId ? prev : null,
    );
  }, [activeId]);

  const stopStreaming = useCallback(() => {
    stopStream(activeIdRef.current);
  }, []);

  /**
   * NEW-24 — follow the bottom of a growing answer, at most once per frame.
   *
   * This ran once per token, from a passive effect: `scrollHeight` forced a
   * synchronous layout immediately after the commit, the write that followed
   * invalidated it again, and the next token repeated both before the browser
   * had painted anything. Measured 502 forced layout round-trips for a
   * 500-delta answer — layout thrash in lockstep with the stream, which is a
   * large part of what the stutter actually was.
   *
   * Now the read and the write happen together inside the frame the browser
   * is about to paint, and a frame already booked is reused rather than
   * stacked. `matchMedia` is not consulted here at all: this path never
   * animates, so reduced motion has nothing to say about it (it still governs
   * the explicit "Jump to latest" below).
   */
  const followFrame = useRef<number | null>(null);
  const followBottom = useCallback(() => {
    if (followFrame.current !== null) return;
    followFrame.current = requestAnimationFrame(() => {
      followFrame.current = null;
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
    });
  }, []);

  // No frame may repaint into a view that is gone.
  useEffect(
    () => () => {
      if (followFrame.current !== null) {
        cancelAnimationFrame(followFrame.current);
        followFrame.current = null;
      }
    },
    [],
  );

  const scrollToBottom = useCallback(
    (smooth: boolean) => {
      const el = scrollRef.current;
      if (!el) return;
      // Asking to go to the bottom is asking to follow again.
      followRef.current = true;
      if (!smooth) {
        followBottom();
        return;
      }
      const reduced = window.matchMedia(
        '(prefers-reduced-motion: reduce)',
      ).matches;
      el.scrollTo({
        top: el.scrollHeight,
        behavior: reduced ? 'auto' : 'smooth',
      });
    },
    [followBottom],
  );

  /**
   * NEW-25 — where the viewport is, without measuring anything on the scroll
   * path.
   *
   * This used to be an `onScroll` handler that read `scrollHeight`,
   * `scrollTop` and `clientHeight` and then called `setAtBottom`. Three
   * forced layouts per native scroll event, and a scroll gesture produces
   * them at 60-120 Hz — on a DOM that is dirty by definition, because the
   * answer changed on the frame before. That is the classic scroll-jank
   * shape: the browser cannot service the gesture because every event drags
   * a full layout of a long conversation behind it.
   *
   * Two observers on a sentinel at the end of the thread answer the same
   * question for free. They run off the scroll path, measure nothing
   * synchronously, and only report when the answer actually CHANGES — which
   * during ordinary following is never, because the sentinel stays in view.
   *
   *   `atBottom`   — 80 px of slack, the existing "Jump to latest" threshold.
   *   `nearBottom` — tight, and the only thing auto-follow is allowed to
   *                  read. Keeping it tight is what removes the band in
   *                  which the app used to drag the user back down: any real
   *                  scroll away from the bottom, by any input device, takes
   *                  the sentinel out of view and stops the follow at once.
   */
  const bottomRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  /**
   * Is auto-follow armed? A ref, not state: a gesture must be able to call
   * off the follow without re-rendering the conversation it is trying to let
   * the user read.
   */
  const followRef = useRef(true);

  useEffect(() => {
    const root = scrollRef.current;
    const target = bottomRef.current;
    if (!root || !target || typeof IntersectionObserver === 'undefined') return;

    const button = new IntersectionObserver(
      (entries) => {
        const visible = entries[entries.length - 1].isIntersecting;
        setAtBottom((current) => (current === visible ? current : visible));
      },
      { root, rootMargin: '0px 0px 80px 0px', threshold: 0 },
    );
    const follow = new IntersectionObserver(
      (entries) => {
        const visible = entries[entries.length - 1].isIntersecting;
        nearBottomRef.current = visible;
        // Arriving back at the bottom is the gesture that means "follow
        // again" — whatever the user got there with.
        if (visible) followRef.current = true;
      },
      // A few pixels of tolerance for sub-pixel layout, not a band to fight in.
      { root, rootMargin: '0px 0px 8px 0px', threshold: 0 },
    );
    button.observe(target);
    follow.observe(target);
    return () => {
      button.disconnect();
      follow.disconnect();
    };
  }, []);

  /**
   * User intent, read straight off the gesture — no DOM access at all.
   *
   * Registered directly so they can be PASSIVE: neither handler calls
   * preventDefault (they only read `deltaY` and touch coordinates), so the
   * browser must never wait on them before scrolling. React would attach its
   * own listeners for these, and passive-by-default is not something to rely
   * on implicitly for the one path this bug is about.
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) followRef.current = false;
      else if (nearBottomRef.current) followRef.current = true;
    };
    let lastTouchY = 0;
    const onTouchStart = (e: TouchEvent) => {
      lastTouchY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? 0;
      // Finger travelling DOWN drags the content down, i.e. scrolls up.
      if (y > lastTouchY + 2) followRef.current = false;
      else if (y < lastTouchY - 2 && nearBottomRef.current) {
        followRef.current = true;
      }
      lastTouchY = y;
    };

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
    };
  }, []);

  // A different conversation follows again from the start.
  useEffect(() => {
    followRef.current = true;
    nearBottomRef.current = true;
  }, [activeId]);

  // Auto-scroll while content grows, unless the user scrolled up (§9).
  useEffect(() => {
    if (followRef.current && nearBottomRef.current) followBottom();
  }, [thread, followBottom]);

  /** Debounced (300 ms) so typing doesn't re-render the meter per keystroke. */
  const handleDraftChange = useCallback((text: string) => {
    // Undebounced: what a reload the person asks for must keep (useBuildCheck).
    draftTextRef.current = text;
    if (draftTimer.current !== null) window.clearTimeout(draftTimer.current);
    draftTimer.current = window.setTimeout(() => setDraft(text), 300);
  }, []);

  /**
   * Cancel a pending draft debounce on unmount.
   *
   * The timer above is cleared on the NEXT keystroke but never when the
   * component goes away, so the last one always outlived it. It then fires,
   * calls setDraft, and React reaches for `window` on a tree that no longer
   * has one. In the browser that is a harmless update to a dead component; in
   * the suite it surfaced as an unhandled `ReferenceError: window is not
   * defined` AFTER all 961 tests had passed, failing CI with exit 1 while
   * every single test was green -- the sibling setInterval above already gets
   * this treatment.
   */
  useEffect(() => {
    return () => {
      if (draftTimer.current !== null) {
        window.clearTimeout(draftTimer.current);
        draftTimer.current = null;
      }
    };
  }, []);

  /**
   * Ask the server what a compaction would fold right now.
   *
   * Called only when the meter's tooltip OPENS (hover or focus) and after a
   * compaction — never per keystroke. Any failure is "unknown", not "nothing":
   * an unreachable orchestrator must not disable a control that still works.
   */
  const refreshFoldable = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id) {
      setFoldableTurns(null);
      return;
    }
    try {
      const res = await fetch(
        `/api/history/conversations/${encodeURIComponent(id)}/summary`,
        { cache: 'no-store' },
      );
      if (!res.ok) throw new Error(String(res.status));
      const counts = readFoldableCounts(await res.json());
      // The chat may have been switched while this was in flight.
      if (activeIdRef.current !== id) return;
      setFoldableTurns(counts ? counts.foldableTurns : null);
    } catch {
      if (activeIdRef.current === id) setFoldableTurns(null);
    }
  }, []);

  /** The meter tooltip opened or closed; only opening costs a request. */
  const handleMeterOpenChange = useCallback(
    (open: boolean) => {
      if (open) void refreshFoldable();
    },
    [refreshFoldable],
  );

  /**
   * Compact, from the context ring in the composer.
   *
   * Two things this deliberately does NOT do any more:
   *
   * - It does not touch the context ring. It used to be forced to zero
   *   the instant this returned, on the assumption that the next request had
   *   to be smaller. It does not have to be, and measurably often is not — so
   *   the reading stayed a fiction until the following reply replaced it with
   *   a number that could be HIGHER than before the user pressed the button.
   *   The last server-measured usage now simply stands until the server sends
   *   another one.
   * - It does not believe `compacted: true` on its own. `requestCompact`
   *   confirms it against the summary endpoint first, because the server
   *   reports a fold as successful even when the summary it stored is empty.
   *
   * Duplicate presses are suppressed in `lib/compact` (per conversation), so
   * the guarantee holds even if a click gets past the disabled button.
   */
  const compactNow = useCallback(() => {
    const id = activeIdRef.current;
    if (!id || isCompacting(id)) return;
    setCompacting(true);
    void (async () => {
      try {
        const run = await requestCompact(
          id,
          messagesRef.current.filter((m) => m.content),
        );
        // null = another compaction for this chat was already in flight.
        // Nothing happened, so say nothing.
        if (!run) return;
        // The chat may have been switched while this was in flight; its
        // result belongs to the conversation that asked for it.
        if (activeIdRef.current !== id) return;
        setFoldableTurns(run.foldableTurns);
        // The toast is now the whole report. The popover's lasting
        // "Compacted N earlier messages" line went with the popover; the way
        // into the SummaryPanel is still on the compaction notice in the
        // transcript (MessageRow's onShowSummary).
        toast(run.outcome.message, run.outcome.tone);
      } finally {
        setCompacting(false);
      }
    })();
  }, [toast]);

  /* --------------------------------- Salesforce Intelligence Mode */

  // The question this thread is waiting on, read from the LAST assistant
  // message. Deriving it from the thread rather than holding it in its own
  // state is what makes it survive a reload for free: the message comes back
  // from history with `meta.clarification` on it, and the card rebuilds.
  const pending = pendingClarification(thread);
  const pendingRef = useRef<ClarificationRequest | null>(null);
  pendingRef.current = pending;

  // Set by "Something else": the NEXT composer submit is the answer to this
  // question rather than a new message.
  const [customAnswerFor, setCustomAnswerFor] =
    useState<ClarificationRequest | null>(null);
  const customAnswerRef = useRef<ClarificationRequest | null>(null);
  customAnswerRef.current = customAnswerFor;

  // A pending question belongs to ONE conversation. Without this, opening
  // another chat left the composer waiting to answer a question that is not on
  // screen — and the next thing typed there would resume the wrong intent.
  useEffect(() => {
    setCustomAnswerFor(null);
    setSubmittingClarificationId(null);
    // An open editor belongs to a turn in the chat being left behind, and its
    // id means nothing in the next one. Neither does a branch selection.
    setEditingMessageId(null);
    setBranchSelection({});
  }, [activeId]);

  // Starter card + server-side pending state. Loaded when the chat changes and
  // when Salesforce is switched on — the options are filtered server-side to
  // what this connection can actually query, so they cannot be computed here.
  useEffect(() => {
    if (!activeId || !prefs.salesforce) {
      setStarterOptions([]);
      return;
    }
    let cancelled = false;
    void fetchSalesforceContext(activeId).then((context) => {
      if (!cancelled) setStarterOptions(context.options);
    });
    return () => {
      cancelled = true;
    };
  }, [activeId, prefs.salesforce]);

  const updatePrefs = useCallback(
    (next: ChatPrefs) => {
      const id = activeIdRef.current;
      // Switching the source OFF with a question on screen must cancel it
      // SERVER-side. The card disappearing is not what ends the question: the
      // orchestrator would still be waiting, and the next Salesforce message
      // here would be read as an answer to something the user dismissed.
      if (prefsRef.current.salesforce && !next.salesforce && id && pendingRef.current) {
        setCustomAnswerFor(null);
        void cancelClarification(id);
      }
      setPrefs(next);
      savePrefs(window.localStorage, id, next);
    },
    [],
  );

  // Deep Research is a ONE-SHOT command, not a mode: it applies to the send
  // that armed it and then disarms. Without this the pill stayed lit and the
  // user's next ordinary question silently became another multi-minute
  // report (review, 2026-08-30). prefs.deepResearch is also dropped on load,
  // so a reload cannot resurrect it either.
  const disarmDeepResearch = useCallback(() => {
    if (!prefsRef.current.deepResearch) return;
    const next = { ...prefsRef.current, deepResearch: false };
    setPrefs(next);
    savePrefs(window.localStorage, activeIdRef.current, next);
  }, []);

  const send = useCallback(
    (
      text: string,
      attachments: Attachment[],
      clarification?: ClarificationResponse | null,
      options?: SendOptions,
    ) => {
      // F14 / 10a: a double click delivers TWO submits before any state
      // update lands, and each used to become its own POST — which the
      // orchestrator honours by cancelling the first generation. The refs are
      // written synchronously (state would be a render behind), so the second
      // click finds the first one already in progress and does nothing.
      const openConversation = activeIdRef.current;
      if (
        openConversation &&
        (isStreaming(openConversation) || pendingSendRef.current.has(openConversation))
      ) {
        return;
      }
      if (options?.prefs) {
        // A slash command sets the mode for THIS send (2026-09-03). The ref
        // is updated synchronously on purpose: startStream below reads
        // prefsRef.current, and a state update alone would land after the
        // request had already gone out under the old prefs.
        prefsRef.current = options.prefs;
        setPrefs(options.prefs);
        savePrefs(window.localStorage, activeIdRef.current, options.prefs);
      }
      // Read (and release) the pending reference HERE — the one point at which
      // the turn is definitely being created. Every earlier refusal (streaming,
      // an empty box, an attachment still being read) returns from the composer
      // without ever calling this, so the reference simply stays put and the
      // user can send again; and from this line on it is durable on the message
      // itself rather than pending in the UI.
      const quoted = selectedContextRef.current;
      selectedContextRef.current = null;
      setSelectedContext(null);
      // What names a brand-new chat when the message has no words.
      const first = attachments[0] ?? null;
      // 2026-09-02: documents stack (any number since 2026-10-03). ONE small
      // document still rides inline — byte-identical wire to every
      // conversation before it.
      // Several documents, or any that skipped base64 for size, upload first
      // (chunked past the Cloudflare 100 MB edge cap) and the request sends
      // REFERENCES instead.
      const docAttachments = attachments.filter((a) => a.kind === 'pdf');
      // RC-3a (2026-10-02): decided from the DOCUMENTS, never from
      // `attachments[0]`. The composer keeps attach order, so a photo picked
      // before a PDF made `first` the photo: no `meta.attachments`, no
      // `pdfName`, and a small inline document that never reached the model
      // or history at all. The composer keeps at most ONE dataset per message
      // (option B, 2026-12-02), wherever it sits among the other files.
      const isPdf = docAttachments.length > 0;
      const dataset = attachments.find((a) => a.kind === 'dataset') ?? null;
      const isDataset = dataset !== null;
      // 2026-09-09: videos ALWAYS travel by reference (purpose=video); the
      // server starts the analysis the moment the bytes land.
      const videoAttachments = attachments.filter((a) => a.kind === 'video');
      // Images, documents and (option B, 2026-12-02) a dataset COEXIST in a
      // message. A dataset-only turn still answers through the dataset
      // engine; a MIXED one — a dataset next to a document or a photo — is
      // answered by the document or vision engine, which also reads the
      // dataset's stored profile as tables (`dataset_uploads`).
      const images = attachments.filter((a) => a.kind === 'image');
      const mixed = isDataset && (docAttachments.length > 0 || images.length > 0);
      // D7: on a mixed turn the documents ALWAYS travel by reference, so a
      // small document and a large one take the same road next to a dataset
      // (and none is ever left behind by the upload-first send below).
      const needsDocUpload =
        docAttachments.length > 1 ||
        docAttachments.some((a) => !a.base64 && !!a.file) ||
        videoAttachments.length > 0 ||
        (isDataset && docAttachments.length > 0);
      /**
       * Chat media (2026-10-02): the photos that actually TRAVEL — the ones
       * with bytes — and, index for index, the ids the server stores them
       * under (`image_ids`) and the turn records them by (`meta.images`).
       * Built from one list so the three can never disagree about which id
       * belongs to which photo.
       */
      const sentImages = images.filter((i) => i.base64);
      const sentImageIds = sentImages.map((i) => i.attachment_id);
      const imagesMeta = imagesMetaFor(
        sentImages.map((i) => ({
          attachment_id: i.attachment_id,
          name: i.name,
          dataUrl: i.dataUrl,
          width: i.width,
          height: i.height,
        })),
      );
      let conversationId = activeId;
      if (!conversationId) {
        const title = text || first?.name || '';
        const conv = getHistoryStore().create(title);
        conversationId = conv.id;
        setMissingConversation(false);
        setActiveId(conv.id);
        activeIdRef.current = conv.id;
        // The draft prefs become this conversation's prefs (V2 §4c).
        setPrefs(adoptDraftPrefs(window.localStorage, conv.id));
        refreshList();
      }
      setUrlConversation(conversationId);
      // A send continues the path ON SCREEN, so a follow-up asked while an
      // older version is selected belongs to that version's branch — not to
      // whichever branch happens to be newest.
      const userBranch = branchForAppend(
        messagesRef.current,
        threadRef.current,
      );
      // One id for this send, whatever happens to it from here: the POST
      // carries it, the turn stores it, a retry re-uses it, and the server
      // records it — so an acknowledgement lost to a reload is a question the
      // browser can ASK rather than a fact it has to guess at.
      const intentId = newIntentId();
      /**
       * Identity per attachment, minted here and never derived from position
       * or name (F8a/F8b): a list filtered by `id` moves every index under a
       * sibling that is still uploading, and two `invoice.pdf` in one turn is
       * perfectly legal. `uploadable` below is walked in exactly this order.
       */
      const uploadable = [...docAttachments, ...videoAttachments];
      const attachmentIds = new Map<string, string>();
      for (const a of uploadable) {
        // The composer mints this at SELECTION, which is where the contract
        // puts it (an early upload is already running under it by the time
        // Send is pressed). Minting one here is the fallback for an
        // attachment that arrived without one — a reuse path, or a chip
        // built before the field existed.
        const chosen =
          (a as Attachment & { attachment_id?: string }).attachment_id ??
          newIntentId();
        attachmentIds.set(a.clientId, chosen);
      }
      if (dataset) {
        // The dataset's identity, under the same rule: the composer's when it
        // has one. Its entry is found by this id, never by position, because
        // on a mixed turn it sits AFTER the documents and videos.
        attachmentIds.set(
          dataset.clientId,
          (dataset as Attachment & { attachment_id?: string }).attachment_id ??
            newIntentId(),
        );
      }
      const userMessage: ChatMessage = {
        id: newId(),
        role: 'user',
        content: text,
        imageDataUrl: images[0]?.dataUrl,
        imageDataUrls:
          images.length > 1 ? images.map((i) => i.dataUrl) : undefined,
        // V8: a PDF attachment shows a chip (filename) in the bubble — the
        // name of `meta.attachments[0]`, which is what the history loader
        // rebuilds it from on any other device (RC-3a: never a photo's).
        pdfName: isPdf
          ? docAttachments[0]?.name
          : isDataset
            ? dataset?.name
            : videoAttachments[0]?.name,
        // 2026-08-21: attachments ride on meta, so the file card can be
        // rendered by any browser from server history — pdfName alone never
        // left this browser's cache. (`meta.pasted` rode here the same way
        // until 2026-09-04, when the composer stopped turning a long paste
        // into a chip; turns already stored with it still render and still
        // fold — this is only the write side.)
        meta: metaWithBranch(
          isPdf || isDataset || quoted || videoAttachments.length > 0
            ? {
                route: 'chat',
                // Round-trips through server history, renders from history in
                // any browser, and is folded into the model text at request
                // time (lib/streams.ts) rather than written into `content`.
                ...(quoted ? { selected_context: quoted } : {}),
                ...(isPdf || isDataset || videoAttachments.length > 0
                  ? {
                      // EVERY document, in attach order (2026-09-02). One
                      // entry used to stand for the lot, which meant the sent
                      // bubble showed one chip for five files and only the
                      // first ever received its durable server id. Videos
                      // follow the documents, in the same order the upload
                      // loop below walks them, so ids link back correctly.
                      // The dataset, when there is one, comes LAST (option B,
                      // 2026-12-02); a dataset-only turn is the single entry
                      // it always was.
                      attachments: [
                        ...uploadable.map((a) => ({
                            name: a.name,
                            kind: a.kind === 'video' ? ('video' as const) : ('pdf' as const),
                            // The durable identity of THIS file, carried
                            // through persistence so the upload that lands
                            // last still knows which entry is its own.
                            attachment_id: attachmentIds.get(a.clientId),
                            ...(a.file ? { bytes: a.file.size } : {}),
                            // Where its bytes are, as this tab last knew.
                            // Only the server ever declares `uploaded`. A
                            // document small enough to ride INSIDE the
                            // request is merely `selected`: the answer does
                            // not wait on its bytes reaching the server.
                            upload_state: needsDocUpload
                              ? ('uploading' as const)
                              : ('selected' as const),
                          })),
                        ...(dataset
                          ? [
                              {
                                name: dataset.name ?? 'file',
                                kind: 'dataset' as const,
                                attachment_id: attachmentIds.get(dataset.clientId),
                                ...(dataset.file ? { bytes: dataset.file.size } : {}),
                                upload_state: 'uploading' as const,
                              },
                            ]
                          : []),
                      ],
                    }
                  : {}),
              }
            : undefined,
          userBranch,
        ),
        createdAt: Date.now(),
      };
      // Chat media (2026-10-02): the photos' references, written HERE by the
      // browser so they ride this turn's first history push. Nothing else is
      // added to a turn without photos, so its meta keeps its exact key set.
      userMessage.meta = withImagesMeta(userMessage.meta, imagesMeta);
      // NEW-09: keep the original Files for this tab so the cards below can be
      // OPENED. Positional and keyed by message id, because two turns are
      // allowed to attach two different files both called `invoice.pdf`, and
      // the order here is exactly the order MessageRow renders them in.
      //
      // RC-3a (2026-10-02): photos and files in SEPARATE index spaces. This
      // stored `[first]` for a document turn and the photos otherwise, so a
      // turn with both kept one list for two sets of cards: photo 0 and
      // document 0 shared a slot, and clicking the photo opened the PDF.
      const held = (list: Attachment[]) =>
        list.map((a) => (a.file ? { name: a.name, mime: a.file.type, blob: a.file } : null));
      // Option B: the file space follows `meta.attachments` index for index —
      // documents, then a hole per video (its bytes are never held here), then
      // the dataset. A turn with no dataset keeps the list it always had.
      rememberAttachmentFiles(
        userMessage.id,
        dataset
          ? [...held(docAttachments), ...videoAttachments.map(() => null), ...held([dataset])]
          : held(docAttachments),
      );
      rememberAttachmentFiles(userMessage.id, held(images), 'image');
      // Keep the payloads in memory so regenerate/retry re-send the same
      // question WITH its attachments (never persisted — see lib/attachments).
      //
      // EVERY document, not the first (2026-09-03). This line used to keep
      // `[first]` alone, which is where a four-document turn lost three files
      // on its way back through regenerate and edit: the resend read what was
      // remembered, and one document was all there was. Documents are stored
      // in attach order because `resendOptionsFor` matches them to
      // `meta.attachments` by POSITION — never by name, since two files may
      // share one.
      //
      // Option B (2026-12-02): a mixed turn's photos and documents are kept
      // too. A dataset itself never is — it is resent by reference — and a
      // dataset-only turn has nothing else, so it still remembers nothing.
      rememberAttachments(userMessage.id, [
        ...sentImages.map((i) => ({
          kind: 'image' as const,
          name: i.name,
          base64: i.base64,
          // The id the server stores this photo under, so a resend sends
          // the same `image_ids` as the first send did.
          attachment_id: i.attachment_id,
        })),
        ...docAttachments
          .filter((d) => d.base64)
          .map((d) => ({
            kind: 'pdf' as const,
            name: d.name,
            base64: d.base64,
            // The identity these bytes belong to, so a resend matches them
            // to the right entry even when a sibling's upload moved the
            // positions around (lib/attachments, fe-attach F1).
            ...(attachmentIds.has(d.clientId)
              ? { attachment_id: attachmentIds.get(d.clientId) }
              : {}),
          })),
      ]);
      // `turns` is everything STORED (sibling branches included); `context`
      // is the single path the model is sent.
      const turns = [...messagesRef.current, userMessage];
      const context = [...threadRef.current, userMessage];
      // 2026-09-13: in a conversation that already has versions the answer's
      // tree position is also sent to the server (`answer_branch`), which
      // stores it on the row. A row without one attaches to whatever precedes
      // it, and after a fork that is not reliably this question. An ordinary
      // linear send keeps its byte-identical body.
      const announceBranch = hasBranches(messagesRef.current);
      const answerBranch = announceBranch
        ? answerBranchFor(turns, userMessage, intentId)
        : branchForAppend(turns, context);
      // Recorded WITH the intent, so a retry of this send — even one that
      // never reached startStream (an upload that failed) — sends the same.
      const intentBranch = announceBranch ? { answer_branch: answerBranch } : {};
      persist(conversationId, turns);
      // H-01: the turn goes on screen HERE, not as a side effect of opening a
      // stream. `persist` only writes the store and the sidebar, so a dataset
      // send — which cannot start its stream until the upload finishes — used
      // to clear the composer and then show nothing at all, for as long as a
      // 200 MB file took. Rendering is not generation's job.
      setMessages(turns);
      setAtBottom(true);
      setUnreachable(false);
      // A dataset has to be uploaded before a stream can exist, so say that
      // instead of claiming the model is already running (see datasetUpload).
      const uploadsFirst = (isDataset && dataset?.file) || needsDocUpload;
      if (uploadsFirst) {
        setDatasetUpload({
          conversationId,
          messageId: userMessage.id,
          status: 'uploading',
        });
        pendingSendRef.current.add(conversationId);
        // The turn is already saved (above) so a reload keeps it; this says
        // the request has NOT gone out yet — and, unlike the 2026-09-09
        // `send_state`, it says it with an id the SERVER can be asked about
        // once it has. Moved on at every step below.
        userMessage.meta = {
          ...(userMessage.meta ?? {}),
          intent: { id: intentId, state: 'waiting_for_attachments', ...intentBranch },
        };
        persist(conversationId, turns);
      } else {
        userMessage.meta = {
          ...(userMessage.meta ?? {}),
          intent: { id: intentId, state: 'submitting', ...intentBranch },
        };
        persist(conversationId, turns);
        setStreaming(true);
      }
      // Sending moves the conversation on; an editor left open behind it is
      // about to be arguing with a thread that has changed underneath it.
      setEditingMessageId(null);

      if (uploadsFirst) {
        /**
         * Datasets and documents stream to their own endpoint and are then
         * referenced by the conversation, so the chat request stays small
         * whatever — and however many — the files weighed.
         *
         * Rewritten 2026-09-10 (F8a/F8b). Three rules, each of which was a
         * real failure:
         *
         * 1. `allSettled`, never `all`. `Promise.all` rejects on the FIRST
         *    failure while its siblings carry on uploading — into a `catch`
         *    that had already rewritten `meta.attachments`, so the sibling
         *    that landed a second later wrote its id into a list whose
         *    indexes had moved, or into nothing at all.
         * 2. Nothing is ever removed from `meta.attachments`. The old catch
         *    filtered it down to the files that had ids, which is how a
         *    two-video turn came back from a reload as a one-video turn with
         *    no record that the 400 MB file had ever been attached — and
         *    Send now then re-sent it silently short.
         * 3. Each file is matched by its own `attachment_id`, so completion
         *    order is irrelevant.
         */
        void (async () => {
          // Written inside the upload helpers below, which TypeScript cannot
          // follow — hence the widening casts, or both would read as `null`.
          let docRefs = null as { upload_id: string; name: string }[] | null;
          let videoRefs = null as { upload_id: string; name: string }[] | null;
          /** Entry lookup by identity — never by position. */
          const entryFor = (clientId: string) =>
            userMessage.meta?.attachments?.find(
              (a) => a.attachment_id === attachmentIds.get(clientId),
            );
          const failed: string[] = [];
          /** This turn's dataset upload id, once it lands (option B). */
          let datasetUploadId = null as string | null;
          const uploadDocuments = async () => {
            // In PARALLEL (2026-09-03), and a document that started
            // uploading when it was attached (Composer.withEarlyUpload)
            // is only awaited, not sent twice. Five 60 MB files used to
            // upload one after another on the send's critical path.
            const settled = await Promise.allSettled(
              uploadable.map(async (doc) => {
                // F11: an early upload belongs to the conversation it was
                // started in. A file attached in chat A and sent from chat B
                // must not ride A's upload id into B's request — the bytes
                // are re-sent under THIS conversation instead.
                const early =
                  doc.uploadPromise &&
                  ((doc as EarlyUpload).uploadConversationId ?? conversationId) ===
                    conversationId
                    ? await doc.uploadPromise
                    : null;
                let ref = early;
                if (!ref) {
                  // Reuse paths may carry only base64; the picker always
                  // keeps the File. Either way the server gets real bytes.
                  const src =
                    doc.file ??
                    new File(
                      [Uint8Array.from(atob(doc.base64), (c) => c.charCodeAt(0))],
                      doc.name,
                    );
                  ref = await uploadDocumentFile(
                    src,
                    conversationId,
                    doc.kind === 'video' ? 'video' : 'document',
                  );
                }
                // Link EACH file the moment it lands, not all of them once
                // the slowest has. A 400 MB video that never finishes must
                // not cost the 20 MB one next to it its identity: with the
                // id saved, the turn can be resent after a reload and the
                // analysis the server already ran stays reachable.
                const entry = entryFor(doc.clientId);
                if (entry) {
                  entry.id = ref.upload_id;
                  entry.upload_state = 'uploaded';
                  persist(conversationId, turns);
                }
                return { doc, ref };
              }),
            );
            const landed = new Map<string, { upload_id: string; name: string }>();
            settled.forEach((outcome, i) => {
              const doc = uploadable[i];
              if (outcome.status === 'fulfilled') {
                landed.set(doc.clientId, {
                  upload_id: outcome.value.ref.upload_id,
                  name: doc.name,
                });
                return;
              }
              failed.push(doc.name);
              const entry = entryFor(doc.clientId);
              if (entry && !entry.id) {
                // The browser's word, and provisional: the bytes stopped
                // arriving. Whether the session can still be resumed is the
                // server's to answer.
                entry.upload_state = 'interrupted';
              }
            });
            persist(conversationId, turns);
            docRefs = docAttachments
              .map((d) => landed.get(d.clientId))
              .filter((r): r is { upload_id: string; name: string } => Boolean(r));
            videoRefs = videoAttachments
              .map((v) => landed.get(v.clientId))
              .filter((r): r is { upload_id: string; name: string } => Boolean(r));
            if (!docRefs.length) docRefs = null;
            if (!videoRefs.length) videoRefs = null;
            if (landed.size > 0) {
              toast(
                landed.size === 1
                  ? `Uploaded ${[...landed.values()][0].name}.`
                  : `Uploaded ${landed.size} ${videoAttachments.length ? 'files' : 'documents'}.`,
              );
            }
          };
          /**
           * The dataset's own rail, unchanged since NEW-14: chunked past
           * CHUNK_THRESHOLD_BYTES, one plain POST otherwise. Option B
           * (2026-12-02) only moved it into a helper so it can run NEXT TO
           * the document uploads on a mixed turn, and links its entry by
           * identity — on a mixed turn it is not `meta.attachments[0]`.
           */
          const uploadDataset = async (file: File) => {
            try {
              let body: { detail?: string; files?: number; upload_id?: string };
              if (file.size > CHUNK_THRESHOLD_BYTES) {
                // 2026-10-03 (LIMITS.md): a dataset has no size limit in the
                // app, so a big one takes the chunked rail like a big
                // document: no single request past Cloudflare's 100 MB.
                body = await uploadDocumentFile(file, conversationId, 'dataset');
              } else {
                const form = new FormData();
                form.append('file', file);
                form.append('conversation_id', conversationId);
                const res = await fetch('/api/upload', { method: 'POST', body: form });
                body = (await res.json()) as typeof body;
                if (!res.ok) throw new Error(body.detail ?? 'upload failed');
              }
              // Link the turn to the server's durable uploads row, so the
              // persisted message names the exact attachment it was asked
              // about.
              const entry = dataset ? entryFor(dataset.clientId) : undefined;
              if (body.upload_id) datasetUploadId = body.upload_id;
              if (body.upload_id && entry) {
                entry.id = body.upload_id;
                entry.upload_state = 'uploaded';
                persist(conversationId, turns);
              }
              toast(
                `Profiled ${body.files ?? 0} file${body.files === 1 ? '' : 's'} from ${dataset?.name}.`,
              );
            } catch (err) {
              toast(
                err instanceof Error ? err.message : 'That dataset could not be read.',
                'error',
              );
              // The name, never the upstream sentence: this is persisted and
              // exported, so it has to be copy we wrote. The server's own
              // words go to the toast, where they are read once.
              failed.push(dataset?.name ?? 'the file');
              const entry = dataset ? entryFor(dataset.clientId) : undefined;
              if (entry && !entry.id) entry.upload_state = 'interrupted';
            }
          };
          // Both groups at once, each settling on its own (rule 1 above): a
          // failure on one side never cuts the other short, and lands in
          // `failed` either way, so the rule below covers mixed turns too.
          const datasetFile = dataset?.file ?? null;
          await Promise.allSettled([
            needsDocUpload ? uploadDocuments() : Promise.resolve(),
            datasetFile ? uploadDataset(datasetFile) : Promise.resolve(),
          ]);

          if (failed.length > 0) {
            // The request does NOT go out. Sending it would ask the model
            // about files it cannot see, and quietly sending the subset that
            // did land is exactly the silent loss this rewrite is about: the
            // person is told which file is missing and chooses.
            if (conversationId === activeIdRef.current) {
              setDatasetUpload({
                conversationId,
                messageId: userMessage.id,
                status: 'failed',
              });
            }
            userMessage.meta = {
              ...(userMessage.meta ?? {}),
              intent: {
                id: intentId,
                ...intentBranch,
                state: 'unsent',
                reason:
                  failed.length === 1
                    ? `${failed[0]} could not be uploaded, so nothing was sent.`
                    : `${failed.join(', ')} could not be uploaded, so nothing was sent.`,
              },
            };
            persist(conversationId, turns);
            pendingSendRef.current.delete(conversationId);
            return;
          }
          // H-01: the upload is done; the stream opened below owns the
          // "busy" story from here.
          setDatasetUpload(null);
          // Every upload is in: the request goes out now. Saved before the
          // stream opens, because a reload between the two must find a turn
          // that says the request is on its way — with an id to ask about.
          userMessage.meta = {
            ...(userMessage.meta ?? {}),
            intent: { id: intentId, state: 'submitting', ...intentBranch },
          };
          persist(conversationId, turns);
          pendingSendRef.current.delete(conversationId);
          void startStream({
            intentId,
            intentMessageId: userMessage.id,
            conversationId,
            turns,
            context,
            assistantBranch: answerBranch,
            announceBranch,
            prefs: prefsRef.current,
            ...(isArtifactId(options?.artifactId) ? { artifactId: options.artifactId } : {}),
            // NEW-14: the file itself does not travel — it is already on the
            // server, keyed by this conversation. Saying so is what lets the
            // proxy give a wordless dataset send a question to ask, instead of
            // rejecting it as an empty request (which is what produced a 400
            // immediately after a perfectly successful upload).
            ...(isDataset ? { dataset: true } : {}),
            // Option B (2026-12-02): a MIXED turn names its dataset upload, so
            // the server reads it as tables next to the documents or photos.
            // A dataset-only turn never sends it: its body is unchanged.
            ...(mixed && datasetUploadId && dataset
              ? { datasetUploads: [{ upload_id: datasetUploadId, name: dataset.name }] }
              : {}),
            ...(docRefs?.length
              ? {
                  pdfUploads: docRefs,
                  pdfName: docAttachments[0]?.name ?? null,
                  images: sentImages.map((i) => i.base64),
                  imageIds: sentImageIds,
                }
              : {}),
            ...(videoRefs?.length
              ? {
                  videoUploads: videoRefs,
                  ...(docRefs?.length
                    ? {}
                    : {
                        images: sentImages.map((i) => i.base64),
                        imageIds: sentImageIds,
                      }),
                }
              : {}),
            // Photos with neither documents nor videos — a dataset next to a
            // photo (option B). The photos used to ride only with one of
            // those two, so they were silently dropped here. A dataset-only
            // turn has none, so its body keeps its key set.
            ...(!docRefs?.length && !videoRefs?.length && sentImages.length > 0
              ? {
                  images: sentImages.map((i) => i.base64),
                  imageIds: sentImageIds,
                }
              : {}),
          });
          disarmDeepResearch();
        })();
        return;
      }

      // Durability for the inline path (2026-09-02): the answer streams NOW
      // from the inline copy, while the same bytes upload quietly so the
      // message's card can re-open in any browser, any time — the exact
      // "no longer available in this browser session" complaint. Best-effort:
      // a failed background upload costs only the re-open, never the answer.
      if (isPdf && docAttachments[0]?.file && !needsDocUpload) {
        const durableDoc = docAttachments[0];
        const durableId = attachmentIds.get(durableDoc.clientId);
        void (async () => {
          try {
            const ref = await uploadDocumentFile(
              durableDoc.file as File,
              conversationId,
            );
            const landed = { id: ref.upload_id, upload_state: 'uploaded' as const };
            // The turn object itself first: the live stream holds it too, and
            // the answer it saves when it finishes must carry the id.
            const entry = userMessage.meta?.attachments?.find(
              (a) => a.attachment_id === durableId,
            );
            if (entry && !entry.id) Object.assign(entry, landed);
            // RC-3c (2026-10-02): then the LATEST stored thread, patched by
            // this file's own id. This used to re-save `turns` — the list as
            // it was at send, with no answer in it — so an upload landing
            // after the answer shrank the thread, the history PUT was
            // refused (409), and the id it came to record was lost.
            const stored = getHistoryStore().get(conversationId)?.messages;
            if (!stored || !durableId) return;
            const patched = withAttachmentPatched(stored, durableId, landed);
            if (patched !== stored) persist(conversationId, patched);
          } catch {
            /* the inline answer already has the bytes */
          }
        })();
      }
      void startStream({
        intentId,
        intentMessageId: userMessage.id,
        conversationId,
        turns,
        context,
        assistantBranch: answerBranch,
        announceBranch,
        prefs: prefsRef.current,
        // 2026-09-02: images accompany documents now ("compare the chart to
        // the report") — the document engine takes them as extra_images.
        images: sentImages.map((i) => i.base64),
        // Chat media: the id each photo is stored under, so this turn's
        // `meta.images` resolves on every other device.
        imageIds: sentImageIds,
        pdf: isPdf ? docAttachments[0]?.base64 ?? null : null,
        pdfName: isPdf ? docAttachments[0]?.name ?? null : null,
        clarification: clarification ?? null,
        // AS3: an "Edit with a prompt" / "Restore vN" turn names its artifact.
        ...(isArtifactId(options?.artifactId) ? { artifactId: options.artifactId } : {}),
      });
      disarmDeepResearch();
    },
    [activeId, disarmDeepResearch, persist, refreshList, setUrlConversation, toast],
  );

  /**
   * Answer the pending question from the card.
   *
   * The chosen label is appended as a normal user turn so the transcript reads
   * as a conversation, while the structured response rides alongside it — that
   * is what lets the server resume the ORIGINAL request instead of treating
   * "This quarter" as a question of its own.
   */
  const answerClarification = useCallback(
    (response: ClarificationResponse, summary: string) => {
      if (clarificationAlreadySubmitted(response.client_message_id)) return;
      markClarificationSubmitted(response.client_message_id);
      setSubmittingClarificationId(response.clarification_id);
      setCustomAnswerFor(null);
      send(summary, [], response);
    },
    [send],
  );

  /**
   * Answer in your own words instead: arm the composer and focus it.
   *
   * `seed` is the character that triggered the hand-over when the user simply
   * started typing over the panel. The panel takes focus so the number keys
   * work the moment a question appears; carrying the keystroke here is what
   * stops that from eating the first letter of a typed answer.
   */
  const answerInComposer = useCallback(
    (request: ClarificationRequest, seed?: string) => {
      setCustomAnswerFor(request);
      composerRef.current?.insert(seed);
    },
    [],
  );

  /**
   * Skip: answer with "no preference" so the server states its assumption.
   *
   * Not a dismissal. The question lives on the server and only one may be
   * pending per conversation, so a panel that merely disappeared would leave it
   * open and block every later question in this chat.
   */
  const skipClarification = useCallback(
    (request: ClarificationRequest) => {
      const response = buildResponse(request, { skipped: true });
      if (response) {
        answerClarification(response, 'No preference — use your best judgement.');
      }
    },
    [answerClarification],
  );

  /**
   * A composer submit. When "Something else" armed a question, this text IS the
   * answer and carries its clarification_id; otherwise it is an ordinary
   * message — and the SERVER still decides whether it happens to answer a
   * pending question, because a user who ignores the card and just types
   * "last 90 days" means exactly that.
   */
  const sendFromComposer = useCallback(
    (text: string, attachments: Attachment[], options?: SendOptions) => {
      const armed = customAnswerRef.current;
      if (armed && text.trim() && attachments.length === 0) {
        const response = buildResponse(armed, { customText: text });
        if (response && !clarificationAlreadySubmitted(response.client_message_id)) {
          markClarificationSubmitted(response.client_message_id);
          setSubmittingClarificationId(response.clarification_id);
          setCustomAnswerFor(null);
          send(text, [], response);
          return;
        }
      }
      send(text, attachments, undefined, options);
    },
    [send],
  );

  /**
   * AS3 "Edit with a prompt" and "Restore vN" on an artifact card or in the
   * panel. An edit is a NORMAL chat turn — the person's words and the new
   * card land in the conversation — whose /chat body carries `artifact_id`
   * (VersionSwitcher.tsx says why there is no /edit route). While an answer
   * is still streaming the send would be dropped by `send`'s double-submit
   * guard, so the person is told instead of the click vanishing.
   */
  const sendArtifactEdit = useCallback(
    (artifactId: string, text: string) => {
      const instruction = editInstruction(text);
      if (!isArtifactId(artifactId) || !instruction) return;
      const open = activeIdRef.current;
      if (open && (isStreaming(open) || pendingSendRef.current.has(open))) {
        toast('Wait for the current answer to finish, then send the change.', 'error');
        return;
      }
      // The version list this card and the panel cached is about to grow.
      invalidateArtifactVersions(artifactId);
      send(instruction, [], null, { artifactId });
    },
    [send, toast],
  );
  const sendArtifactEditRef = useRef(sendArtifactEdit);
  sendArtifactEditRef.current = sendArtifactEdit;
  /** Stable for the memoised rows; always calls the current send. */
  const onEditArtifact = useCallback((artifactId: string, text: string) => {
    sendArtifactEditRef.current(artifactId, text);
  }, []);
  // The panel's "Restore vN" and any edit box without a host prop dispatch
  // ARTIFACT_EDIT_EVENT; registering tells those controls a host listens.
  useEffect(() => {
    const release = registerArtifactEditHost();
    const onEvent = (e: Event) => {
      const detail = (e as CustomEvent<ArtifactEditRequest>).detail;
      if (detail && typeof detail.text === 'string') onEditArtifact(detail.artifactId, detail.text);
    };
    window.addEventListener(ARTIFACT_EDIT_EVENT, onEvent);
    return () => {
      window.removeEventListener(ARTIFACT_EDIT_EVENT, onEvent);
      release();
    };
  }, [onEditArtifact]);

  /**
   * STORE-ALWAYS (QA 2026-10-03): the photos to write onto a turn before it is
   * re-sent: those the server stored by itself under the turn's intent
   * (`ix-<intent>-<n>`) because a page too old to write `meta.images` sent
   * them.
   *
   * Such a turn shows its photos through the chat's list until the backfill
   * writes its references (an idle tick later; never while the list cannot
   * be read). Re-sent from the turn alone it carried no photo, and "Try
   * again" then gave the turn a NEW intent (lib/streams patchIntent), after
   * which nothing found those photos again: not this view, not another
   * device, not the orchestrator's image memory. Written onto the turn first,
   * they go by reference (`image_refs`) and stay on the turn whatever its
   * intent becomes.
   *
   * The page's one read of the list (`mediaListRef`), normally answered long
   * before a button is pressed. While it is asked the chat counts as
   * mid-send, so a second click, a send or the backfill waits. `[]`: nothing
   * to write. null: the list could not be read, and the caller decides
   * (`answeredFromPhoto`).
   */
  const serverPhotosForResend = useCallback(
    async (conversationId: string, turn: ChatMessage): Promise<MessageImage[] | null> => {
      const intent = needsServerPhotoLookup(turn) ? serverPhotoIntentOf(turn) : null;
      if (!intent) return [];
      pendingSendRef.current.add(conversationId);
      try {
        const items = await mediaListRef.current.get(conversationId);
        return items ? (serverPhotosByIntent(items).get(intent) ?? []) : null;
      } finally {
        pendingSendRef.current.delete(conversationId);
      }
    },
    [],
  );

  /** Re-run the turn that produced the assistant message at `messageId`. */
  const runRegenerate = useCallback(
    async (messageId: string, options?: { allowPartial?: boolean }) => {
      const id = activeIdRef.current;
      if (!id || isStreaming(id) || pendingSendRef.current.has(id)) return;
      const shown = threadRef.current;
      const at = questionIndex(shown, messageId);
      if (at < 0) return;
      const asked = shown[at];
      // Photos the server stored by itself for this question are written onto
      // it before anything below reads it (serverPhotosForResend). Only such a
      // turn waits for the list; every other regenerate starts as it did.
      let photos: MessageImage[] = [];
      if (needsServerPhotoLookup(asked)) {
        const found = await serverPhotosForResend(id, asked);
        if (!found && answeredFromPhoto(shown, at)) {
          toast(PHOTOS_UNCHECKED, 'error');
          return;
        }
        if (activeIdRef.current !== id || isStreaming(id)) return;
        photos = found ?? [];
      }
      const all = withAdoptedPhotos(messagesRef.current, asked, photos);
      // Located in the VISIBLE path: "the answer above this one" means the
      // one on screen, not whichever message happens to sit there in storage
      // once a conversation has more than one branch.
      const view = withAdoptedPhotos(threadRef.current, asked, photos);
      const userIdx = questionIndex(view, messageId);
      if (userIdx < 0) return;
      const context = view.slice(0, userIdx + 1);

      // Re-send the SAME question, attachments included — ALL of them, by
      // reference where the message carries upload ids, inline only where it
      // does not (lib/attachments resendOptionsFor). Without this the model
      // was re-asked "what's in this invoice?" with no invoice attached; and
      // until 2026-09-03 a four-document turn was re-asked with one.
      const resend = resendOptionsFor(view[userIdx]);
      if (resend.missing && !options?.allowPartial) {
        toast(
          'Re-attach the file to regenerate this answer — its contents are no longer in memory.',
          'error',
        );
        return;
      }
      // `allowPartial` is the person choosing, explicitly, to send with the
      // files that DID land ("Send with small.mp4" on the unsent notice).
      // Never a default: sending a subset without being asked is precisely
      // the silent loss the notice exists to prevent.

      // EVERY regenerate is a VERSION (2026-09-13, the duplicate answers).
      //
      // This used to replace the old answer: in a conversation without
      // versions it truncated through the history endpoint, but ONLY when
      // this tab showed more than one answer under the question — and since
      // V29 the server stores each answer itself, so whether that was true
      // depended on whether an 8-second poll had loaded the server's rows.
      // One click deleted every earlier answer without a confirmation (the
      // dialog counted only the rows BELOW the button); the next, with no
      // poll in between, stacked a copy. Now nothing is removed and nothing
      // depends on what this tab has loaded: the new answer is a sibling of
      // the old ones (`‹ 2 / 2 ›`), and the request tells the server where
      // it goes (lib/regenerate).
      const question = view[userIdx];
      const intentId = intentForRegenerate(all, question);
      const plan = planRegenerate(all, question, intentId);
      // Land on the new version, the way an edit lands on `2 / 2` — including
      // when an OLDER version is on screen, whose selection would otherwise
      // keep it there while the new answer streams out of sight.
      const fork = plan.assistantBranch.parent ?? ROOT;
      setBranchSelection((prev) =>
        prev[fork] === undefined
          ? prev
          : selectVersion(plan.turns, prev, fork, plan.assistantBranch.self),
      );

      setStreaming(true);
      setEditingMessageId(null);
      void startStream({
        // The SAME send when this is a retry of one that never landed, a new
        // one when the person is asking for a different answer to a question
        // that already has one.
        intentId,
        intentMessageId: question.id,
        conversationId: id,
        turns: plan.turns,
        context,
        assistantBranch: plan.assistantBranch,
        announceBranch: plan.announceBranch,
        prefs: prefsRef.current,
        images: resend.images,
        imageIds: resend.imageIds,
        // Chat media: photos this tab holds no bytes for go by reference; a
        // server that can no longer load one refuses before anything starts,
        // and the person is asked for the photo exactly as when nothing here
        // could rebuild it.
        imageRefs: resend.imageRefs,
        onImagesMissing: () =>
          toast(
            'Re-attach the file to regenerate this answer — its contents are no longer in memory.',
            'error',
          ),
        pdf: resend.pdf,
        pdfName: resend.pdfName,
        pdfUploads: resend.pdfUploads,
        videoUploads: resend.videoUploads,
        // PHASE 3: a dataset turn resends no bytes, but it must still SAY it
        // is a dataset turn — otherwise a wordless one rebuilds the exact
        // NEW-14 request that has no message in it and 400s.
        dataset: resend.dataset,
        // Option B: a mixed turn names its dataset again, so the answer is
        // regenerated from the same tables (null on every other turn).
        datasetUploads: resend.datasetUploads,
      });
    },
    [serverPhotosForResend, toast],
  );

  /**
   * "Edit" on one of the user's own messages: open the in-place editor.
   *
   * This used to hand the text to the COMPOSER instead, which put the prompt
   * at the bottom of the screen — far from the message it belonged to, on top
   * of whatever was already typed there, and re-openable so many times that
   * the box filled with copies of the same sentence. The rewrite now happens
   * where the message is.
   */
  const startEdit = useCallback((messageId: string) => {
    // Editing rewrites the thread from that turn, which cannot be done to a
    // thread that is still being written. The pencil simply does nothing.
    if (isStreaming(activeIdRef.current)) return;
    setEditingMessageId(messageId);
  }, []);

  const cancelEdit = useCallback(() => setEditingMessageId(null), []);

  /**
   * Switch which version of a turn is live.
   *
   * Pure view selection: no request, no generation, no history change. Every
   * version is already loaded — the arrows only choose which path down the
   * tree is rendered and, from then on, which one a follow-up continues.
   */
  const selectBranch = useCallback((parent: string, id: string) => {
    setBranchSelection((prev) =>
      selectVersion(messagesRef.current, prev, parent, id),
    );
  }, []);

  /**
   * Commit an edit: add the rewrite as a NEW VERSION beside the original.
   *
   * Nothing is deleted. The previous implementation truncated the original
   * turn, its answer and every turn after it through the server's truncate
   * endpoint, so asking a question a second way destroyed the first answer.
   *
   * The version is a sibling of the original — same parent, appended to the
   * end of the stored list — which is what makes both readable and why the
   * original needs nothing written to it. `< 1 / 2 >` under the message picks
   * which one is live, and the answer is generated for THIS version only.
   */
  const runEdit = useCallback(
    async (messageId: string, text: string) => {
      const id = activeIdRef.current;
      if (!id || isStreaming(id) || pendingSendRef.current.has(id)) return;
      let all = messagesRef.current;
      let original = all.find((m) => m.id === messageId);
      if (!original || original.role !== 'user') return;

      // Photos the server stored by itself for the original are written onto
      // it first, so the edit inherits them and sends them by reference
      // (serverPhotosForResend). A list that cannot be read leaves the edit
      // as it was: the original keeps its intent, so unlike a regenerate
      // nothing is cut off from its photos.
      let photos: MessageImage[] = [];
      if (needsServerPhotoLookup(original)) {
        photos = (await serverPhotosForResend(id, original)) ?? [];
        if (activeIdRef.current !== id || isStreaming(id)) return;
        all = withAdoptedPhotos(messagesRef.current, original, photos);
        original = all.find((m) => m.id === messageId);
        if (!original || original.role !== 'user') return;
      }

      // Re-ask the question WITH whatever was attached to it. Images survive
      // as their own previews; a PDF's bytes do not outlive a reload and a
      // dataset only ever lived server-side, so both report `missing` and the
      // edit stops rather than silently re-asking with nothing attached.
      const resend = resendOptionsFor(original);
      const reattach = () =>
        toast(
          'Re-attach the file to edit this message — its contents are no longer in memory.',
          'error',
        );
      if (resend.missing) {
        reattach();
        return;
      }
      // Photos sent by reference must still be on the server BEFORE the
      // version is written: an edit is stored (and pushed) before its stream
      // starts, so a 422 `image_ref_missing` would come too late to take it
      // back — an unanswered `2 / 2` the server will not let a push remove.
      // One list read; an unknown answer lets the server decide, as before.
      if (resend.imageRefs?.length) {
        pendingSendRef.current.add(id);
        let held: Set<string> | null;
        try {
          held = await storedAttachmentIds(id);
        } finally {
          pendingSendRef.current.delete(id);
        }
        if (held && resend.imageRefs.some((ref) => !held.has(ref))) {
          reattach();
          return;
        }
        if (activeIdRef.current !== id || isStreaming(id)) return;
        all = withAdoptedPhotos(messagesRef.current, original, photos);
        original = all.find((m) => m.id === messageId);
        if (!original || original.role !== 'user') return;
      }

      const version = branchForVersion(all, original);
      /**
       * The rewrite inherits the turn's attachments and its quote, but NOT
       * its send history (F15a): `intent` and the 2026-09-09 `send_state`
       * describe an attempt at the ORIGINAL question. Copied onto a new
       * version they resurface as "this message was never sent" over an
       * answered turn, and their intent id would make the server replay the
       * old answer.
       */
      const inherited = metaWithBranch(original.meta, version);
      if (inherited) {
        delete inherited.intent;
        delete inherited.send_state;
      }
      const edited: ChatMessage = {
        id: newId(),
        role: 'user',
        content: text,
        // Attachments and pasted blocks belong to the TURN, not to its
        // wording, so this version inherits them. `serverId` and `feedback`
        // deliberately do not: they identify the original's stored row, which
        // is still there and still its own message.
        imageDataUrl: original.imageDataUrl,
        imageDataUrls: original.imageDataUrls,
        pdfName: original.pdfName,
        meta: inherited,
        createdAt: Date.now(),
      };

      // Stored: everything that was there, plus the new version. Sent to the
      // model: the turns BEFORE the edited one on screen, then the edit —
      // never the version it is an alternative to.
      const turns = [...all, edited];
      const at = threadRef.current.findIndex((m) => m.id === messageId);
      const context = [
        ...(at === -1 ? [] : threadRef.current.slice(0, at)),
        edited,
      ];
      // A rewrite is a DIFFERENT question, so it is a different send: a new
      // intent, on the new version's own turn — and its answer's place in the
      // tree travels with the request, so the row the server stores is filed
      // under the edit and not under whatever it happens to follow.
      const intentId = newIntentId();
      const answerBranch = answerBranchFor(turns, edited, intentId);

      setEditingMessageId(null);
      // The new version remembers what the original remembered — every image
      // and every inline document — so a later regenerate of the EDIT can
      // rebuild the same request the edit itself is about to send.
      rememberAttachments(edited.id, attachmentsForResend(original).attachments);
      // The edit is a new message carrying the SAME attachments, so the files
      // follow it — otherwise rewording a question turned its file card dead.
      carryAttachmentFiles(original.id, edited.id);
      persist(id, turns);
      setMessages(turns);
      // Show the version just written, the way ChatGPT lands you on 2 / 2.
      setBranchSelection((prev) =>
        selectVersion(turns, prev, version.parent ?? ROOT, version.self),
      );
      setAtBottom(true);
      setUnreachable(false);
      setStreaming(true);
      void startStream({
        intentId,
        intentMessageId: edited.id,
        conversationId: id,
        turns,
        context,
        assistantBranch: answerBranch,
        announceBranch: true,
        prefs: prefsRef.current,
        images: resend.images,
        imageIds: resend.imageIds,
        // The edit inherits the original's `meta.images`, so a photo this tab
        // never held is the same stored photo, named by the same id.
        imageRefs: resend.imageRefs,
        onImagesMissing: () =>
          toast(
            'Re-attach the file to edit this message — its contents are no longer in memory.',
            'error',
          ),
        pdf: resend.pdf,
        pdfName: resend.pdfName,
        pdfUploads: resend.pdfUploads,
        videoUploads: resend.videoUploads,
        // The edit inherits the original turn's attachments, so it inherits
        // its dataset-ness too (see regenerate above).
        dataset: resend.dataset,
        datasetUploads: resend.datasetUploads,
      });
    },
    [persist, serverPhotosForResend, toast],
  );

  /**
   * "Try again" on any answer, the last or an older one.
   *
   * There is nothing to confirm (2026-09-13): a regenerate adds a version and
   * removes nothing, so the dialog that warned "This will delete all messages
   * after this point" would describe something that no longer happens. The
   * later turns stay reachable under the version they were asked on.
   */
  const regenerate = useCallback(
    (messageId: string) => {
      void runRegenerate(messageId);
    },
    [runRegenerate],
  );

  /**
   * Send from the editor.
   *
   * There is nothing to confirm any more: an edit adds a version and removes
   * nothing, so the dialog that used to warn about discarded turns would be
   * describing something that no longer happens.
   */
  const submitEdit = useCallback(
    (messageId: string, text: string) => {
      const all = messagesRef.current;
      const original = all.find((m) => m.id === messageId);
      if (!original || original.role !== 'user') return;
      const next = text.trim();
      // An emptied box is Cancel, not an edit (the editor's Send is disabled
      // for it anyway, and an attachment-only turn must never be re-asked as
      // an empty request).
      if (!next) {
        setEditingMessageId(null);
        return;
      }
      // Unchanged text is not an edit — a second identical version would add
      // a `1 / 2` with nothing to navigate between. Re-asking as-is is what
      // Regenerate is for, so that is what it does (owner request 2026-09-03):
      // the SAME user turn, a new answer beside the old one, exactly as the
      // "Try again" button would — a version, never a deletion (2026-09-13).
      // The comparison is the editor's own
      // normalisation (outer trim only): "Read these" → "Read these carefully"
      // and a moved line break are both real edits.
      if (next === (original.content ?? '').trim()) {
        setEditingMessageId(null);
        const view = threadRef.current;
        const at = view.findIndex((m) => m.id === messageId);
        const answer = at === -1 ? undefined : view.slice(at + 1).find((m) => m.role === 'assistant');
        if (answer) regenerate(answer.id);
        // No answer under it yet (a failed or stopped first attempt): there
        // is nothing to discard, so it runs straight away from the turn.
        else void runRegenerate(messageId);
        return;
      }
      void runEdit(messageId, next);
    },
    [runEdit, regenerate, runRegenerate],
  );


  /**
   * The fatal request-level failure currently on screen, if any.
   *
   * `unreachable` is the gate — every send that never became a stream sets it
   * (lib/streams.ts markUnreachable) and every fresh action clears it, so it
   * already tracks exactly "a request failed and the user has not moved on".
   * The STATUS and category come off the failed message, which is persisted,
   * so the page survives a reload and a trip to another chat and back.
   */
  const fatalError = useMemo<ClientError | null>(() => {
    if (!unreachable) return null;
    for (let i = thread.length - 1; i >= 0; i -= 1) {
      const m = thread[i];
      if (m.role === 'assistant' && m.status === 'error' && m.errorCode) {
        return toClientError(m.errorStatus ?? null, m.errorCode);
      }
    }
    // The stream reported a failure but left no classified message — treat it
    // as what it certainly was: a request that never reached a response.
    return toClientError(null, 'NETWORK_ERROR');
  }, [unreachable, thread]);

  /** Retry: re-send the last user turn, attachment included. */
  const retryLastTurn = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id || isStreaming(id) || pendingSendRef.current.has(id)) return;
    let all = messagesRef.current;
    let view = threadRef.current;
    let userIdx = view.length - 1;
    while (userIdx >= 0 && view[userIdx].role !== 'user') userIdx--;
    if (userIdx < 0) {
      setUnreachable(false);
      return;
    }
    // As in runRegenerate: photos the server stored by itself for the turn
    // are written onto it first (serverPhotosForResend).
    const asked = view[userIdx];
    if (needsServerPhotoLookup(asked)) {
      const photos = await serverPhotosForResend(id, asked);
      if (!photos && answeredFromPhoto(view, userIdx)) {
        toast(PHOTOS_UNCHECKED, 'error');
        return;
      }
      if (activeIdRef.current !== id || isStreaming(id)) return;
      all = withAdoptedPhotos(messagesRef.current, asked, photos ?? []);
      view = withAdoptedPhotos(threadRef.current, asked, photos ?? []);
      userIdx = view.findIndex((m) => m.id === asked.id);
      if (userIdx < 0) return;
    }
    const resend = resendOptionsFor(view[userIdx]);
    if (resend.missing) {
      toast(
        'Re-attach the file to retry this message — its contents are no longer in memory.',
        'error',
      );
      return;
    }
    setUnreachable(false);
    setStreaming(true);
    const context = view.slice(0, userIdx + 1);
    const question = view[userIdx];
    // A retry of a send that failed is the same send (F14): the server
    // attaches to what it has rather than starting a second generation — and
    // it re-sends the same `answer_branch` its first POST carried, so every
    // attempt files its answer in one place (lib/regenerate). Nothing else is
    // dropped from storage: only this send's own failure record.
    const intentId = intentForRegenerate(all, question);
    const plan = planRegenerate(all, question, intentId);
    void startStream({
      intentId,
      intentMessageId: question.id,
      conversationId: id,
      turns: plan.turns,
      context,
      assistantBranch: plan.assistantBranch,
      announceBranch: plan.announceBranch,
      prefs: prefsRef.current,
      images: resend.images,
      imageIds: resend.imageIds,
      imageRefs: resend.imageRefs,
      onImagesMissing: () =>
        toast(
          'Re-attach the file to retry this message — its contents are no longer in memory.',
          'error',
        ),
      pdf: resend.pdf,
      pdfName: resend.pdfName,
      pdfUploads: resend.pdfUploads,
      videoUploads: resend.videoUploads,
      dataset: resend.dataset,
      datasetUploads: resend.datasetUploads,
    });
  }, [serverPhotosForResend, toast]);

  // Leaving a chat NEVER stops its generation (ChatGPT behavior): it keeps
  // streaming in the background with a spinner on its sidebar row, and its
  // answer is saved to history when it finishes.
  const newChat = useCallback(() => {
    setSearchOpen(false);
    setMissingConversation(false);
    setActiveId(null);
    activeIdRef.current = null;
    setMessages([]);
    // A new chat is genuinely empty — EmptyState is the right answer here.
    setLoadingId(null);
    setFoldableTurns(null);
    setUnreachable(false);
    setStreaming(false);
    setPrefs(DEFAULT_PREFS);
    savePrefs(window.localStorage, null, DEFAULT_PREFS);
    setUrlConversation(null);
    composerRef.current?.focus();
  }, [setUrlConversation]);

  const selectConversation = useCallback(
    (id: string) => {
      const store = getHistoryStore();
      setMissingConversation(false);
      setActiveId(id);
      activeIdRef.current = id;
      setPrefs(loadPrefs(window.localStorage, id));
      setUnreachable(false);
      setAtBottom(true);
      // Belongs to the chat being left, not the one being opened.
      setFoldableTurns(null);
      setUrlConversation(id);

      const live = getLiveStream(id);
      if (live) {
        // This chat is generating in the background — adopt the live thread.
        setMessages([...live.messages]);
        setStreaming(live.status === 'streaming');
        setLoadingId(null);
      } else {
        const cached = store.get(id);
        // ALWAYS take ownership of what is on screen. This was `if (cached)`,
        // so an uncached chat left the PREVIOUS conversation's messages
        // rendered under this one's identity.
        const cachedMessages = cached?.messages ?? [];
        setMessages(cachedMessages);
        // Nothing to show yet is "loading", not "empty".
        setLoadingId(cachedMessages.length === 0 ? id : null);
        setStreaming(false);
        if (serverActiveRef.current.includes(id)) {
          // Still generating server-side (started before a reload) — re-join,
          // and let attachOrExplain decide what each way of failing means:
          // "finished" (load the answer) is only ever the server's 404, never
          // a 502 or a dead socket (F3).
          setStreaming(true);
          void attachOrExplain(id);
        } else {
          // Server truth may be newer / not cached yet (V2 §4b). The full
          // reconciliation runs here rather than a bare load: a chat reopened
          // after a restart may have an interrupted request waiting to be
          // resumed, and only asking can tell.
          //
          // The identity guard inside it is what makes a late answer
          // harmless: click A then B, and A's response finds activeIdRef
          // pointing at B and does nothing at all.
          void reconcileConversation(id).finally(() => settleLoading(id));
          // The cache's own verdict above is only as fresh as the last list:
          // ask whether another device wrote to it since (2026-10-02).
          void checkForUpdates();
        }
      }
      if (window.matchMedia('(max-width: 767px)').matches) {
        setSidebarOpen(false);
      }
    },
    [
      attachOrExplain,
      checkForUpdates,
      reconcileConversation,
      setUrlConversation,
      settleLoading,
    ],
  );

  const renameConversation = useCallback(
    (id: string, title: string) => {
      getHistoryStore().rename(id, title);
      refreshList();
    },
    [refreshList],
  );

  const deleteConversation = useCallback(
    (id: string) => {
      stopStream(id); // a deleted chat must not keep generating
      getHistoryStore().remove(id);
      removePrefs(window.localStorage, id);
      refreshList();
      if (activeIdRef.current === id) {
        setActiveId(null);
        activeIdRef.current = null;
        setMessages([]);
        setLoadingId(null);
        setUrlConversation(null);
      }
      toast('Conversation deleted.');
    },
    [refreshList, setUrlConversation, toast],
  );

  /* ------------------------------------------------ V3 §2: row menu */

  const pinConversation = useCallback(
    (id: string, pinned: boolean) => {
      getHistoryStore().setPinned(id, pinned);
      refreshList();
      toast(pinned ? 'Conversation pinned.' : 'Conversation unpinned.');
    },
    [refreshList, toast],
  );

  const archiveConversation = useCallback(
    (id: string, archive: boolean) => {
      getHistoryStore().setArchived(id, archive);
      refreshList();
      // An archived chat leaves Recents; if it was the open one, land on a
      // fresh chat rather than showing a thread that is no longer listed.
      if (archive && activeIdRef.current === id) newChat();
      toast(archive ? 'Conversation archived.' : 'Conversation unarchived.');
    },
    [newChat, refreshList, toast],
  );

  const loadArchived = useCallback(() => {
    void getHistoryStore()
      .refreshArchived()
      .then(() => refreshList());
  }, [refreshList]);

  const exportConversation = useCallback(
    (id: string) => {
      void (async () => {
        const file = await getHistoryStore().exportMarkdown(id);
        if (!file) {
          toast('That conversation could not be exported.', 'error');
          return;
        }
        downloadMarkdown(file);
        toast(`Downloaded ${file.filename}`);
      })();
    },
    [toast],
  );

  /**
   * A pending "Ask TechSara AI" reference belongs to ONE conversation.
   *
   * Keyed on `activeId` rather than wired into each of newChat / open / delete
   * / the history reset, because every one of those ends in the same place —
   * a different active conversation — and four call sites is four chances for
   * the next one to be forgotten and leak a quote from someone else's chat
   * into this one. (A send that CREATES a conversation also lands here, and
   * has already released the reference onto its message by then.)
   */
  useEffect(() => {
    setSelectedContext(null);
    selectedContextRef.current = null;
    setSelectionCandidate(null);
  }, [activeId]);

  // Keyboard shortcuts (§9 + V4 §2). The map itself is pure and unit-tested
  // in lib/searchPalette.ts; this only supplies the live context and runs the
  // action it names.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const action = shortcutAction(e, {
        paletteOpen: searchOpen,
        quoteActionOpen: selectionCandidate !== null,
        streaming: isStreaming(activeIdRef.current),
        typing:
          target?.tagName === 'INPUT' ||
          target?.tagName === 'TEXTAREA' ||
          target?.isContentEditable === true,
      });
      if (!action) return;
      e.preventDefault();
      switch (action) {
        case 'open-search':
          setSearchOpen(true);
          return;
        case 'close-palette':
          setSearchOpen(false);
          return;
        case 'close-quote-action':
          // The floating action only. A reference already committed to the
          // composer is NOT thrown away by Escape — it took a deliberate
          // click to make, and it takes the × to unmake.
          setSelectionCandidate(null);
          return;
        case 'new-chat':
          newChat();
          return;
        case 'stop-streaming':
          stopStreaming();
          return;
        case 'focus-composer':
          composerRef.current?.focus();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [newChat, searchOpen, selectionCandidate, stopStreaming]);

  /**
   * Which visible turns have alternatives — one walk, not one per row, and
   * (NEW-24) not one per streaming token either: a `VersionInfo` is built
   * from ids and positions alone, so it is stable for as long as the shape
   * is, and a row that has one is not re-rendered by the answer growing.
   */
  const versions = useMemo(
    () => versionMap(messages),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see `treeKey`.
    [treeKey],
  );

  const activeTitle =
    conversations.find((c) => c.id === activeId)?.title ?? 'New chat';
  const [shareOpen, setShareOpen] = useState(false);
  /* Sharing needs a conversation that EXISTS on the server and has finished
     saying something. A browser-minted id with nothing behind it has nothing
     to snapshot, and a half-streamed answer would publish a sentence that
     stops mid-word — the server refuses both, so this only avoids offering a
     button that would fail. */
  const streamingHere = Boolean(activeId && isStreaming(activeId));
  const canShare = Boolean(
    activeId &&
      thread.some((m) => m.role === 'assistant' && m.status !== 'streaming'),
  );
  /* 2026-09-03 (owner request): the header no longer carries a passive engine
     badge — "Vision" / "Chat" / "Records" in the top-right corner told the
     reader which route answered, which is a fact about the machine rather than
     about the answer. `meta.route` is untouched: it is still written, still
     persisted, still what history, regenerate and the request path read. Only
     the label is gone, and with it the `lastEngine` walk that existed solely to
     feed it. */

  /**
   * Chats generating right now — in this tab OR server-side (after reload).
   *
   * NEW-24: kept at a STABLE identity while the set is unchanged. This is a
   * fresh array on every render by construction (`streamingIds()` reads the
   * stream registry, not React state, so it cannot be a `useMemo`), and as a
   * prop it re-rendered the whole sidebar on every streaming frame — measured
   * 721 ms of a 9.3 s run with 40 conversations in the list, for a spinner
   * that had not moved. Comparing the contents costs one pass over a handful
   * of ids; not comparing them cost a full list render per frame.
   */
  const busyNow = Array.from(new Set([...streamingIds(), ...serverActive]));
  const busyRef = useRef<string[]>(busyNow);
  if (
    busyRef.current.length !== busyNow.length ||
    busyRef.current.some((id, i) => id !== busyNow[i])
  ) {
    busyRef.current = busyNow;
  }
  const busyIds = busyRef.current;
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const openSearch = useCallback(() => setSearchOpen(true), []);

  /**
   * PHASE 4A/4B — put a previously sent attachment back in the composer.
   *
   * ONE function behind both gestures. The internal drag and the drop that
   * receives it are different ways of asking the same question, and giving
   * them separate pipelines is how two entry points drift until one accepts
   * what the other refuses — the same reasoning that made `acceptFiles` the
   * single door for the picker and the desktop drop.
   *
   * It resolves bytes down the full ladder (this tab's File, the persisted
   * image payload, then the orchestrator by upload_id), rebuilds a real `File`
   * and hands it to the composer. It does NOT bypass validation: the caps, the
   * image ceiling, the one-dataset-per-message rule and the refusals while
   * streaming or uploading all still apply, because this goes in through the
   * same front door a picked file does.
   */
  const reuseAttachment = useCallback(
    async (messageId: string, index: number, space?: 'image') => {
      const message = messagesRef.current.find((m) => m.id === messageId);
      if (!message) return;
      // RC-3a: a photo's index counts among the photos, a file's among the
      // files — the two lists are rendered (and dragged) separately.
      let source;
      if (space === 'image') {
        const previews = message.imageDataUrls?.length
          ? message.imageDataUrls
          : message.imageDataUrl
            ? [message.imageDataUrl]
            : [];
        // A photo the server stored by itself is reusable before its
        // reference is written (STORE-ALWAYS §2).
        const stored =
          storedImagesOf(message)[index] ?? photoLookupRef.current(message)?.[index];
        const conversationId = activeIdRef.current;
        source = await resolveAttachmentAsync(messageId, index, {
          name: stored?.name ?? `image-${index + 1}`,
          dataUrl: previews[index],
          // Chat media: on a device that never held the photo, the stored
          // original is what goes back into the composer.
          media:
            stored && conversationId
              ? { conversationId, attachmentId: stored.attachment_id }
              : null,
          space: 'image',
        });
        // The composer classifies by NAME, so a stored photo known only as
        // "image-1" takes the extension its bytes actually have.
        const ext = /^image\/(png|jpeg|webp|gif)$/.exec(source.mime)?.[1];
        if (ext && !/\.[a-z0-9]{2,5}$/i.test(source.name)) {
          source = { ...source, name: `${source.name}.${ext === 'jpeg' ? 'jpg' : ext}` };
        }
      } else {
        source = await resolveAttachmentAsync(messageId, index, {
          name: message.meta?.attachments?.[index]?.name ?? message.pdfName,
          upload: uploadRefFor(activeIdRef.current, message, index),
        });
      }

      if (source.kind === 'missing') {
        toast(
          'This photo is no longer stored on the server. Attach it from your computer instead.',
          'error',
        );
        return;
      }
      if (source.kind === 'expired') {
        toast(
          'This upload has expired and can no longer be attached again. Attach the file from your computer instead.',
          'error',
        );
        return;
      }
      if (!source.blob) {
        toast(
          'This file is no longer available in this browser session. Attach it from your computer instead.',
          'error',
        );
        return;
      }

      // The type is taken from OUR allowlist, keyed off the name — never from
      // whatever the blob claims. The composer classifies by name too, so this
      // keeps one story about what a file is.
      const type = previewMimeFor(source.name, source.mime) ?? source.blob.type;
      const file = new File([source.blob], source.name, {
        type,
        lastModified: Date.now(),
      });
      composerRef.current?.acceptFiles([file]);
    },
    [toast],
  );

  /**
   * Chat media backfill (2026-10-02, docs/chat-media/CONTRACT.md §10).
   *
   * The server holds no copy of a photo sent before photos were stored; the
   * browser that sent it may still hold one in IndexedDB. Opening one of the
   * person's own chats here queues it, and at an idle moment those photos
   * are uploaded and their turns given `meta.images` — after which the photo
   * shows on every device. lib/chatMedia owns the rules (deterministic ids,
   * one tab per chat, three chats per tick, stop on 507 or offline); this is
   * only the app's side of it.
   *
   * Hosted HERE and nowhere else on purpose: ChatApp only ever shows the
   * signed-in person's own conversations. A shared page or the admin
   * transcript has no backfill to run.
   */
  const backfillRef = useRef<Backfill | null>(null);
  if (backfillRef.current === null && typeof window !== 'undefined') {
    backfillRef.current = createBackfill({
      messages: (id) => getHistoryStore().get(id)?.messages ?? null,
      localImages: async (id) => {
        const store = getHistoryStore();
        if (store.localImages) return store.localImages(id);
        const out = new Map<number, string[]>();
        store.get(id)?.messages.forEach((m, i) => {
          const urls = m.imageDataUrls?.length
            ? m.imageDataUrls
            : m.imageDataUrl
              ? [m.imageDataUrl]
              : [];
          if (urls.length) out.set(i, urls);
        });
        return out;
      },
      save: async (id, next) => {
        const store = getHistoryStore();
        // Amended, not saved: the same turns with richer meta must not move
        // an old chat to the top of Recents.
        const pushed = store.amendMessages
          ? store.amendMessages(id, next)
          : (store.saveMessages(id, next), store.flush());
        // Folded into the view at once. A view still without the references
        // would be what the next send saves — and erases them with.
        if (activeIdRef.current === id && !isStreaming(id)) {
          const stored = store.get(id)?.messages;
          if (stored) adoptServerMessages(id, stored);
        }
        await pushed;
      },
      // A send owns the thread from the click until its stream ends; the
      // backfill waits for the next open rather than race its saves.
      idle: (id) =>
        !isStreaming(id) &&
        !pendingSendRef.current.has(id) &&
        datasetUploadRef.current?.conversationId !== id,
    }, {
      // The view's read of the chat's list, reused (one per page load).
      media: (id) => mediaListRef.current.get(id),
    });
  }
  // A chat counts as OPENED once its thread is on screen.
  useEffect(() => {
    if (!activeId || loadingId === activeId) return;
    backfillRef.current?.request(activeId);
  }, [activeId, loadingId]);

  /**
   * STORE-ALWAYS §2: read the chat's list when a turn on screen can only be
   * shown from it — once per conversation per page load (the cache answers
   * every later ask), never per turn. Keyed on those turns' intents, so a
   * streamed token does not re-run it. When the list holds photos for a turn
   * without references, the backfill writes them (one save, 409 re-applied);
   * it is asked again once a stream here ends, because it leaves a chat
   * alone while a send owns it.
   */
  const serverPhotoTurns = useMemo(
    () =>
      thread
        .filter(needsServerPhotoLookup)
        .map((m) => serverPhotoIntentOf(m))
        .join(','),
    [thread],
  );
  useEffect(() => {
    if (!activeId || loadingId === activeId || !serverPhotoTurns) return;
    let live = true;
    void mediaListRef.current.get(activeId).then((items) => {
      if (!live) return;
      setListedMedia((prev) =>
        prev && prev.conversationId === activeId && prev.items === items
          ? prev
          : { conversationId: activeId, items },
      );
      if (!items || streamingHere) return;
      const byIntent = serverPhotosByIntent(items);
      const unwritten = threadRef.current.some((m) => {
        const intent = serverPhotoIntentOf(m);
        return intent !== null && byIntent.has(intent);
      });
      if (unwritten) backfillRef.current?.request(activeId);
    });
    return () => {
      live = false;
    };
  }, [activeId, loadingId, serverPhotoTurns, streamingHere]);

  /**
   * STORE-ALWAYS §3 (2026-10-03): a tab running an older build than the
   * server's reloads — at once when that loses nothing, otherwise after the
   * banner, by itself, once the send in progress is over and the composer is
   * empty. "Loses nothing": no stream or send in this tab, no dataset
   * uploading, no message open for editing, and nothing typed, attached or
   * being dictated.
   */
  const editingRef = useRef(editingMessageId);
  editingRef.current = editingMessageId;
  const buildCheck = useBuildCheck(
    () =>
      streamingIds().length === 0 &&
      pendingSendRef.current.size === 0 &&
      datasetUploadRef.current?.status !== 'uploading' &&
      editingRef.current === null &&
      !draftTextRef.current.trim() &&
      !(composerRef.current?.hasDraft() ?? false),
    async (keepDraft) => {
      try {
        // Let the store finish what it is pushing; never wait long for it.
        await Promise.race([
          getHistoryStore().flush(),
          new Promise((resolve) => window.setTimeout(resolve, 3_000)),
        ]);
      } finally {
        // Kept AFTER the wait (QA 2026-10-03): what was typed during it is
        // part of the draft, and a failed flush must not cost the text.
        if (keepDraft) saveReloadDraft(draftTextRef.current);
      }
    },
  );
  // The text a reload the person asked for kept: back into the composer,
  // once, as soon as the composer is there to take it.
  const reloadDraftRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (reloadDraftRef.current === undefined) reloadDraftRef.current = takeReloadDraft();
    if (reloadDraftRef.current && composerRef.current) {
      composerRef.current.prefill(reloadDraftRef.current);
      reloadDraftRef.current = null;
    }
  });

  /**
   * M-08 — per-row callbacks with STABLE identity.
   *
   * Every handler a row receives used to be an inline arrow rebuilt on each
   * render, so all 100 rows of a long thread got eight brand-new function
   * props on every streaming token and re-rendered through any memo you cared
   * to add. Measured: 50,200 row renders for one 500-delta answer, ~100 of
   * them wasted per token.
   *
   * Built once per message id and cached. The cached functions never close
   * over a handler directly — they read the CURRENT one off a ref when they
   * are called — which is what makes them permanently stable AND impossible
   * to go stale: a row rendered at token 1 still runs today's `regenerate`
   * against today's `activeId`. They only ever fire from user events, long
   * after the ref has been written.
   */
  const rowApi = {
    regenerate,
    sendWithLanded: (messageId: string) => {
      void runRegenerate(messageId, { allowPartial: true });
    },
    reuseAttachment,
    startEdit,
    cancelEdit,
    submitEdit,
    setSummaryOpen,
    activeId,
  };
  const rowApiRef = useRef(rowApi);
  rowApiRef.current = rowApi;
  const rowHandlersRef = useRef(new Map<string, RowHandlers>());
  // A different conversation is a different set of rows; without this the
  // cache would accumulate every message id visited in the session.
  const handlerScope = useRef<string | null>(null);
  if (handlerScope.current !== activeId) {
    handlerScope.current = activeId;
    rowHandlersRef.current = new Map();
  }
  const rowHandlers = useCallback((id: string): RowHandlers => {
    const cache = rowHandlersRef.current;
    const existing = cache.get(id);
    if (existing) return existing;
    const handlers: RowHandlers = {
      onRegenerate: () => rowApiRef.current.regenerate(id),
      onRetry: () => rowApiRef.current.regenerate(id),
      onSendWithLanded: () => rowApiRef.current.sendWithLanded(id),
      onReuseAttachment: (index, space) => {
        void rowApiRef.current.reuseAttachment(id, index, space);
      },
      onEditStart: () => rowApiRef.current.startEdit(id),
      onEditCancel: () => rowApiRef.current.cancelEdit(),
      onEditSubmit: (text) => rowApiRef.current.submitEdit(id, text),
      onShowSummary: () => rowApiRef.current.setSummaryOpen(true),
      onFeedback: (feedback) => {
        const conversationId = rowApiRef.current.activeId;
        if (!conversationId) return;
        // Fire-and-forget: the store updates its cache first and swallows a
        // failed request, so a thumb never blocks the UI or raises a pill.
        void getHistoryStore().setMessageFeedback(conversationId, id, feedback);
      },
    };
    cache.set(id, handlers);
    return handlers;
  }, []);

  /* ------------------------------------------------- NEW-10: file drop -- */

  // The same three conditions the Composer refuses on — a chat still being
  // restored, a dataset upload in flight, and an answer streaming (the "+"
  // menu greys "Add photos & files" out mid-stream). Read here only to decide
  // whether to PROMISE a drop will work: whether one is actually ACCEPTED is
  // the Composer's call, always, so a drop can never take a route the "+" menu
  // would have refused, and a rejected drop still gets the picker's own toast
  // rather than vanishing.
  const uploading = datasetUpload?.status === 'uploading';
  const canAttach = !reconciling && !uploading && !streaming;

  /**
   * Depth, not a boolean.
   *
   * `dragleave` fires when the pointer crosses into a CHILD, and it arrives
   * after that child's `dragenter`. A plain enter/leave toggle therefore
   * strobes the overlay on and off all the way down the message list. Counting
   * how many nested elements the drag is currently inside is the reliable fix.
   */
  /** Files from the desktop, or one of our own cards (4B). */
  function dragIsAttachable(dt: DataTransfer | null): boolean {
    return dragHasFiles(dt) || dragHasInternalAttachment(dt);
  }

  function onDragEnter(e: React.DragEvent<HTMLDivElement>) {
    if (!dragIsAttachable(e.dataTransfer)) return;
    dragDepth.current += 1;
    if (dragDepth.current === 1 && canAttach) setDragActive(true);
  }

  function onDragOver(e: React.DragEvent<HTMLDivElement>) {
    // ONLY for attachable drags. Left alone, a text or link drag keeps the browser's own
    // behaviour everywhere in the app.
    if (!dragIsAttachable(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  }

  function onDragLeave(e: React.DragEvent<HTMLDivElement>) {
    if (!dragIsAttachable(e.dataTransfer)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }

  /**
   * NEW-10A — the drop, decided once by `dropIntent`.
   *
   * The previous version asked `types.includes('Files')` and, when the answer
   * was no, RETURNED WITHOUT PREVENTING THE DEFAULT. That is how a dragged file
   * turned into `file:///…` typed into the composer: sources that describe a
   * file only as `text/uri-list` fell straight through to the textarea, whose
   * default action for dropped text is to insert it.
   *
   * So the intent decides, and only `ignore` — a genuine text or web-link drag,
   * which must keep behaving exactly as the browser intends — is allowed to
   * reach the default. Everything else is prevented here, before the textarea
   * ever sees it. That is also why these are bound in the CAPTURE phase: the
   * region has to own the event on the way DOWN to the textarea, not on the way
   * back up from it.
   */
  function onDrop(e: React.DragEvent<HTMLDivElement>) {
    const intent = dropIntent(e.dataTransfer);
    if (intent.action !== 'ignore') {
      e.preventDefault();
      e.stopPropagation();
    }
    dragDepth.current = 0;
    setDragActive(false);

    if (intent.action === 'ignore') return;

    if (intent.action === 'internal') {
      // 4B: the drag's drop resolves through the SAME handler, on purpose.
      // (The visible "Attach again" button was removed 2026-09-03; this is
      // now the only entry point, and it is unchanged.)
      void reuseAttachment(intent.ref.messageId, intent.ref.index, intent.ref.space);
      return;
    }

    if (intent.action === 'file-uri') {
      // The source handed over a LINK to a file rather than its bytes. A web
      // page may not read a local path — that is browser security, not a gap
      // to work around — so the only honest options are to say so or to paste
      // the path into the prompt, and pasting it is what the bug did.
      toast(
        'This drag source gave a file link, not the file itself. Drag the file from your file manager, or use + → Add photos & files.',
        'error',
      );
      return;
    }

    if (intent.action === 'directories') {
      toast(
        'Folders can’t be attached — drop the files inside it instead.',
        'error',
      );
      return;
    }

    // Chrome hands a dropped folder over as a 0-byte File, so a mixed drop
    // says so rather than failing validation with a baffling type complaint.
    if (intent.directories > 0) {
      toast(
        'Folders can’t be attached — drop the files inside it instead.',
        'error',
      );
    }
    // Straight into the composer's own pipeline: same validation, same caps,
    // same toasts, same refusal while a chat is loading or an upload is live.
    composerRef.current?.acceptFiles(intent.files);
  }

  return (
    <div className="flex h-dvh overflow-hidden">
      <Sidebar
        open={sidebarOpen}
        onClose={closeSidebar}
        conversations={conversations}
        archived={archived}
        activeId={activeId}
        streamingIds={busyIds}
        onNewChat={newChat}
        onOpenSearch={openSearch}
        onSelect={selectConversation}
        onRename={renameConversation}
        onDelete={deleteConversation}
        onSetPinned={pinConversation}
        onSetArchived={archiveConversation}
        onExport={exportConversation}
        onLoadArchived={loadArchived}
        restoreFocusRef={sidebarToggleRef}
      />

      <SummaryPanel
        conversationId={activeId}
        open={summaryOpen}
        onClose={() => setSummaryOpen(false)}
      />

      {/* Portals to <body> — see the note in SearchPalette.tsx. */}
      <SearchPalette
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        recents={conversations}
        onSelect={selectConversation}
        onNewChat={newChat}
      />

      {/* 2026-09-11: the workspace row. Everything right of the sidebar —
          the conversation, and beside it the file panel and its divider —
          shares this box, so the panel's 30–55 % and the thread's 45 %
          minimum are shares of the SAME width and always fit inside it
          (see artifactPanelPct). `min-w-0` lets it shrink below its
          content's width instead of pushing the shell into overflow. */}
      <div ref={layoutRef} data-testid="workspace" className="flex min-w-0 flex-1">
        {/* NEW-10: the conversation column is the drop region — the thread, the
            header and the composer, but deliberately NOT the sidebar, where a
            dropped file has no meaning. The handlers ignore every drag that is
            not carrying files, so text and link dragging is untouched. */}
        <div
          data-file-drop-zone
          // CAPTURE, not bubble (NEW-10A): the region must take the event on the
          // way down, before the <textarea> inside it applies its own default of
          // typing dropped text into the prompt.
          onDragEnterCapture={onDragEnter}
          onDragOverCapture={onDragOver}
          onDragLeaveCapture={onDragLeave}
          onDropCapture={onDrop}
          className="relative flex min-w-0 flex-1 flex-col"
        >
          {dragActive && (
            /* Pointer-events-none: an overlay that swallowed the drag would fire
               leave/enter against itself and strobe. It paints over the column
               and changes no layout, so nothing behind it moves. */
            <div className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-ts border-2 border-dashed border-accent/60 bg-bg/70">
              {/* Words, not just a colour — and mounted exactly once per drag,
                  so a screen reader hears it once rather than on every
                  dragenter the pointer generates crossing the message list. */}
              <span
                role="status"
                className="rounded-full border border-accent/40 bg-surface px-4 py-2 text-sm font-medium text-ink shadow-lg"
              >
                Drop files to attach
              </span>
            </div>
          )}
          {/* ChatGPT-parity header: no app name, no chat title. The sidebar owns
              its own collapse button, so this one only appears once the sidebar
              is hidden — it is the only way back. The title stays as sr-only
              text so screen readers still announce which chat is open. */}
          <header className="flex h-[52px] shrink-0 items-center gap-2 px-3">
            {!sidebarOpen && (
              <button
                // Closing the mobile drawer hands focus back here. The button
                // only exists while the sidebar is closed, so the drawer cannot
                // capture it as `document.activeElement` on the way in — it
                // reads this ref on the way out, by which point React has
                // re-mounted the button and re-attached it (see Sidebar).
                ref={sidebarToggleRef}
                type="button"
                onClick={() => {
                  sidebarAutoClosedRef.current = false;
                  setSidebarOpen(true);
                }}
                aria-label="Show sidebar"
                aria-expanded={false}
                title="Show sidebar"
                className="rounded-lg p-2 text-muted transition-colors duration-ts hover:bg-surface-2 hover:text-ink"
              >
                <IconSidebar size={17} />
              </button>
            )}
            <h1 className="sr-only">{activeId ? activeTitle : appName}</h1>
            {/* Share (2026-09-05). The header's one deliberate addition since
                the engine badge was removed: an ACTION, not a passive label.
                It appears only for a conversation that exists and has finished
                saying something — sharing a half-streamed answer publishes a
                sentence that stops mid-word — and the label collapses to the
                icon on a phone the same way the composer's controls do
                (Composer.tsx), because `display:none` would leave a nameless
                button rather than a compact one. */}
            {canShare && (
              <button
                type="button"
                onClick={() => setShareOpen(true)}
                aria-label="Share conversation"
                title={
                  streamingHere
                    ? 'Wait for the answer to finish'
                    : 'Share conversation'
                }
                disabled={streamingHere}
                className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-sm text-muted transition-colors duration-ts hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:cursor-not-allowed disabled:opacity-40"
              >
                <IconShare size={16} />
                <span className="sr-only md:not-sr-only">Share</span>
              </button>
            )}
          </header>
          {shareOpen && activeId && (
            <ShareDialog
              conversationId={activeId}
              title={activeTitle}
              onClose={() => setShareOpen(false)}
            />
          )}
          {/* STORE-ALWAYS §3: this tab runs an older build than the server.
              Floats over the top of the thread, so nothing moves; the page
              reloads by itself once the composer is empty and no answer is
              streaming, and the button does it now, keeping typed text. */}
          {buildCheck.newBuild && (
            <div className="pointer-events-none relative z-20">
              <div className="absolute inset-x-0 top-2 flex justify-center px-4">
                <div
                  role="status"
                  data-testid="new-version-banner"
                  className="pointer-events-auto flex max-w-full items-center gap-3 rounded-full border border-border bg-surface py-1 pl-4 pr-1 text-sm shadow-lg"
                >
                  <span className="min-w-0 truncate text-ink">
                    A new version is available
                  </span>
                  <button
                    type="button"
                    onClick={buildCheck.reloadNow}
                    className="shrink-0 rounded-full bg-accent-strong px-3 py-1 text-xs font-medium text-white transition-all duration-ts hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
                  >
                    Reload
                  </button>
                </div>
              </div>
            </div>
          )}

          <div
            ref={scrollRef}
            className="relative min-h-0 flex-1 overflow-y-auto"
          >
            {fatalError ? (
              <ChatErrorPage
                error={fatalError}
                onRetry={retryLastTurn}
                // Dismiss the page only. The conversation, the failed user
                // message and its error all stay exactly where they are, and
                // nothing is re-sent.
                onReturn={() => setUnreachable(false)}
              />
            ) : thread.length === 0 && loadingId !== null && loadingId === activeId ? (
              /* A conversation with history that has not arrived yet. Showing
                 EmptyState here claimed it was a brand-new chat; showing the
                 previous chat's messages was worse. Neither is true — this is
                 the third state, and it says so.

                 `loadingId !== null` is load-bearing: a New Chat has a null
                 activeId AND a null loadingId, and `null === null` would have
                 put a spinner on the one screen that really is empty. */
              <div
                data-testid="conversation-loading"
                role="status"
                aria-live="polite"
                className="flex h-full flex-col items-center justify-center gap-3 px-4 py-10"
              >
                <Loader size={28} />
                <p className="text-sm text-muted">Loading conversation…</p>
              </div>
            ) : thread.length === 0 ? (
              missingConversation && activeId === null ? (
                <div className="relative h-full">
                  {/* Over the greeting, not instead of it: the screen really
                      is a new chat now, and says why it is not the one the
                      link asked for. */}
                  <div className="absolute inset-x-0 top-3 z-10 flex justify-center px-4">
                    <div
                      role="status"
                      data-testid="conversation-not-found"
                      className="flex w-full max-w-md items-start gap-2.5 rounded-ts border border-border bg-surface py-2.5 pl-3.5 pr-2 text-sm shadow-lg"
                    >
                      <IconAlert size={16} className="mt-0.5 shrink-0 text-muted" />
                      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <p className="font-medium text-ink">Conversation not found</p>
                        <p className="mt-0.5 text-muted">
                          That link is to a chat that was deleted or belongs to
                          another account. This is a new chat.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setMissingConversation(false)}
                        aria-label="Dismiss notice"
                        title="Dismiss"
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted transition-colors duration-ts hover:bg-surface-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <IconX size={14} />
                      </button>
                    </div>
                  </div>
                  <EmptyState />
                </div>
              ) : (
                <EmptyState />
              )
            ) : (
              <div className="mx-auto w-full max-w-thread space-y-6 px-4 py-6">
                {thread.map((m, i) => {
                  // Only the question the thread is WAITING on is a live control;
                  // every earlier card is a record of a decision already made.
                  const card = cardState(thread, i);
                  // Stable per-id callbacks (M-08). Everything else below is
                  // either the message object itself — which `updateAssistant`
                  // leaves untouched unless it really changed — or a primitive,
                  // so a memoized row re-renders when its own turn changes and
                  // at no other time.
                  const on = rowHandlers(m.id);
                  // What this turn's SEND is doing, decided in one place from
                  // the intent, the server's answer and this tab's own work —
                  // never from "there is no stream here" (F1/F2).
                  const turnView = userTurnView(m, {
                    isLast: i === thread.length - 1,
                    streamingHere: isStreaming(activeId),
                    serverBusy: Boolean(activeId && serverActive.includes(activeId)),
                    uploadingHere:
                      datasetUpload?.messageId === m.id &&
                      datasetUpload.status === 'uploading',
                    reconciling,
                    statusUnknown,
                    reconnect,
                  });
                  return (
                  <MessageRow
                    key={m.id}
                    message={m}
                    isLast={i === thread.length - 1 && m.role === 'assistant'}
                    turn={turnView}
                    onStopTurn={stopStreaming}
                    onSendWithLanded={on.onSendWithLanded}
                    onRegenerate={on.onRegenerate}
                    onRetry={on.onRetry}
                    onReuseAttachment={on.onReuseAttachment}
                    // 4C: which conversation to ask for a workbook profile or a
                    // document's extracted text — and, since 2026-10-02, to
                    // show this turn's stored photos from.
                    conversationId={activeId}
                    // A photo sent before photos were stored, on a device that
                    // never held it: decided here because only the thread can
                    // see the answer that follows the turn.
                    legacyPhoto={m.id === legacyPhotoTurn}
                    // A turn from a page too old to write `meta.images`: its
                    // photos as the server stored them (STORE-ALWAYS §2).
                    serverImages={
                      m.role === 'user' && needsServerPhotoLookup(m)
                        ? photoLookup(m) ?? null
                        : null
                    }
                    uploadStatus={
                      datasetUpload?.messageId === m.id
                        ? datasetUpload.status
                        : null
                    }
                    versions={versions.get(m.id) ?? null}
                    onSelectVersion={selectBranch}
                    onEditStart={on.onEditStart}
                    editing={editingMessageId === m.id}
                    onEditCancel={on.onEditCancel}
                    onEditSubmit={on.onEditSubmit}
                    onShowSummary={on.onShowSummary}
                    clarificationPending={card.pending}
                    clarificationAnswer={card.answeredWith}
                    onFeedback={on.onFeedback}
                    onOpenArtifact={openArtifact}
                    activeArtifactKey={artifactPanel?.fileKey ?? null}
                    onEditArtifact={onEditArtifact}
                  />
                  );
                })}
              </div>
            )}
            {/* NEW-25: what the two IntersectionObservers watch. It is the last
                thing in the scroller and it is always mounted, so "is the end of
                the conversation on screen?" is answered by the browser instead
                of by measuring the document on every scroll event. */}
            <div ref={bottomRef} aria-hidden className="h-px w-full" />
          </div>

          {!atBottom && thread.length > 0 && (
            <div className="pointer-events-none relative">
              <button
                type="button"
                onClick={() => scrollToBottom(true)}
                className="pointer-events-auto absolute -top-12 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface px-3.5 py-1.5 text-xs font-medium shadow-lg transition-colors duration-ts hover:bg-surface-2"
              >
                Jump to latest
                <IconArrowDown size={13} />
              </button>
            </div>
          )}

          {/* The floating action. Fixed-positioned against the viewport, so it
              lives here rather than inside the scroller — a child of the
              scrolling column would be clipped by its overflow. */}
          <SelectionAsk
            candidate={selectionCandidate}
            onCandidateChange={setSelectionCandidate}
            onAsk={(candidate) => {
              setSelectedContext(candidate.context);
              selectedContextRef.current = candidate.context;
              setSelectionCandidate(null);
              // The next thing the user does is type the follow-up.
              composerRef.current?.focus();
            }}
          />

          <Composer
            ref={composerRef}
            streaming={streaming}
            features={features}
            disabled={reconciling}
            // H-01: a dataset upload blocks a second send without pretending a
            // generation is running — that is what `streaming` would claim.
            busy={datasetUpload?.status === 'uploading'}
            onDraftChange={handleDraftChange}
            meter={
              <ContextMeter
                // The last reading the SERVER measured, plus the live draft —
                // never adjusted by anything the browser assumes a compaction
                // saved. If the value is stale it is stale honestly; a made-up
                // smaller number is worse than an old true one.
                view={meterView(latestUsage(thread), draft)}
                compacting={compacting}
                onCompactNow={compactNow}
                compactDisabled={!activeId || streaming}
                foldableTurns={foldableTurns}
                onOpenChange={handleMeterOpenChange}
              />
            }
            prefs={prefs}
            onPrefsChange={updatePrefs}
            onSend={sendFromComposer}
            onStop={stopStreaming}
            selectedContext={selectedContext}
            onClearSelectedContext={() => {
              setSelectedContext(null);
              selectedContextRef.current = null;
            }}
            uploadConversationId={activeId}
            clarificationPlaceholder={
              customAnswerFor?.custom_placeholder ??
              (pending ? pending.custom_placeholder : undefined)
            }
            clarification={
              // The LIVE question, and only while it is live. It renders inside
              // the composer's own container rather than in the transcript: it
              // is a temporary control, not a message, so it must stay at the
              // bottom of a conversation of any length, must not scroll away
              // while it is being answered, and must leave nothing behind.
              pending ? (
                <ClarificationCard
                  request={pending}
                  submitting={
                    submittingClarificationId === pending.clarification_id
                  }
                  onSubmit={answerClarification}
                  onUseComposer={(seed) => answerInComposer(pending, seed)}
                  onSkip={() => skipClarification(pending)}
                />
              ) : null
            }
            starter={
              shouldShowStarter({
                salesforceEnabled: prefs.salesforce,
                messageCount: thread.length,
                streaming,
                hasPendingClarification: Boolean(pending),
                optionCount: starterOptions.length,
              }) ? (
                <SalesforceStarterCard
                  options={starterOptions}
                  onPick={(prompt) => void send(prompt, [])}
                  onUseComposer={() => composerRef.current?.focus()}
                />
              ) : null
            }
          />
        </div>

        {/* 2026-09-11: the generated-file panel. Under 768 px (`md`) the
            panel is a fixed full-screen sheet and this wrapper has no box at
            all (`contents`), so the basis below only ever applies beside the
            thread. The divider is desktop-only for the same reason.

            `flex-basis`, and NO `shrink-0`: the percentage is the panel's
            size when everything fits — which, measured against the workspace
            row, it always does — and if a box ever cannot fit the panel
            yields rather than being clipped by the shell's overflow-hidden.
            The pixel floor and ceiling (CONTRACT-2 §9) sit on the same box.

            ONE panel instance for the life of an open: clicking another card,
            or prev/next inside the panel, re-targets it (the cursor props
            change) rather than remounting it, so focus stays where the
            person put it and a version's page images survive a step between
            its PDF and its Word twin. */}
        {artifactPanel && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize the file panel"
              aria-valuenow={artifactPanelPct}
              aria-valuemin={PANEL_MIN_PCT}
              aria-valuemax={PANEL_MAX_PCT}
              tabIndex={0}
              onKeyDown={onDividerKeyDown}
              onPointerDown={onDividerPointerDown}
              className="hidden w-1.5 shrink-0 cursor-col-resize touch-none bg-border transition-colors duration-ts hover:bg-accent/60 focus:outline-none focus-visible:bg-accent md:block"
            />
            <div
              data-testid="artifact-panel-column"
              className="contents md:block md:h-full md:min-w-0"
              style={{
                flexBasis: `${artifactPanelPct}%`,
                minWidth: PANEL_MIN_WIDTH_CSS,
                maxWidth: PANEL_MAX_WIDTH_CSS,
              }}
            >
              <ArtifactPanel
                refs={artifactPanel.refs}
                artifactId={artifactPanel.artifactId}
                version={artifactPanel.version}
                fileKey={artifactPanel.fileKey}
                originId={artifactPanel.originId}
                onClose={closeArtifactPanel}
                onNavigate={navigateArtifact}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
