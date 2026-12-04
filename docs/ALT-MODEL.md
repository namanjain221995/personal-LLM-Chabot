# A second answer model: `techsara4-35b` beside `techsara-35b`

Owner request, 2026-12-04. A person in the chat application and a caller of the
developer API can choose which model answers. This file is the contract the
chat backend, the public API and the frontend are built against.

## 1. The two models

| | first model | second model |
|---|---|---|
| public id (chat picker and `/v1`) | `techsara-35b` | `techsara4-35b` (`settings.alt_main_public_id`) |
| label in the picker | `settings.main_label` ("TechSara 3.6") | `settings.alt_main_label` ("TechSara 4") |
| engine | `OPENAI_BASE_URL` / `MAIN_MODEL` | `ALT_MAIN_BASE_URL` / `ALT_MAIN_MODEL` |
| context | the main model's (1,000,000) | `ALT_MAIN_CONTEXT_TOKENS` (262,144) |
| output ceiling | the main model's | `ALT_MAIN_MAX_OUTPUT_TOKENS` (32,768) |
| thinking | on or off | a level: `off`, `low`, `high`, `xhigh` |
| vision, tool calling, JSON mode | yes | yes |

The second model exists only when `ALT_MAIN_BASE_URL` and `ALT_MAIN_MODEL` are
both set (`llm.alt_main_configured()`). When it is not configured nothing in
this file is visible anywhere: no picker entry, no `/v1` model, and a request
naming it is refused. The internal checkpoint name is never shown to a person
or returned by the API.

Default everywhere: `techsara-35b`. A request that names no model behaves
exactly as before this feature.

## 2. The one switch (done, `orchestrator/app/llm.py`)

```python
llm.alt_main_configured() -> bool
llm.ALT_REASONING_EFFORTS == ("off", "low", "high", "xhigh")
llm.normalize_alt_effort(level) -> str          # "none" -> "off"; unknown -> "off"
with llm.use_alt_main(level): ...               # or set_alt_main(level) / reset_alt_main(token)
llm.alt_main_active() -> bool
llm.alt_reasoning_effort() -> Optional[str]
llm.alt_main_capabilities() -> ModelCapabilities
```

Inside `use_alt_main`, `resolve_model_choice`, `capabilities_for_model_choice`,
`assert_answer_engine` and `reasoning_extra_body` target the second engine. It
is a ContextVar: it follows the request into tasks it starts and into
`asyncio.to_thread`, and must be set INSIDE the task that makes the calls when
that task is created before the choice is known.

The second engine is not the "primary" for the breaker, the admission lanes,
the continuity layer or the engine controller (`llm._is_primary` is false for
it). A call to it is a plain OpenAI call with the client's own timeouts.

Verified live 2026-12-04 through `llm.stream_chat_events`: `off` → 0 reasoning
characters, `low` → 4, `high` → 47, `xhigh` → 163 on the same question; a call
made with `effort="fast"` reasons at no level.

## 3. Chat application

### 3.1 `GET /chat/models` (signed-in)

```json
{"default": "techsara-35b",
 "models": [
  {"id": "techsara-35b", "label": "TechSara 3.6", "description": "Fastest. 1M context.",
   "default_effort": "fast",
   "efforts": [
     {"id": "fast",  "label": "Instant",  "description": "Answers right away"},
     {"id": "think", "label": "Thinking", "description": "Thinks before answering"},
     {"id": "max",   "label": "Max",      "description": "Longest thinking, checks its work"}]},
  {"id": "techsara4-35b", "label": "TechSara 4", "description": "Newest model. Adjustable thinking.",
   "default_effort": "off",
   "efforts": [
     {"id": "off",   "label": "Instant",    "description": "Answers right away"},
     {"id": "low",   "label": "Low",        "description": "A little thinking"},
     {"id": "high",  "label": "High",       "description": "For most tasks"},
     {"id": "xhigh", "label": "Extra high", "description": "For hard problems"}]}]}
```

The first model's `efforts` are whatever the composer offers today, with the
ids it sends today; "Instant" is the label of the no-thinking level on BOTH
models (owner). The second model is listed only when configured.

### 3.2 `POST /chat`

Two new optional fields; a body without them is today's request.

