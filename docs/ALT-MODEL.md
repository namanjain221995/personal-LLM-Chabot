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

### 6.1 What runs

The second engine is a vLLM tensor-parallel pair across both Sparks, exactly
like the main model: rank 0 on the head (spark-0e68), rank 1 on the worker
(spark-476e). Since 2026-12-05 it is defined in git and started by one script:

| | head | worker |
|---|---|---|
| Compose file | `compose/compose.qwen4.yaml` (profile `head`) | the same file, copied to `~/.techsara-cluster/` (profile `worker`) |
| Compose project | `sf-local-ai-qwen4` | `sf-local-ai-qwen4-worker` |
| container | `sf-local-ai-qwen4-qwen4-head-1` | `sf-local-ai-qwen4-worker-qwen4-worker-1` |
| role | the scheduler and the only API server | headless rank, no API |

* The API listens on the head's rail-A address, `http://10.100.184.1:8010/v1`,
  served name `Qwen/Qwen4-35B-A3B-FP8`. The orchestrator reaches it through
  `.env` `ALT_MAIN_BASE_URL=http://10.100.184.1:8010/v1` and
  `ALT_MAIN_MODEL=Qwen/Qwen4-35B-A3B-FP8`. It is not on the Docker bridge
  gateway (`172.17.0.1`), whatever older notes say.
* The two ranks meet on `10.100.184.1:29502`. The main pair uses 8000 and
  29501, and `scripts/qwen4.sh` refuses to start on either of those.
* The image is `vllm/vllm-openai:qwen4`, pinned by its registry digest
  `sha256:63a160da...`, which both nodes hold. The weights are
  `<model cache>/repos/Qwen--Qwen4-35B-A3B-FP8--4d35041fcd01` on each node.
* The compiled-kernel caches are the Docker volumes `qwen4test-kernel-cache`
  and `qwen4test-fi-cache` on each node. They kept the names the hand-run pair
  gave them, because a new name would mean compiling every kernel again on
  the first start.
* Both ranks have `oom_score_adj: 800`, so the kernel kills this pair before
  the main model when memory runs out (OPERATIONS.md section 14).
* The head's packet filter already accepts 8010 from rail A and the Docker
  bridges only (`scripts/host-guard.sh`), the same rule as the main model's
  8000. The engine has no login of its own.
* It uses no head memory beyond what the hand-run pair used: the flags,
  memory settings and KV budget are the same, and
  `launcher/tests/test_qwen4_engine.py` pins the rendered command line to the
  one those containers ran.

### 6.2 Day to day

Run these from the deploy root on the head. The script reads the addresses,
the worker's ssh target and the model caches from the launcher's `.env` and
`.runtime/generated.env`, like every cluster script.

```bash
scripts/qwen4.sh status   # both ranks' containers, /health, /v1/models, and whether .env points here
scripts/qwen4.sh probe    # one real completion: the only proof the pair can generate
scripts/qwen4.sh logs     # follow the head rank's log; `logs worker` for rank 1
scripts/qwen4.sh up       # checks both nodes, starts rank 1, then rank 0, waits, then probes
scripts/qwen4.sh down     # removes both ranks, head first; image, weights and kernel caches stay
```

`up` checks before it starts anything. It refuses, and says which node and
what is missing, when the image or the weights are not on either node, or
when the old hand-run containers are still running. A missing kernel-cache
volume is created empty, with a warning that the start will be slow. A load
takes about 6 minutes with warm kernel caches; `up` waits up to 20.

Running `up` against a pair that is already up changes nothing unless a
rank's definition changed. The two ranks are never renewed one at a time: a
new rank 1 cannot join a head that is already running, so when `up`
recreates the worker rank it recreates the head rank too, and when only the
head rank is recreated it restarts the running worker rank to meet it.

The script never writes `.env`, and it never touches the main model, the
router, speech, OCR or any other Compose project. Every Compose call it makes
names this pair's own project, file and profile, and the tests check that.
Starting or stopping this pair does not restart the orchestrator. While the
pair is loading, requests for `techsara4-35b` fail with the retry-safe
`model_unavailable` (section 4), and the main model is not affected.

To turn the feature off, remove `ALT_MAIN_BASE_URL` and `ALT_MAIN_MODEL` from
`.env` and restart the orchestrator; then `scripts/qwen4.sh down` frees the
memory on both nodes.

### 6.3 Moving from the hand-run pair (once)

Until 2026-12-05 the pair ran as two hand-typed `docker run` containers,
`qwen4-test-head` and `qwen4-test-worker`, with restart policy "no". To move
to the Compose pair, remove those two (their named volumes stay) and start
the new one:

```bash
docker stop -t 120 qwen4-test-head && docker rm qwen4-test-head
ssh techsphere@10.100.184.2 'docker stop -t 120 qwen4-test-worker && docker rm qwen4-test-worker'
cd /home/techsphere/Documents/project/personal-LLM-Chabot
scripts/qwen4.sh up
scripts/qwen4.sh status
```

`.env` already names `http://10.100.184.1:8010/v1`, so the orchestrator
needs no restart. Expect the second model to be unavailable for the length
of one load.

### 6.4 After a reboot

Both ranks have `restart: unless-stopped`, so each comes back on its own node
without a person, in whatever order the nodes boot. They find each other the
same way the main pair does (docs/CLUSTER.md, "Reboot of either Spark"):

1. Each rank waits up to `--distributed-timeout-seconds 300` at the
   rendezvous for the other one. In this image the value is handed to
   torch.distributed's `init_process_group`
   (`vllm/v1/worker/gpu_worker.py`, `init_worker_distributed_environment`).
   When it runs out, the rank's start-up fails and the process exits. That
   was measured on the main pair; for this image it follows from the code
   and has not yet been watched happen. If a rank hangs instead of exiting,
   step 3 catches it once the rank is older than 900 seconds.
2. Docker starts it again. Each attempt lasts far longer than Docker's
   10 seconds, so the restart delay stays at 100 ms and never backs off. The
   rank that came up first keeps retrying until the other arrives.
3. A worker rank that paired with a head that later died is stuck in a dead
   process group. The main pair has an engine controller for that; this
   pair has only the main pair's last-resort healthcheck tiers. Once a rank
   is older than 900 seconds and the head's `/health` has failed four checks
   in a row (two minutes), the rank kills its own `vllm serve` and Docker
   restarts it. The same rule restarts a head whose API closed its listener
   without exiting. Four checks, not eight, so a fresh worker reaches a
   fresh head inside the head's 300-second window on the first try.

What this does not cover: a hang in which `/health` keeps answering 200
while nothing generates (the 2026-09-01 NCCL spin in docs/CLUSTER.md). The
main pair has a watchdog that sends a real completion; this pair has
`scripts/qwen4.sh probe`, run by a person. When the probe times out, prove it
on the main model's terms (GPU at ~96 % with low power, frozen token
counters), then restart the pair with `scripts/qwen4.sh down` and
`scripts/qwen4.sh up`.

### 6.5 Monitoring

Prometheus does not scrape this engine's `/metrics` yet. The engine listens
only on the rail-A address, and `monitoring/prometheus/prometheus.yml` keeps
every scrape off the RoCE subnets (`launcher/tests/test_monitoring_config.py`
enforces it). Adding the target cheaply means first deciding to bind the
engine to `0.0.0.0` the way the main head binds 8000 (the packet filter
already closes 8010 to the LAN and the tailnet) and then scraping
`host.docker.internal:8010` like the `vllm-main` job. That is an owner
decision, so it was left out. GPU use on both nodes is already visible
through `dgx-gpu-exporter`.
