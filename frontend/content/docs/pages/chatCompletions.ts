import type { DocPage } from '../types';
import {
  API_BASE_URL,
  MODEL_ID,
  EXAMPLE_STATUS,
  OCR_MODEL_ID,
  SECOND_MODEL_ID,
  VISION_MODEL_ID,
} from '../samples';
import { NO_TIMEOUT_LIVE } from './longOutput';

// 2026-09-13, no-timeout design (revision 2): `store` is accepted, a stream
// shows its waits as `: queued` comments, a synchronous failure after the
// early 200 is `choices: []` with an error, and a retry with the same key
// replays the stream. Built in either state from NO_TIMEOUT_LIVE.
//
// 2026-12-04 (CONTRACT §8.2, §8.9): `reasoning_effort`, and the second answer
// model on the deployments that run it. The accepted-fields table must list
// exactly router.py's _CHAT_FIELDS (tests/docs-site.test.tsx).

const INTRO = `
~~~http
POST /v1/chat/completions
~~~

Requires the \`responses.write\` scope. Same engine, same limits, same error
envelope, same idempotency rules as [\`/v1/responses\`](/docs/responses).
`;
const S_WHY_IT_EXISTS = `
## Why it exists

\`/v1/chat/completions\` accepts the widely used chat-completions request
shape — a \`model\`, a \`messages\` array of \`{role, content}\` turns, and the
usual streaming and sampling switches — because a great many client libraries
and internal tools already speak it. Pointing one of them at this platform
should be a base URL and a key, not a rewrite.

We are compatible with the *shape*. We are not a re-implementation of anyone
else's product, and this documentation is our own: where behaviour differs it
is written down here, in plain words, rather than left for you to discover.

**Build new work against [the Responses API](/docs/responses).** It is the
surface this platform develops; compatibility is for code you already have.
`;
const S_THE_FIELDS_THIS_ENDPOINT_ACCEPTS = `
## The fields this endpoint accepts

| Field | Notes |
| --- | --- |
| \`model\` | Required. \`${MODEL_ID}\`, \`${VISION_MODEL_ID}\` or \`${OCR_MODEL_ID}\`. |
| \`messages\` | Required. \`{role, content}\` turns; \`role\` is \`system\`, \`user\` or \`assistant\` and \`content\` is a string — or, on a \`user\` turn, a list of \`text\` and \`image_url\` parts (see [images](/docs/images)). |
| \`stream\` | Optional. See below. |
| \`store\` | Optional, default \`true\`. \`false\` keeps nothing while the request runs: it is then cancelled when its client disconnects, and a restart of the service ends it. |
| \`max_tokens\` | Optional. The older spelling of \`max_output_tokens\`, and mapped to it — up to the model's ceiling, clamped to what the prompt leaves in the window. |
| \`max_completion_tokens\` | Optional. The newer spelling of the same thing. Send one or the other; both at once is a \`400\`. |
| \`temperature\` | Optional, \`0.0\`–\`2.0\`. |
| \`stream_options\` | Optional, and only \`{"include_usage": true}\`. |

That is the complete list. **Any other field is a \`400\`** —
\`"Unsupported field: top_p."\`, with the field in \`param\`. The same goes
for an unknown key inside \`stream_options\`.

There is no \`background\` here: background work is a
[Responses](/docs/background) feature, and this endpoint has no shape to
express it.
`;
const S_WHAT_IS_DIFFERENT_AND_WILL_BE_DIFFERENT = `
## What is different, and will be different

* **Unsupported parameters are rejected, not ignored.** The rule holds
  everywhere on \`/v1\`: if this platform cannot honour a field, you get a
  \`400\` naming it. Porting a client usually means deleting a few fields.
* **The model list is ours.** \`${MODEL_ID}\`, \`${VISION_MODEL_ID}\` and
  \`${OCR_MODEL_ID}\` generate here — and \`${SECOND_MODEL_ID}\` on the
  deployments that run it; a model your key may not use is \`404\`,
  never \`403\`. Embeddings, reranking and transcription have their own
  endpoints — see the [model reference](/docs/models).
* **Images are \`data:\` URLs.** An \`image_url\` part must carry the image
  itself; a link to an image is refused, never fetched. Audio parts are not
  accepted.
* **The applied ceiling is reported.** The \`chat.completion\` object, and the
  streamed chunk that carries \`finish_reason\`, add a top-level
  \`max_output_tokens\`: the output ceiling applied after clamping.
  \`finish_reason\` is \`length\` when the answer reached it.
* **Thinking is off unless you ask.** \`reasoning_effort\` takes a level only
  on a model that lists it in \`reasoning_efforts\` — on the deployments that
  run it, \`${SECOND_MODEL_ID}\`; everywhere else \`off\` alone. The thinking
  text is never returned, and its tokens are in \`completion_tokens\`. See
  [thinking levels](/docs/responses#thinking-levels).
* **Tools on \`${MODEL_ID}\` and \`${SECOND_MODEL_ID}\` only.** Your own functions come back as
  \`tool_calls\` with \`finish_reason: "tool_calls"\`; \`web_search\`,
  \`web_fetch\` and \`deep_research\` are run by the server, which returns the
  answer. The legacy \`functions\` and \`function_call\` fields are refused.
  See [tool calling](/docs/tools).
* **Errors are TechSara's envelope.** \`code\`, \`type\`, \`param\`,
  \`request_id\` — see [errors](/docs/errors).
`;
const S_A_REQUEST = `
## A request

~~~bash
export TECHSARA_API_KEY="tsk_live_…"   # your key, from the console

curl ${API_BASE_URL}/chat/completions \\
  -H "Authorization: Bearer $TECHSARA_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL_ID}",
    "messages": [
      {"role": "system", "content": "You are a concise technical writer."},
      {"role": "user", "content": "Summarise our uptime policy."}
    ]
  }'
~~~
`;
const S_THE_RESPONSE = `
## The response

~~~json
{
  "id": "chatcmpl_…",
  "object": "chat.completion",
  "created": 1789200000,
  "model": "${MODEL_ID}",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "…" },
      "finish_reason": "stop"
    }
  ],
  "max_output_tokens": 8192,
  "usage": { "prompt_tokens": 37, "completion_tokens": 112, "total_tokens": 149 }
}
~~~

\`usage\` keeps the older \`prompt_tokens\` / \`completion_tokens\` names
here, because that is what a client of this shape reads. It is still
\`null\` — never \`0\` — when the engine reported no counts.
`;
const S_STREAMING = `
## Streaming

Set \`"stream": true\`. This endpoint uses the chat-completions streaming
dialect, which is **not** the Responses event grammar:

* chunks are anonymous \`data:\` lines with no \`event:\` name and no
  sequence number, each one an object whose \`object\` is
  \`chat.completion.chunk\`;
* the first chunk's delta announces the assistant role;
* a chunk carrying \`finish_reason\` says why generation ended — \`stop\`,
  \`length\` when the answer hit its token ceiling, or \`tool_calls\` when the
  model called your functions — and carries the applied \`max_output_tokens\`;
  the calls themselves arrive whole, in one chunk's \`delta.tool_calls\`, just
  before it;
* the stream ends with the literal line \`data: [DONE]\`;
* with \`"stream_options": {"include_usage": true}\`, exactly one extra chunk
  goes out before \`[DONE]\`, with an empty \`choices\` array and the usage
  totals. Without that option there is no such chunk — several clients crash
  on a choice-less chunk they did not ask for.

~~~text
data: {"id":"…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Ret"},"finish_reason":null}],"usage":null}

data: {"id":"…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"rieval"},"finish_reason":null}],"usage":null}

data: {"id":"…","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"max_output_tokens":8192,"usage":null}

data: [DONE]
~~~

If generation fails after the stream has started, one chunk with an empty
\`choices\` array carries the failure in an \`error\` object — the same
\`code\` the HTTP envelope would have used — and \`data: [DONE]\` still
follows, because a client reading this dialect waits for it:

~~~text
data: {"id":"…","object":"chat.completion.chunk","choices":[],"usage":null,"error":{"message":"The model is not available at the moment.","type":"service_unavailable_error","code":"model_unavailable","param":null}}

data: [DONE]
~~~

A heartbeat comment (\`: ping\`) goes out at least every 15 seconds while the
model is quiet — for the whole of a long answer, hours if need be — so an idle
proxy does not close the connection. Every conforming SSE parser drops comments;
if you wrote your own, drop them too.
`;
const S_IDEMPOTENCY = `
## Idempotency

\`Idempotency-Key\` works here exactly as it does on \`/v1/responses\`. See
[idempotency](/docs/idempotency).
`;
const S_MIGRATING = `
## Migrating

[Migration and compatibility](/docs/migration) is the page-by-page version of
this list, including what to change in an OpenAI-shaped client and what to
expect the first time it refuses a parameter.
`;

