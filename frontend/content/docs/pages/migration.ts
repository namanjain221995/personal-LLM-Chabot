import type { DocPage } from '../types';
import { API_BASE_URL, MODEL_ID, EXAMPLE_STATUS, SECOND_MODEL_ID } from '../samples';

export const migration: DocPage = {
  slug: 'migration',
  title: 'Migration and compatibility',
  summary:
    'Porting an existing OpenAI-shaped client, and what this platform ' +
    'promises about changing under you.',
  section: 'Reference',
  examples: EXAMPLE_STATUS,
  body: `
## Porting an existing client

\`POST /v1/chat/completions\` accepts the widely used chat-completions
request shape, so an existing client usually needs three changes:

1. **Base URL** → \`${API_BASE_URL}\`
2. **API key** → a TechSara key (\`tsk_live_…\` or \`tsk_test_…\`)
3. **Model** → \`${MODEL_ID}\`

Then run it and read the \`400\`s. They are the list of things to remove.

## The differences, in one table

| What you may be doing | Here |
| --- | --- |
| Sending \`top_p\`, \`n\`, \`seed\`, \`logit_bias\`, \`presence_penalty\`… | Rejected with \`400\` and the field in \`param\`. Remove them. |
| Sending \`tools\`, \`tool_choice\`, \`parallel_tool_calls\` | Accepted on \`${MODEL_ID}\`, and on \`${SECOND_MODEL_ID}\` where the deployment runs it: function tools come back as \`tool_calls\` for you to run, and \`web_search\`, \`web_fetch\` and \`deep_research\` are run by the server. Not with \`response_format\`. See [tool calling](/docs/tools). |
| Sending the legacy \`functions\` / \`function_call\` | Rejected. Use \`tools\`. |
| Sending \`reasoning_effort\` | Accepted: \`off\` (the default) or \`none\`, \`low\`, \`high\`, \`xhigh\` — but only a level the model lists in \`reasoning_efforts\`. Only \`${SECOND_MODEL_ID}\`, on the deployments that run it, lists more than \`off\`; \`"reasoning_effort": "high"\` to \`${MODEL_ID}\` is a \`400\`, never a quiet downgrade. See [thinking levels](/docs/responses#thinking-levels). |
| Expecting the thinking text back | It is never returned. Its tokens are in \`completion_tokens\`, and \`max_tokens\` bounds thinking and answer together. |
| Sending image parts in \`content\` | Accepted on the vision models as \`data:\` URLs only; an image *link* is rejected. See [images](/docs/images). |
| Sending audio parts in \`content\` | Rejected. Use [\`/v1/audio/transcriptions\`](/docs/audio-transcriptions). |
| Expecting several models | Six, with TechSara ids, and a seventh, \`${SECOND_MODEL_ID}\`, on the deployments that run it — see the [model reference](/docs/models); a model your key may not use, or this deployment does not run, is \`404\`. |
| Sending \`max_completion_tokens\` | Accepted, as an alias of \`max_tokens\`; both at once is a \`400\`. |
| Expecting \`usage\` to be \`0\` when unmeasured | It is \`null\`. Never treat \`null\` as zero. |
| Relying on assistants, threads or files | None of those exist on this platform. [Embeddings](/docs/embeddings) do. |
| Expecting \`dimensions\` on embeddings | Rejected; vectors always have 1,024 dimensions. |
| Expecting \`srt\`, \`vtt\`, \`prompt\` or \`temperature\` on transcriptions | Rejected; \`json\`, \`text\` and \`verbose_json\` only. |
| Parsing a vendor-specific error body | The envelope is \`{"error": {message, type, code, param, request_id}}\`. See [errors](/docs/errors). |

Everything else — \`messages\`, \`stream\`, \`temperature\`, the
\`chat.completion.chunk\` streaming frames and the final \`data: [DONE]\` —
works the way the shape says it does. See
[Chat Completions compatibility](/docs/chat-completions).

## Why we reject instead of ignore

It is the rule the whole API is built on: a parameter this platform cannot
honour is refused, never silently dropped. Porting is therefore noisier here
than you may be used to, and the noise is the feature — you finish the port
knowing exactly which knobs are live, instead of shipping a client that
believes it is setting \`top_p\`.

## Moving to the Responses API

Build new work against [the Responses API](/docs/responses); compatibility is
for code you already have. The move is small:

| Chat Completions | Responses |
| --- | --- |
| \`messages: [{role, content}]\` | \`input\`: the same list, or a plain string for one user turn |
| a system message | \`instructions\`, which becomes the first system message |
| \`max_tokens\` or \`max_completion_tokens\` | \`max_output_tokens\` |
| \`choices[0].message.content\` | \`output[0].content[0].text\` |
| \`{"type": "function", "function": {…}}\` in \`tools\` | \`{"type": "function", "name", "description", "parameters"}\` — the same fields, not nested |
| \`message.tool_calls\`, then \`tool\` messages | \`function_call\` output items, sent back with \`function_call_output\` items in \`input\` |
| \`reasoning_effort\` | \`reasoning: {"effort": …}\` |
| \`data:\` chunks, then \`[DONE]\` | named lifecycle events, ending at \`response.completed\` |
| — | \`background: true\`, with a webhook when it finishes |

The Responses shape is where background work, the numbered event stream and
anything this platform adds later will live.

## What we promise about change

* **The version is in the path.** \`/v1\` is the contract you are coding
  against.
* **Additive changes can happen inside \`/v1\`** — a new optional field, a new
  event name, a new model id, a new endpoint (2026-09-13 added three endpoints,
  five model ids and two response fields this way; 2026-12-04 a model id that
  only some deployments run, a field on every model object and one request
  field per generating endpoint). Write clients that ignore fields and events they
  do not recognise, and none of those will reach you.
* **Behaviour is defined in one place.** Every route, field, error code and
  event on this surface comes from the developer-platform contract in this
  repository; changing behaviour means changing that document first, in a
  reviewed diff. There is no configuration switch that quietly changes what
  \`/v1\` does.
* **The schema is machine-readable.** \`GET /v1/openapi.json\` describes the
  public surface and nothing else. Generate from it; diff it between releases.
* **Removals are announced** in the [changelog](/docs/changelog).

## A porting checklist

1. Point a **test** key at a test project.
2. Send your existing request. Collect the \`400\`s and delete those fields.
3. Replace your error handling with the [error codes](/docs/errors), and keep
   \`request_id\`.
4. Add an [\`Idempotency-Key\`](/docs/idempotency) to anything you retry.
5. Drop any code that waits on \`RateLimit\` headers or a \`429\` quota:
   the API sends neither — see [rate limits](/docs/rate-limits). Keep the
   backoff on \`503\`.
6. Move long work to [background responses](/docs/background) before you meet
   your first proxy timeout, not after.
`.trim(),
};
