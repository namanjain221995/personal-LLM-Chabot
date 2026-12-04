/**
 * Translation between the frontend's internal /api/chat body and the
 * orchestrator's POST /chat contract (§10).
 *
 * The UI (components/ChatApp.tsx) posts the whole visible transcript:
 *   { messages: [{role, content}...], session_id, image? }        (internal)
 * The orchestrator (orchestrator/app/main.py ChatRequest) expects:
 *   { message: str (min_length=1), session_id, image_base64? }    (§10)
 *
 * app/api/chat/route.ts uses `toOrchestratorChatRequest` to convert the
 * former into the latter before proxying. Kept as pure functions here so the
 * contract mapping is unit-tested (tests/chat-contract.test.ts).
 */

/** Body the frontend posts to its own /api/chat endpoint. */
export interface ChatRequestBody {
  messages?: { role: string; content: string }[];
  session_id?: string;
  image?: string;
  /** V2 §1 optional fields — forwarded verbatim when present. */
  conversation_id?: string;
  mode?: string;
  model?: string;
  effort?: string;
  /**
   * docs/ALT-MODEL.md §3.2: the public id of the model that answers. Sent
   * only for a model other than the server's default, so a turn on the
   * default model stays today's request. Forwarded only when well-formed.
   */
  answer_model?: string;
  /** §3.2: that model's thinking level (`off`, `low`, …). Same rule. */
  reasoning_effort?: string;
  agent?: boolean;
  /** V8: an uploaded PDF (base64) + its filename. */
  pdf?: string;
  pdf_filename?: string;
  /** 2026-09-02: documents that streamed to /api/upload; sent by reference. */
  pdf_uploads?: { upload_id: string; name: string }[];
  /** 2026-09-09: videos that streamed to /api/upload; sent by reference. */
  video_uploads?: { upload_id: string; name: string }[];
  /** Phase 1: web search mode. */
  web_search?: string;
  deep_research?: boolean;
  /** Always false, and the server ignores it: Live Salesforce was removed. */
  sf_live?: boolean;
  /** 2026-08-05: all attached images (max MAX_IMAGES); `image` stays the first one. */
  images?: string[];
  /**
   * 2026-10-02 (chat media, docs/chat-media/CONTRACT.md §5): the attachment
   * id of each inline image, index for index with `images` (or `[0]` with the
   * single `image`). The orchestrator stores every photo it is sent under
   * these, so the turn's `meta.images` resolves on any device.
   */
  image_ids?: string[];
  /**
   * 2026-10-02: photos the orchestrator ALREADY stores for this conversation,
   * sent by attachment id instead of bytes (a regenerate, edit or retry on a
   * device that never held them).
   */
  image_refs?: string[];
  /**
   * NEW-14: the turn being sent has an uploaded dataset (.csv/.xlsx/.zip/…).
   *
   * INTERNAL to the frontend and its proxy — deliberately not forwarded, and
   * deliberately not a new orchestrator ChatRequest field. A dataset does not
   * ride inside the chat body at all: it streams to /api/upload first and the
   * orchestrator finds it again through `conversation_id` → `get_uploads`.
   * The one thing that translation cannot recover on its own is whether a
   * TEXTLESS turn was an empty send (which must stay a 400) or a dataset send
   * (which must get a prompt), so that single bit is stated here.
   *
   * A MIXED turn (option B, 2026-12-02) names its dataset upload as well,
   * through `dataset_uploads` below; this flag stays proxy-only either way.
   */
  dataset?: boolean;
  /**
   * Option B (2026-12-02): the dataset upload of a turn that ALSO carries a
   * document or an image, so the orchestrator can read that dataset's stored
   * profile as tables next to them. Sent only on such mixed turns; forwarded
   * only in a validated shape (see forwardableDatasetUploads).
   */
  dataset_uploads?: { upload_id: string; name: string }[];
  /**
   * NEW-14: what the turn being sent RIGHT NOW says, folded exactly as it is
   * in `messages` — `''` when it carried only attachments.
   *
   * Stated rather than inferred, because it cannot be recovered from
   * `messages`: that array has empty-content turns filtered out of it, so an
   * attachment-only send leaves no trace there at all. Inferring it from the
   * shape of the tail very nearly works and then does not — an assistant turn
   * can be empty too (a generation stopped before its first token, or the
   * failed turn THIS bug produces), and the transcript then ends on the
   * previous question, which is the one thing that must never be re-sent.
   *
   * Internal to the frontend and its proxy; never forwarded.
   */
  current_text?: string;
  /**
   * Salesforce Intelligence Mode: the answer to a pending clarifying question.
   * Forwarded VERBATIM — it is a server-issued contract (ids, an opaque resume
   * token, an idempotency key), and a proxy that reshaped any of it would break
   * the resume it exists to enable.
   */
  clarification?: Record<string, unknown>;
  /**
   * 2026-09-10 (upload reliability): the browser's id for THIS logical send,
   * minted when Send was pressed and reused by every retry of the same turn.
   *
   * Forwarded verbatim, and only when present. It is what makes a send
   * idempotent end to end: the orchestrator records it in `chat_requests`, so
   * a second POST carrying it attaches to the generation that already exists,
   * replays a finished answer, or resumes an interrupted one — instead of
   * cancelling the first generation and starting a second (docs/upload-
   * reliability/API.md, POST /chat).
   */
  intent_id?: string;
  /**
   * 2026-09-13: where the answer belongs in the conversation tree — `self`
   * the answer's branch id, `parent` the question's. Sent by a regenerate,
   * an edit and a send in a conversation that has versions; the orchestrator
   * stores it on the answer's `meta.branch`, so a "Try again" becomes a
   * version instead of a stacked copy. Forwarded only when well-formed.
   */
  answer_branch?: AnswerBranch;
  /**
   * AS3: the artifact an "Edit with a prompt" turn targets (32 lowercase
   * hex). Forwarded only when it has that shape; the orchestrator re-checks
   * that it is one of the caller's own published artifacts.
   */
  artifact_id?: string;
}