// ------------------------------------------------ after the no-timeout release --

const LATER_THE_FIELDS_THIS_ENDPOINT_ACCEPTS = `
## The fields this endpoint accepts

| Field | Notes |
| --- | --- |
| \`model\` | Required. \`${MODEL_ID}\`, \`${VISION_MODEL_ID}\` or \`${OCR_MODEL_ID}\` — or \`${SECOND_MODEL_ID}\`, on the deployments that run it. |
| \`messages\` | Required. \`{role, content}\` turns; \`role\` is \`system\`, \`user\` or \`assistant\` and \`content\` is a string — or, on a \`user\` turn, a list of \`text\` and \`image_url\` parts (see [images](/docs/images)). |
| \`stream\` | Optional. See below. |
| \`store\` | Optional, default \`true\`. \`false\` keeps nothing while the request runs: it is then cancelled when its client disconnects, and a restart of the service ends it. |
| \`max_tokens\` | Optional. The older spelling of \`max_output_tokens\`, and mapped to it — up to the model's ceiling, clamped to what the prompt leaves in the window. |
| \`max_completion_tokens\` | Optional. The newer spelling of the same thing. Send one or the other; both at once is a \`400\`. |
| \`temperature\` | Optional, \`0.0\`–\`2.0\`. |
| \`stream_options\` | Optional, and only \`{"include_usage": true}\`. |
| \`response_format\` | Optional. JSON mode, \`${MODEL_ID}\` and \`${SECOND_MODEL_ID}\` only: \`{"type": "json_object"}\` or \`{"type": "json_schema", "json_schema": {…}}\`. \`{"type": "text"}\` is the default. See [JSON mode](#json-mode). |
| \`reasoning_effort\` | Optional. The thinking level: \`off\` (the default; \`none\` is the same), \`low\`, \`high\` or \`xhigh\` — only a level the model lists in its \`reasoning_efforts\`. Any other is a \`400\` naming \`reasoning_effort\`, never a quiet downgrade; \`${MODEL_ID}\` takes \`off\` or \`none\` alone. The thinking is not returned; its tokens are in \`completion_tokens\`, and \`max_tokens\` bounds thinking and answer together. See [thinking levels](/docs/responses#thinking-levels). |
| \`chat_template_kwargs\` | Optional, and only \`{"enable_thinking": false}\` — which is how this API runs unless \`reasoning_effort\` asks for thinking. \`true\`, or any other key, is a \`400\`, and so is \`false\` beside a \`reasoning_effort\` other than \`off\` or \`none\` (naming \`reasoning_effort\`). |
| \`tools\` | Optional. \`${MODEL_ID}\` and \`${SECOND_MODEL_ID}\` only: \`{"type": "function", "function": {"name", "description", "parameters", "strict"}}\` for your own functions, and \`{"type": "web_search"}\`, \`{"type": "web_fetch"}\` or \`{"type": "deep_research"}\` for tools the server runs. Not together with \`response_format\`. See [tool calling](/docs/tools). |
| \`tool_choice\` | Optional, with \`tools\`: \`"auto"\` (the default), \`"none"\`, \`"required"\`, \`{"type": "function", "function": {"name": "…"}}\` or \`{"type": "web_search"}\`. |
| \`parallel_tool_calls\` | Optional boolean, with \`tools\`. Passed to the model as sent. |

That is the complete list. **Any other field is a \`400\`** —
\`"Unsupported field: top_p."\`, with the field in \`param\`. The same goes
for an unknown key inside \`stream_options\`, \`response_format\` or
\`chat_template_kwargs\`.

\`reasoning_effort\` is the one field here that asks for thinking, and it
works on \`${SECOND_MODEL_ID}\` — a model that exists only on the deployments
that run it. Read \`reasoning_efforts\` on [\`GET /v1/models\`](/docs/models)
before you send a level: \`"reasoning_effort": "high"\` to a model that lists
only \`off\` is a \`400\`.

With \`tools\`, a \`messages\` list may also hold the assistant turn that made
the calls — its \`tool_calls\` as received, \`content\` text or \`null\` — and a
\`{"role": "tool", "tool_call_id", "content"}\` turn per call with your result.
A completion that ends in calls has \`finish_reason\` \`tool_calls\`.

There is no \`background\` here: background work is a
[Responses](/docs/background) feature, and this endpoint has no shape to
express it.
`;
const LATER_JSON_MODE = `
## JSON mode

With \`response_format\`, the engine **constrains decoding**: the answer is
valid JSON, not prose that usually parses. Only \`${MODEL_ID}\` and
\`${SECOND_MODEL_ID}\` take it; on any other model the request is a \`400\`
naming \`response_format\`, never an unconstrained answer.

* \`{"type": "json_object"}\` — any JSON object. Say in the prompt what it
  should contain.
* \`{"type": "json_schema", "json_schema": {"name": "…", "schema": {…},
  "strict": true}}\` — JSON that matches \`schema\`. \`name\` is 1–64 letters,
  digits, \`_\` or \`-\`; the schema is at most 64 KiB; \`description\` is
  optional.

~~~bash
curl ${API_BASE_URL}/chat/completions \\
  -H "Authorization: Bearer $TECHSARA_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL_ID}",
    "messages": [{"role": "user", "content": "Name one city and its country."}],
    "response_format": {
      "type": "json_schema",
      "json_schema": {
        "name": "place",
        "strict": true,
        "schema": {
          "type": "object",
          "properties": {"city": {"type": "string"}, "country": {"type": "string"}},
          "required": ["city", "country"]
        }
      }
    }
  }'
~~~

The answer is still text in \`choices[0].message.content\`: parse it. A
\`finish_reason\` of \`length\` means the output limit cut the document short,
so it will not parse — raise \`max_tokens\`. A JSON-mode request that is
interrupted (a restart, an engine recovery) is not resumed mid-document: it
fails with the retry-safe \`model_unavailable\`, and a retry starts it again.
On [the Responses API](/docs/responses) the same switch is
\`text.format\`.
`;
const LATER_THE_RESPONSE = `
## The response

~~~json
{
  "id": "chatcmpl_…",
  "object": "chat.completion",
  "created": 1789200000,
  "model": "${MODEL_ID}",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "…" },
      "finish_reason": "stop"
    }
  ],
  "max_output_tokens": 8192,
  "usage": { "prompt_tokens": 37, "completion_tokens": 112, "total_tokens": 149 }
}
~~~

\`usage\` keeps the older \`prompt_tokens\` / \`completion_tokens\` names
here, because that is what a client of this shape reads. It is still
\`null\` — never \`0\` — when the engine reported no counts.

A request that runs longer than 15 seconds gets its \`200\` early, followed by
spaces and then this object — and if it fails after that \`200\`, the object has
\`"choices": []\` and an \`error\` carrying the code. Check \`choices\` before you
read the answer. See [long synchronous calls](/docs/timeouts#long-synchronous-calls).
`;
const LATER_IDEMPOTENCY = `
## Idempotency

\`Idempotency-Key\` works here as it does on \`/v1/responses\`. A retry with the
same key and body joins the request: a synchronous retry receives the same
completion, and a streamed retry **replays the stream from its first chunk**,
with the same completion id, and then continues live to \`[DONE]\`. That is how
a broken Chat Completions stream is resumed — there is no response id to resume
from. See [idempotency](/docs/idempotency) and
[timeouts](/docs/timeouts#resuming-a-stream).

While the request waits for its engine, the stream carries \`: queued\` comments
instead of chunks; like \`: ping\`, every conforming SSE parser drops them.
`;

