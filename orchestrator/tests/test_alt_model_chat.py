"""The second answer model in the chat application (docs/ALT-MODEL.md §3).

POST /chat and GET /chat/models through the real route, worker and engines,
with the network cut at `llm`'s own choke points (`_client`, `_primary_send`,
`_open_stream`) so every request is recorded with the base URL of the engine
it was addressed to. Pinned:

- GET /chat/models: the first model's levels are the ids the composer sends
  as `effort` today; the second model is listed only when configured; signed-in only;
- validation: an unknown `answer_model`, the second id when it is not
  configured, or a level the second model does not have is a 422; a level
  sent with the first model is ignored;
- a turn that chose the second model sends EVERY model request to the second
  engine, with that level's `chat_template_kwargs`, and none to the first;
- `effort` is derived by the server (off → fast, anything else → think,
  never max: the Max loop and best-of-N are never entered);
- meta, the stored assistant row and the usage ledger name the PUBLIC id and
  the level; a turn that did not choose it sends exactly what it sends with no
  second model configured;
- a resumed turn (the continuity sweep, from the stored snapshot) runs on
  the second model too.
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app import continuity, db, llm, main
from app.config import settings
from tests.conftest import _materialize_test_user

MAIN_URL = "http://vllm-main.test:8000/v1"
MAIN_MODEL = "Qwen/Qwen3.6-35B-A3B-NVFP4"
ALT_URL = "http://alt-engine.test:8010/v1"
ALT_MODEL = "Qwen/Qwen4-35B-A3B-FP8"
ALT_ID = "techsara4-35b"


# ---------------------------------------------------------------------------
# The engines, faked at the client boundary
# ---------------------------------------------------------------------------


def _chunk(content=None, reasoning=None, finish=None):
    delta = SimpleNamespace(reasoning=reasoning, content=content, model_extra=None)
    return SimpleNamespace(choices=[SimpleNamespace(delta=delta, finish_reason=finish)], usage=None)


class _Stream:
    def __init__(self, chunks):
        self._chunks = list(chunks)

    def __aiter__(self):
        self._it = iter(self._chunks)
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration from None

    async def close(self):
        return None


def _message(content="ok"):
    msg = SimpleNamespace(content=content, reasoning=None, model_extra=None, tool_calls=[])
    return SimpleNamespace(choices=[SimpleNamespace(message=msg, finish_reason="stop")], usage=None)


@pytest.fixture()
def chat_world(monkeypatch):
    """POST /chat with every network boundary stubbed. `wire` holds each model
    request with the base URL of the client it was handed to."""
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    monkeypatch.setattr(settings, "llm_model", MAIN_MODEL)
    monkeypatch.setattr(settings, "alt_main_base_url", "")
    monkeypatch.setattr(settings, "alt_main_model", "")
    monkeypatch.setattr(settings, "alt_main_public_id", ALT_ID)
    monkeypatch.setattr(settings, "living_knowledge_enabled", False)
    monkeypatch.setattr(settings, "web_memory_enabled", False)
    monkeypatch.setattr(settings, "freshness_router_enabled", False)
    monkeypatch.setattr(settings, "fact_extraction_enabled", False)
    monkeypatch.setattr(settings, "salesforce_intelligence_enabled", False)
    monkeypatch.setattr(settings, "clarify_before_answering", False)
    monkeypatch.setenv("FAST_LANE_ENABLED", "false")

    async def router_chat_completion(messages, **kwargs):
        return json.dumps({"route": "chat"})

    async def embed_query(text, **kwargs):
        return [0.1] * 8

    async def embed_texts(texts, **kwargs):
        return [[0.1] * 8 for _ in texts]

    monkeypatch.setattr(llm, "router_chat_completion", router_chat_completion)
    monkeypatch.setattr(llm, "embed_query", embed_query)
    monkeypatch.setattr(llm, "embed_texts", embed_texts)

    wire: list = []
    clients: dict = {}

    def client(base_url, api_key=None, **options):
        return clients.setdefault(base_url, SimpleNamespace(base_url=base_url, api_key=api_key))

    monkeypatch.setattr(llm, "_client", client)

    async def passthrough(messages, *, base_url, model, requested_max_tokens=None, **kw):
        return list(messages), requested_max_tokens or 8192

    monkeypatch.setattr(llm.context, "fit_request", passthrough)

    async def primary_send(client, request, **kw):
        wire.append({"url": client.base_url, "request": dict(request)})
        return _message("a fact")

    async def open_stream(client, request, **send):
        wire.append({"url": client.base_url, "request": dict(request)})
        return _Stream([_chunk(reasoning="thinking"), _chunk(content="The answer."), _chunk(finish="stop")])

    monkeypatch.setattr(llm, "_primary_send", primary_send)
    monkeypatch.setattr(llm, "_open_stream", open_stream)
    _materialize_test_user("local")
    llm.mark_fast_turn(False)
    yield SimpleNamespace(wire=wire)
    llm.mark_fast_turn(False)


def _configure_alt(monkeypatch):
    monkeypatch.setattr(settings, "alt_main_base_url", ALT_URL)
    monkeypatch.setattr(settings, "alt_main_model", ALT_MODEL)
    monkeypatch.setattr(settings, "alt_main_max_output_tokens", 32_768)
    monkeypatch.setattr(settings, "alt_main_context_tokens", 262_144)


def _parse_sse(body: str):
    events = []
    for block in body.split("\n\n"):
        lines = [ln for ln in block.split("\n") if ln and not ln.startswith(":")]
        if len(lines) >= 2 and lines[0].startswith("event: "):
            events.append((lines[0][7:], json.loads(lines[1][6:])))
    return events


def _body(conversation_id: str, text: str = "What is a monad?", **extra) -> dict:
    return {
        "mode": "assistant",
        "effort": "think",
        "model": "smart",
        "web_search": "off",
        "conversation_id": conversation_id,
        "session_id": conversation_id,
        "intent_id": f"int-{conversation_id}",
        "messages": [{"role": "user", "content": text}],
        **extra,
    }


def _post(client, body: dict):
    resp = client.post("/chat", json=body)
    assert resp.status_code == 200, resp.text
    events = _parse_sse(resp.text)
    assert events and events[-1][0] == "done", events[-3:]
    metas = [d for k, d in events if k == "meta" and "route" in d]
    return events, (metas[-1] if metas else {})


def _stored(conversation_id: str) -> list:
    with db.connection() as con:
        rows = con.execute(
            "SELECT content, meta FROM messages WHERE conversation_id = %s AND role = 'assistant' ORDER BY id",
            (conversation_id,),
        ).fetchall()
    out = []
    for row in rows:
        meta = row["meta"]
        out.append({"content": row["content"], "meta": json.loads(meta) if isinstance(meta, str) else (meta or {})})
    return out


def _usage_row(conversation_id: str) -> dict:
    with db.connection() as con:
        row = con.execute(
            "SELECT model, effort, meta FROM usage_events WHERE conversation_id = %s", (conversation_id,)
        ).fetchone()
    assert row is not None, "the turn wrote no usage row"
    meta = row["meta"]
    return {"model": row["model"], "effort": row["effort"],
            "meta": json.loads(meta) if isinstance(meta, str) else (meta or {})}


def _kwargs(entry) -> dict:
    return entry["request"]["extra_body"]["chat_template_kwargs"]


# ---------------------------------------------------------------------------
# 1. GET /chat/models
# ---------------------------------------------------------------------------


def test_the_models_list_without_a_second_model(chat_world):
    with TestClient(main.app) as client:
        resp = client.get("/chat/models")
    assert resp.status_code == 200
    body = resp.json()
    assert body["default"] == "techsara-35b"
    (first,) = body["models"]
    assert first["id"] == "techsara-35b" and first["label"] == settings.main_label
    assert first["default_effort"] == "fast"
    # The ids the composer sends as `effort` today, in order; Instant = no thinking.
    assert [e["id"] for e in first["efforts"]] == list(llm.REASONING_EFFORTS) == ["fast", "think", "max"]
    assert [e["label"] for e in first["efforts"]] == ["Instant", "Thinking", "Max"]
    assert all(e["description"] for e in first["efforts"])
    # The checkpoint's name is never shown.
    assert MAIN_MODEL not in resp.text


def test_the_models_list_with_the_second_model(chat_world, monkeypatch):
    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "model_max_context", 1_000_000)
    llm.context._window_cache.pop(MAIN_URL, None)
    with TestClient(main.app) as client:
        body = client.get("/chat/models").json()
    assert body == {
        "default": "techsara-35b",
        "models": [
            {"id": "techsara-35b", "label": settings.main_label, "description": "Fastest. 1M context.",
             "default_effort": "fast",
             "efforts": [
                 {"id": "fast", "label": "Instant", "description": "Answers right away"},
                 {"id": "think", "label": "Thinking", "description": "Thinks before answering"},
                 {"id": "max", "label": "Max", "description": "Longest thinking, checks its work"}]},
            {"id": ALT_ID, "label": settings.alt_main_label, "description": "Newest model. Adjustable thinking.",
             "default_effort": "off",
             "efforts": [
                 {"id": "off", "label": "Instant", "description": "Answers right away"},
                 {"id": "low", "label": "Low", "description": "A little thinking"},
                 {"id": "high", "label": "High", "description": "For most tasks"},
                 {"id": "xhigh", "label": "Extra high", "description": "For hard problems"}]},
        ],
    }
    assert [e["id"] for e in body["models"][1]["efforts"]] == list(llm.ALT_REASONING_EFFORTS)
    assert ALT_MODEL not in json.dumps(body)


def test_the_default_is_always_the_first_model(chat_world, monkeypatch):
    """The composer sends no new field for the default model and relies on
    this: `default` is the first model whether or not a second is listed."""
    with TestClient(main.app) as client:
        alone = client.get("/chat/models").json()
    _configure_alt(monkeypatch)
    with TestClient(main.app) as client:
        both = client.get("/chat/models").json()
    assert alone["default"] == both["default"] == "techsara-35b" == llm.MAIN_PUBLIC_ID
    assert both["models"][0]["id"] == both["default"]


def test_the_streamed_meta_names_the_first_model_too(chat_world, monkeypatch):
    """The composer's "answered by" label reads the STREAMED meta: a
    first-model turn carries `answer_model: techsara-35b` there (and on the
    leading meta) once a second model exists, with no `reasoning_effort`."""
    _configure_alt(monkeypatch)
    with TestClient(main.app) as client:
        events, meta = _post(client, _body("first-streamed"))
    assert meta["answer_model"] == "techsara-35b" and "reasoning_effort" not in meta
    assert events[0][1]["answer_model"] == "techsara-35b"


def test_the_models_list_is_signed_in_only(chat_world, anonymous_mode):
    with TestClient(main.app) as client:
        assert client.get("/chat/models").status_code == 401


# ---------------------------------------------------------------------------
# 2. Validation
# ---------------------------------------------------------------------------


def test_an_unknown_answer_model_is_a_422(chat_world, monkeypatch):
    _configure_alt(monkeypatch)
    with TestClient(main.app) as client:
        resp = client.post("/chat", json=_body("v-1", answer_model="gpt-5"))
    assert resp.status_code == 422
    assert chat_world.wire == []


def test_the_second_model_when_not_configured_is_a_422(chat_world):
    with TestClient(main.app) as client:
        resp = client.post("/chat", json=_body("v-2", answer_model=ALT_ID, reasoning_effort="high"))
    assert resp.status_code == 422
    assert chat_world.wire == []


def test_a_level_the_second_model_does_not_have_is_a_422(chat_world, monkeypatch):
    _configure_alt(monkeypatch)
    with TestClient(main.app) as client:
        resp = client.post("/chat", json=_body("v-3", answer_model=ALT_ID, reasoning_effort="max"))
    assert resp.status_code == 422


def test_the_validator_derives_effort_and_normalizes_the_level(monkeypatch):
    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "alt_main_public_id", ALT_ID)

    def parsed(**fields):
        return main.ChatRequest.model_validate({"message": "q", **fields})

    for level, effort in (("off", "fast"), ("none", "fast"), ("low", "think"), ("high", "think"), ("xhigh", "think")):
        req = parsed(answer_model=ALT_ID, reasoning_effort=level, effort="max")
        assert (req.effort, req.reasoning_effort, req.alt_model) == (effort, "off" if level == "none" else level, True)
    # No level: off, the second model's default.
    req = parsed(answer_model=ALT_ID, effort="max")
    assert (req.effort, req.reasoning_effort) == ("fast", "off")
    # The first model: its level is `effort`, and a second-model level is ignored.
    req = parsed(answer_model="techsara-35b", reasoning_effort="xhigh", effort="max")
    assert (req.effort, req.reasoning_effort, req.alt_model) == ("max", None, False)
    req = parsed(reasoning_effort="garbage", effort="think")
    assert (req.effort, req.reasoning_effort, req.alt_model) == ("think", None, False)


# ---------------------------------------------------------------------------
# 3. A turn on the second model
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "level,effort,kwargs",
    [
        ("off", "fast", {"enable_thinking": False}),
        ("low", "think", {"enable_thinking": True, "reasoning_effort": "low"}),
        ("high", "think", {"enable_thinking": True, "reasoning_effort": "high"}),
        ("xhigh", "think", {"enable_thinking": True, "reasoning_effort": "xhigh"}),
    ],
)
def test_a_second_model_turn_is_answered_by_the_second_engine(chat_world, monkeypatch, level, effort, kwargs):
    _configure_alt(monkeypatch)
    conv = f"alt-{level}"
    with TestClient(main.app) as client:
        # The client's own `effort` is ignored: the server derives it.
        events, meta = _post(client, _body(conv, effort="max", answer_model=ALT_ID, reasoning_effort=level))

    assert chat_world.wire, "the turn never reached a model"
    for entry in chat_world.wire:
        assert entry["url"] == ALT_URL, entry
        assert entry["request"]["model"] == ALT_MODEL
    answer_requests = [e for e in chat_world.wire if e["request"].get("stream")]
    assert answer_requests, chat_world.wire
    for entry in answer_requests:
        assert _kwargs(entry) == kwargs
    # The streamed answer reached the person.
    assert "The answer." in "".join(d.get("text", "") for k, d in events if k == "token")

    # meta: the public id, never the checkpoint's; the level; the derived effort.
    assert meta["answer_model"] == ALT_ID and meta["model"] == ALT_ID
    assert meta["reasoning_effort"] == level and meta["effort"] == effort
    assert ALT_MODEL not in json.dumps([d for _, d in events])
    leading = events[0][1]
    assert leading.get("generation_id") and leading["answer_model"] == ALT_ID and leading["reasoning_effort"] == level

    (stored,) = _stored(conv)
    assert stored["meta"]["answer_model"] == ALT_ID and stored["meta"]["reasoning_effort"] == level
    usage = _usage_row(conv)
    assert usage["model"] == ALT_ID and usage["effort"] == effort
    assert usage["meta"]["answer_model"] == ALT_ID and usage["meta"]["reasoning_effort"] == level


def test_the_second_model_never_enters_max(chat_world, monkeypatch):
    """`max` is never derived: neither the Max loop nor best-of-N runs, even
    when the client sends effort=max."""
    _configure_alt(monkeypatch)
    from app.core import best_of, max_loop

    async def refuse(*a, **kw):
        raise AssertionError("a Max path ran on the second model")

    monkeypatch.setattr(best_of, "generate_candidates", refuse)
    monkeypatch.setattr(max_loop, "run", refuse)
    with TestClient(main.app) as client:
        _events, meta = _post(client, _body(
            "alt-max", "Write a report with three sections: A, B and C.",
            effort="max", answer_model=ALT_ID, reasoning_effort="xhigh",
        ))
    assert meta["effort"] == "think" and meta["answer_model"] == ALT_ID
    assert all(e["url"] == ALT_URL for e in chat_world.wire)


def test_a_turn_that_did_not_choose_it_is_unchanged(chat_world, monkeypatch):
    """With the second model configured, a turn that names no model — and one
    that names the first — sends exactly the requests of a deployment that
    has no second model; its meta only gains `answer_model`."""
    with TestClient(main.app) as client:
        _events, baseline_meta = _post(client, _body("same-1"))
    baseline = [(e["url"], {k: v for k, v in e["request"].items() if k != "messages"}) for e in chat_world.wire]
    assert baseline and all(url == MAIN_URL for url, _ in baseline)
    assert "answer_model" not in baseline_meta and "reasoning_effort" not in baseline_meta

    _configure_alt(monkeypatch)
    for conv, extra in (("same-2", {}), ("same-3", {"answer_model": "techsara-35b", "reasoning_effort": "xhigh"})):
        chat_world.wire.clear()
        with TestClient(main.app) as client:
            _events, meta = _post(client, _body(conv, **extra))
        now = [(e["url"], {k: v for k, v in e["request"].items() if k != "messages"}) for e in chat_world.wire]
        assert now == baseline
        assert meta["answer_model"] == "techsara-35b" and "reasoning_effort" not in meta
        assert meta["model"] == baseline_meta["model"] == MAIN_MODEL
        assert meta["effort"] == "think"
        (stored,) = _stored(conv)
        assert stored["meta"]["answer_model"] == "techsara-35b"
        assert _usage_row(conv)["model"] == MAIN_MODEL


def test_a_bridge_answer_on_a_second_model_turn_says_the_first_model_wrote_it(chat_world, monkeypatch):
    """The Salesforce bridge (sf_assistant, the SFK pipeline) answers from the
    first model's engine, not through llm.py: the meta says so, plainly,
    instead of claiming the second model."""
    _configure_alt(monkeypatch)
    from app.engines import chat as chat_engine

    async def bridge_like(message, history, emit, **kwargs):
        await emit("token", {"text": "42 open opportunities."})
        await emit("meta", {"route": "sql", "engine": "sf_assistant"})
        return "42 open opportunities."

    monkeypatch.setattr(chat_engine, "run_chat_engine", bridge_like)
    with TestClient(main.app) as client:
        events, meta = _post(client, _body("alt-bridge", answer_model=ALT_ID, reasoning_effort="high"))
    assert meta["answer_model"] == "techsara-35b" and "reasoning_effort" not in meta
    assert meta["model"] == MAIN_MODEL
    said = [d["text"] for k, d in events if k == "status"]
    assert any(settings.main_label in line and settings.alt_main_label in line for line in said), said
    (stored,) = _stored("alt-bridge")
    assert stored["meta"]["answer_model"] == "techsara-35b"


# ---------------------------------------------------------------------------
# 4. A resumed turn
# ---------------------------------------------------------------------------


def test_the_snapshot_carries_the_choice_and_a_resume_rebuilds_it(monkeypatch):
    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "alt_main_public_id", ALT_ID)
    req = main.ChatRequest.model_validate(
        {"message": "q", "conversation_id": "c", "answer_model": ALT_ID, "reasoning_effort": "high", "effort": "fast"}
    )
    snapshot, resumable = main._request_snapshot(req)
    assert resumable
    assert (snapshot["answer_model"], snapshot["reasoning_effort"], snapshot["effort"]) == (ALT_ID, "high", "think")
    again = main.ChatRequest.model_validate({**snapshot, "intent_id": "i-1"})
    assert (again.alt_model, again.reasoning_effort, again.effort) == (True, "high", "think")


def test_a_resumed_second_model_turn_runs_on_the_second_engine(chat_world, monkeypatch):
    """The continuity sweep re-enters /chat from the stored snapshot (a row
    parked while an engine recovered): the new attempt is answered by the
    model the person chose, at the level they chose."""
    _configure_alt(monkeypatch)
    user = _materialize_test_user("local")
    uid = int(user["id"])
    conv = "alt-resume"
    req = main.ChatRequest.model_validate(_body(conv, answer_model=ALT_ID, reasoning_effort="low"))
    snapshot, _ = main._request_snapshot(req)
    snapshot.pop("intent_id", None)
    db.create_conversation(uid, conv, "resume me")
    db.create_chat_request(f"int-{conv}", uid, conv, "gen-alt-resume-1", snapshot)
    db.set_chat_request_status(f"int-{conv}", "queued")

    async def scenario():
        counts = await continuity.resume_sweep("ready")
        assert counts["resumed"] == 1, counts
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 10
        while loop.time() < deadline:
            row = db.get_chat_request(f"int-{conv}")
            if row["status"] == "completed" and conv not in main._live_generations:
                return row
            await asyncio.sleep(0.02)
        raise AssertionError("the resumed turn did not complete")

    row = asyncio.run(scenario())
    assert row["attempt"] == 2
    assert chat_world.wire and all(e["url"] == ALT_URL for e in chat_world.wire), chat_world.wire
    streamed = [e for e in chat_world.wire if e["request"].get("stream")]
    assert streamed and all(
        _kwargs(e) == {"enable_thinking": True, "reasoning_effort": "low"} for e in streamed
    )
    (stored,) = _stored(conv)
    assert stored["meta"]["answer_model"] == ALT_ID and stored["meta"]["reasoning_effort"] == "low"
    assert not llm.alt_main_active()  # the choice did not leak out of the turn