/** The tree position a send asks the server to store its answer under. */
export interface AnswerBranch {
  self: string;
  parent?: string;
}

/** Body the orchestrator's POST /chat endpoint accepts (§10 + V2 §1 + V8). */
export interface OrchestratorChatRequest {
  message: string;
  /** V9: the full conversation so the model has within-chat memory. */
  messages?: { role: string; content: string }[];
  session_id: string;
  image_base64: string | null;
  conversation_id?: string;
  mode?: string;
  model?: string;
  effort?: string;
  /** ALT-MODEL §3.2 — see ChatRequestBody.answer_model. */
  answer_model?: string;
  /** ALT-MODEL §3.2 — see ChatRequestBody.reasoning_effort. */
  reasoning_effort?: string;
  agent?: boolean;
  pdf?: string;
  pdf_filename?: string;
  pdf_uploads?: { upload_id: string; name: string }[];
  video_uploads?: { upload_id: string; name: string }[];
  /** Option B: a mixed turn's dataset upload — see ChatRequestBody. */
  dataset_uploads?: { upload_id: string; name: string }[];
  web_search?: string;
  deep_research?: boolean;
  sf_live?: boolean;
  /** 2026-08-05: all attached images; image_base64 remains the first. */
  images?: string[];
  /** Chat media: the stored id of each inline image — see ChatRequestBody. */
  image_ids?: string[];
  /** Chat media: stored photos sent by reference — see ChatRequestBody. */
  image_refs?: string[];
  /** Salesforce Intelligence Mode: answer to a pending clarifying question. */
  clarification?: Record<string, unknown>;
  /** The browser's send intent — see ChatRequestBody.intent_id. */
  intent_id?: string;
  /** The answer's tree position — see ChatRequestBody.answer_branch. */
  answer_branch?: AnswerBranch;
  /** The artifact an edit turn targets — see ChatRequestBody.artifact_id. */
  artifact_id?: string;
}

/** An artifact id as the orchestrator issues them: 32 lowercase hex. */
const ARTIFACT_ID_RE = /^[a-f0-9]{32}$/;

/**
 * A model or thinking-level id as GET /chat/models issues them
 * (`techsara4-35b`, `xhigh`). The list, the stored prefs and this proxy all
 * read ids through it, so a value the composer could offer is a value the
 * proxy forwards.
 */
export const PUBLIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function publicId(value: unknown): string | undefined {
  return typeof value === 'string' && PUBLIC_ID_RE.test(value) ? value : undefined;
}