| field | type | rule |
|---|---|---|
| `answer_model` | string | `techsara-35b` (default) or the second model's public id. Any other value, or the second id when it is not configured: 422. |
| `reasoning_effort` | string | Only with the second model: `off` (default), `low`, `high`, `xhigh`. Sent with the first model: ignored (the first model's level is `effort`, as today). |

With the second model the existing `effort` field is derived by the SERVER and
whatever the client sent is ignored: `off` → `fast`; `low`, `high`, `xhigh` →
`think`. `max` is never derived: the Max loop is the first model's feature.

For a turn on the second model, every call that writes text a person reads
(the streamed answer, and an engine's own answer-writing calls) is made by the
second model. Helper calls that never reach the person (routing, classifiers,
query rewriting, titles, memory facts) may stay where they are — EXCEPT on the
Salesforce path (owner, 2026-12-04): there the whole path runs on the second
model, not only the final answer — the route/plan decisions made for the
Salesforce turn (the sf_intel planner and its tool calls or guided JSON, the
main-model fallback of the route classifier), the SQL and SOQL writing, result
summarising and the answer. Only the sidecars (the router classifier on the 8B,
titles, memory facts, freshness, embeddings) stay where they are.

As built: `llm.chat_completion`, `chat_completion_with_reasoning`,
`stream_chat_completion`, `chat_with_tools` and `json_completion` resolve
their engine, capabilities and thinking switch through the same functions as
`stream_chat_events`, so every main-model call a turn makes (helpers
included) goes to the second engine when the turn chose it. The Salesforce
bridge is the exception it cannot reach: the sf_assistant service and the SFK
pipeline call their own, separately configured engine (the first model's). An
answer from either on a second-model turn is labelled `answer_model:
techsara-35b`, with a status line saying the feature does not run on the
second model yet.

The assistant message's stored `meta` carries `answer_model` (the public id)
and, for the second model, `reasoning_effort`, so a reload shows which model
answered. A feature that cannot run on the second model in this release (list
them in the PR) answers on it anyway where that is honest, or says plainly
that it needs the first model. It never silently answers from the first model
while the picker shows the second.

The 262,144-token window is the engine's: history sizing must read the window
of the engine that will answer, not the main model's.

## 4. Developer API (`/v1`)

* `GET /v1/models` lists `techsara4-35b` when configured: `kind: chat`,
  `capabilities.tools`, `vision`, `streaming`, `background` true, both
  generating endpoints, `context_window` 262,144, `max_output_tokens` 32,768.
  A new `reasoning_efforts` array on every chat model object: `["off"]` for
  models that do not think on this API, `["off","low","high","xhigh"]` for
  the second model.
* New request field, both dialects, optional:
  * Responses: `reasoning: {"effort": <level>}`
  * Chat Completions: `reasoning_effort: <level>`
  * `<level>`: `off` or `none` (the same), `low`, `high`, `xhigh`. Default
    `off` on every model: `/v1` answers without thinking unless asked.
  * A level the chosen model does not list is `400` naming the field
    (`reasoning.effort` / `reasoning_effort`). `techsara-35b` takes `off` /
    `none` only in this release.
* Thinking text is never returned; its tokens are in `usage.output_tokens`.
* Tools (§8.8 of the developer contract: functions and the three server
  tools), JSON mode, images, streaming, background and `store` work on
  `techsara4-35b` as on `techsara-35b`.
* The second model has its own capacity gate (`ALT_MAIN_MAX_CONCURRENT`, 4) and
  is not covered by the main engine's liveness guard or continuity: a run cut
  mid-answer fails with the retry-safe `model_unavailable`.
* Engine key: `alt`. Generation goes through `llm.stream_chat_events` inside
  `llm.use_alt_main(level)`, set in the producer task, so tools and JSON mode
  share the main model's code path.

## 5. Composer (frontend)

* A model control and a thinking-effort control in the composer, driven
  entirely by `GET /chat/models` (no model id, label or level hard-coded in
  the client). With one model in the list the model control is not rendered
  and the composer looks as it does today.
* The effort options are the chosen model's; switching model keeps "Instant"
  when the current level is the no-thinking one, otherwise selects the new
  model's `default_effort`.
* Both choices persist per browser (the same way the effort choice persists
  today) and are sent on every `POST /chat` as §3.2.
* An answer shows which model wrote it (from `meta.answer_model`), quietly.
* Our own design in the app's existing visual language; animated open/close
  and selection, `prefers-reduced-motion` respected, keyboard operable
  (arrow keys, Enter, Escape), labelled for screen readers, usable at 375 px.

## 6. Operations

The second engine is started outside the launcher today (containers
`qwen4-test-head` / `qwen4-test-worker`, API on the Docker bridge gateway
`http://172.17.0.1:8010/v1`, served name `Qwen/Qwen4-35B-A3B-FP8`). `.env` on
the box carries `ALT_MAIN_BASE_URL` and `ALT_MAIN_MODEL`; removing them turns
the whole feature off at the next orchestrator restart.