/** The page before (`noTimeout: false`) or after the no-timeout release. */
export function chatCompletionsPage({ noTimeout }: { noTimeout: boolean }): DocPage {
  const sections = noTimeout
    ? [INTRO, S_WHY_IT_EXISTS, LATER_THE_FIELDS_THIS_ENDPOINT_ACCEPTS, S_WHAT_IS_DIFFERENT_AND_WILL_BE_DIFFERENT, S_A_REQUEST, LATER_THE_RESPONSE, LATER_JSON_MODE, S_STREAMING, LATER_IDEMPOTENCY, S_MIGRATING]
    : [INTRO, S_WHY_IT_EXISTS, S_THE_FIELDS_THIS_ENDPOINT_ACCEPTS, S_WHAT_IS_DIFFERENT_AND_WILL_BE_DIFFERENT, S_A_REQUEST, S_THE_RESPONSE, S_STREAMING, S_IDEMPOTENCY, S_MIGRATING];
  return {
    slug: 'chat-completions',
    title: 'Chat Completions compatibility',
    summary:
      'A deliberately compatible endpoint so an existing client can point at ' +
      'this platform with a base-URL change.',
    section: 'API reference',
    examples: EXAMPLE_STATUS,
    body: sections
      .map((section) => section.trim())
      .filter((section) => section !== '')
      .join('\n\n'),
  };
}

export const chatCompletions: DocPage = chatCompletionsPage({ noTimeout: NO_TIMEOUT_LIVE });