/** A client-minted attachment id (docs/chat-media/CONTRACT.md §3). */
const ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/**
 * Photos per message, inline and referenced together. There is NO product
 * limit (owner, 2026-10-03, docs/chat-media/LIMITS.md: "no limit, users can
 * upload unlimited"; it was 5, then briefly 20). 999 is a technical ceiling,
 * not a rule anyone is told about below it: vLLM's per-prompt image maximum,
 * which the orchestrator's MAX_IMAGES (main.py) validates against too.
 */
export const MAX_IMAGES = 999;

/**
 * Documents, datasets, archives, videos and audio per message: no product
 * limit either (2026-10-03, LIMITS.md). The same 999 technical ceiling bounds
 * the composer's list and the orchestrator's `pdf_uploads` / `video_uploads`
 * validation.
 */
export const MAX_DOCUMENTS = 999;

/**
 * The most base64 one /chat body may carry inline, 48 MiB (2026-10-03,
 * docs/chat-media/LIMITS.md). Cloudflare refuses a request body over 100 MB,
 * and a hundred shrunk photos weigh about that much as base64, more when the
 * browser could not shrink them. Over this, the photos are stored first
 * (POST /api/chat-media, in batches of at most this many file bytes) and the
 * turn names them in `image_refs`; at or under it nothing changes and the
 * bytes ride inline as before. The one inline document counts towards it,
 * but only photos ever move.
 */
export const INLINE_IMAGE_BUDGET_BYTES = 48 * 1024 * 1024;

/**
 * A list of attachment ids as it may be forwarded: an array of 1..MAX_IMAGES
 * well-formed ids, or null. All or nothing — dropping one bad id would shift
 * every id after it onto the wrong photo, so a list with one is not sent.
 */
export function forwardableAttachmentIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IMAGES) {
    return null;
  }
  return value.every((id) => typeof id === 'string' && ATTACHMENT_ID_RE.test(id))
    ? (value as string[])
    : null;
}

/** An uploads row id as the orchestrator issues them: 32 lowercase hex. */
const UPLOAD_ID_RE = /^[0-9a-f]{32}$/;

/** The orchestrator reads at most this many dataset refs per message. */
export const MAX_DATASET_REFS = 3;

/** Longest dataset name forwarded; the server names files from its own row. */
const DATASET_NAME_CHARS = 255;

/**
 * `dataset_uploads` as it may be forwarded (option B, 2026-12-02): at most
 * MAX_DATASET_REFS entries of exactly `{upload_id, name}`, each id 32
 * lowercase hex, each name a string clipped to 255 characters (a missing one
 * becomes ''). Malformed entries are dropped one by one — unlike image ids,
 * nothing pairs with these by position — and null when none is left, so the
 * key is then omitted.
 */
export function forwardableDatasetUploads(
  value: unknown,
): { upload_id: string; name: string }[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const kept: { upload_id: string; name: string }[] = [];
  for (const entry of value) {
    if (kept.length >= MAX_DATASET_REFS) break;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const { upload_id, name } = entry as { upload_id?: unknown; name?: unknown };
    if (typeof upload_id !== 'string' || !UPLOAD_ID_RE.test(upload_id)) continue;
    if (name !== undefined && name !== null && typeof name !== 'string') continue;
    kept.push({
      upload_id,
      name: typeof name === 'string' ? name.slice(0, DATASET_NAME_CHARS) : '',
    });
  }
  return kept.length ? kept : null;
}

/**
 * `answer_branch` as it may be forwarded: exactly `{self, parent?}`, both
 * strings, nothing else. Anything the browser sent beyond that shape is not
 * passed on — the orchestrator validates the values (422), but it should
 * never be handed keys this proxy did not mean to send.
 */
export function forwardableAnswerBranch(value: unknown): AnswerBranch | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const { self, parent } = value as { self?: unknown; parent?: unknown };
  if (typeof self !== 'string' || self === '') return null;
  if (parent !== undefined && typeof parent !== 'string') return null;
  return { self, ...(parent !== undefined ? { parent } : {}) };
}

/**
 * Instructions used when the user sends only an attachment with no text — the
 * orchestrator requires a non-empty `message` (min_length=1).
 */
export const IMAGE_ONLY_PROMPT = 'Analyze the attached image.';
export const PDF_ONLY_PROMPT = 'Read this document and summarize the key points.';
/**
 * 2026-09-09: a video sent without words. The orchestrator recognises this
 * exact sentence (engines/video.py VIDEO_ONLY_PROMPT) and answers with the
 * understanding itself — summary, chapters, decisions — rather than treating
 * it as a question to retrieve evidence for.
 */
export const VIDEO_ONLY_PROMPT = 'Analyze the attached video.';
/**
 * NEW-14: what to ask when a dataset arrives with no question attached to it.
 *
 * A dataset never travels in the chat body — only a reference to it does — so
 * unlike an image or a PDF there was nothing here to substitute, and a
 * spreadsheet dropped in without a prompt produced no message at all. The
 * orchestrator requires a non-empty one, and gates the dataset route itself on
 * `request.text` being non-empty, so an empty send failed twice over.
 *
 * Worded as a real question rather than a marker: it is what the model is
 * asked, it can appear in a transcript, and it has to route to the dataset
 * engine on its own merits.
 */
export const DATASET_ONLY_PROMPT =
  'Analyze the uploaded dataset and summarize the key findings.';

/** Content of the most recent user turn, or '' when there is none. */
export function lastUserContent(body: ChatRequestBody): string {
  return (
    [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')
      ?.content ?? ''
  );
}

/**
 * What the CURRENT turn — the one being sent right now — actually says.
 *
 * NEW-14, second root cause. This is not `lastUserContent`, and the difference
 * is the whole bug. `startStream` posts the visible thread ENDING at the turn
 * being sent, and drops empty-content messages on the way out, so an
 * attachment-only turn leaves the transcript ending on an ASSISTANT message.
 * "The newest user turn with text in it" then walks straight past the send in
 * progress and finds the PREVIOUS question — which is how attaching a
 * spreadsheet to a chat that once asked "What is Python?" re-answered "What is
 * Python?" with the spreadsheet silently in scope. A confidently wrong answer
 * is a worse failure than the 400 it replaced.
 *
 * So the sender STATES it. `current_text` is authoritative whenever it is
 * present — including when it is empty, which is the entire point: `''` means
 * "this turn said nothing", and only the attachment fallbacks below may answer
 * for it.
 *
 * The positional read is the fallback for bodies that predate the field. It is
 * deliberately not the primary rule: it infers "the current turn was wordless"
 * from the transcript ending on an assistant turn, and an assistant turn can
 * be empty too — a generation stopped before its first token, or the failed
 * turn this very bug produces — in which case the tail is the PREVIOUS
 * question and the inference silently inverts. Never widened to a search.
 */
export function currentUserContent(body: ChatRequestBody): string {
  if (body.current_text !== undefined) return body.current_text.trim();
  const messages = body.messages ?? [];
  const last = messages[messages.length - 1];
  return last?.role === 'user' ? (last.content ?? '').trim() : '';
}

/**
 * Map the internal body to the orchestrator's ChatRequest shape.
 * Returns null when the request carries neither text nor an attachment —
 * there is nothing valid to forward (the orchestrator would 422).
 */
export function toOrchestratorChatRequest(
  body: ChatRequestBody,
): OrchestratorChatRequest | null {
  // The turn being SENT, never the newest one that happens to have text —
  // see currentUserContent. `.trim()` lives in there so whitespace cannot
  // masquerade as a question and rob an attachment of its fallback.
  const text = currentUserContent(body);
  // 2026-08-05: `images` (max MAX_IMAGES) wins over the single `image` spelling.
  const images = body.images?.length
    ? body.images
    : body.image
      ? [body.image]
      : [];
  const image = images[0] ?? null;
  // Chat media: stored ids for the inline images (only when they pair with
  // them exactly), and stored photos named instead of sent.
  const imageIds = forwardableAttachmentIds(body.image_ids);
  const imageRefs = forwardableAttachmentIds(body.image_refs);
  const pdf = body.pdf ?? null;
  const pdfUploads = body.pdf_uploads?.length ? body.pdf_uploads : null;
  const videoUploads = body.video_uploads?.length ? body.video_uploads : null;
  const datasetUploads = forwardableDatasetUploads(body.dataset_uploads);
  // Ordering is unchanged and deliberate: where several kinds travel together
  // (images with documents since 2026-09-02, a dataset with either since
  // option B, 2026-12-02), the payload that actually travels inside this
  // request outranks the one that only left a reference behind. A mixed
  // turn's dataset never picks the prompt: its document or image does.
  const message =
    text ||
    // A photo sent by reference is still a photo: a wordless resend from
    // another device asks the same thing its first send did.
    (image || imageRefs
      ? IMAGE_ONLY_PROMPT
      : pdf || pdfUploads
        ? PDF_ONLY_PROMPT
        : videoUploads
          ? VIDEO_ONLY_PROMPT
          : // NEW-14: the dataset itself is already on the server; all this turn
            // needs is a question to ask about it.
            body.dataset
            ? DATASET_ONLY_PROMPT
            : '');
  // A clarification answer is itself valid input even with no text of its own
  // (a "Skip" carries none), because the request it resumes supplies the
  // question. Everything else with no text and no attachment would 422.
  if (!message && !body.clarification) return null;
  const answerBranch = forwardableAnswerBranch(body.answer_branch);
  return {
    message,
    // V9: forward the whole conversation so the model remembers this chat.
    ...(body.messages && body.messages.length
      ? { messages: body.messages }
      : {}),
    session_id: body.session_id ?? 'default',
    image_base64: image,
    // Only sent when there genuinely are several — single-image requests
    // keep producing the exact v1 key set.
    ...(images.length > 1 ? { images } : {}),
    // Chat media: only when present and well-formed, so every other request
    // keeps its exact key set and a malformed id never reaches the 422.
    ...(imageIds && imageIds.length === images.length ? { image_ids: imageIds } : {}),
    ...(imageRefs ? { image_refs: imageRefs } : {}),
    // V2 §1 fields: include only when the client sent them so v1-shaped
    // requests keep producing the exact v1 key set.
    ...(body.conversation_id !== undefined
      ? { conversation_id: body.conversation_id }
      : {}),
    ...(pdfUploads ? { pdf_uploads: pdfUploads } : {}),
    ...(videoUploads ? { video_uploads: videoUploads } : {}),
    // Option B: only a mixed turn sends it, so every other request keeps its
    // exact key set. `dataset` itself stays here in the proxy.
    ...(datasetUploads ? { dataset_uploads: datasetUploads } : {}),
    ...(body.mode !== undefined ? { mode: body.mode } : {}),
    ...(body.sf_live !== undefined ? { sf_live: body.sf_live } : {}),
    ...(body.model !== undefined ? { model: body.model } : {}),
    ...(body.effort !== undefined ? { effort: body.effort } : {}),
    // ALT-MODEL §3.2: only when the browser chose a model other than the
    // default, so every other request keeps its exact key set and an older
    // orchestrator never sees a field it does not know.
    ...(publicId(body.answer_model) ? { answer_model: body.answer_model } : {}),
    ...(publicId(body.reasoning_effort)
      ? { reasoning_effort: body.reasoning_effort }
      : {}),
    ...(body.agent !== undefined ? { agent: body.agent } : {}),
    // V8: forward the PDF + filename when present.
    ...(pdf ? { pdf, pdf_filename: body.pdf_filename } : {}),
    // Phase 1: forward web-search mode when set.
    ...(body.web_search !== undefined ? { web_search: body.web_search } : {}),
    ...(body.deep_research !== undefined
      ? { deep_research: body.deep_research }
      : {}),
    // Salesforce Intelligence Mode: forwarded untouched when present.
    ...(body.clarification ? { clarification: body.clarification } : {}),
    // Only when the browser minted one, so a client that predates intents
    // keeps producing byte-identical requests and the server mints its own.
    ...(body.intent_id ? { intent_id: body.intent_id } : {}),
    // Only when the browser announced one (a regenerate, an edit, a send in a
    // branched conversation), so an ordinary send stays byte-identical.
    ...(answerBranch ? { answer_branch: answerBranch } : {}),
    // AS3: only a well-formed id, so an ordinary send stays byte-identical
    // and a malformed one never reaches the orchestrator's 422.
    ...(typeof body.artifact_id === 'string' && ARTIFACT_ID_RE.test(body.artifact_id)
      ? { artifact_id: body.artifact_id }
      : {}),
  };
}
