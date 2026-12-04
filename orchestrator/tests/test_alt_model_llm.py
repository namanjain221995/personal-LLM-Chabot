"""The second answer model at the llm/context layer (docs/ALT-MODEL.md §2-3).

Pinned here, with the real `llm` functions and a fake client per base URL:

- inside `llm.use_alt_main(level)` every main-model entry point —
  `stream_chat_events`, `chat_completion`, `chat_completion_with_reasoning`,
  `stream_chat_completion`, `chat_with_tools`, `json_completion` — sends to
  the SECOND engine with its model id and the level's `chat_template_kwargs`,
  and never to the first;
- outside it every one of them sends exactly what it sends with no second
  model configured at all (byte-identical requests);
- a chunk from the second engine is not serving evidence for the main one;
- `_fit` holds the second model to ALT_MAIN_MAX_OUTPUT_TOKENS, and its
  window falls back to ALT_MAIN_CONTEXT_TOKENS, never the main model's.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from app import context, engine_state, llm
from app.config import settings

MAIN_URL = "http://vllm-main.test:8000/v1"
MAIN_MODEL = "Qwen/Qwen3.6-35B-A3B-NVFP4"
ALT_URL = "http://alt-engine.test:8010/v1"
ALT_MODEL = "Qwen/Qwen4-35B-A3B-FP8"
TOOLS = [{"type": "function", "function": {"name": "f", "parameters": {}}}]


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
def wire(monkeypatch):
    """Every request that would go on the wire, with the base URL of the
    client it was handed to. `_client` hands out one fake per base URL, so
    the recorded URL is the engine the request was really addressed to."""
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    monkeypatch.setattr(settings, "llm_model", MAIN_MODEL)
    monkeypatch.setattr(settings, "alt_main_base_url", "")
    monkeypatch.setattr(settings, "alt_main_model", "")
    recorded: list = []
    fits: list = []
    clients: dict = {}

    def client(base_url, api_key=None, **options):
        return clients.setdefault(base_url, SimpleNamespace(base_url=base_url, api_key=api_key))

    monkeypatch.setattr(llm, "_client", client)

    async def fit(messages, *, base_url, model, requested_max_tokens=None):
        fits.append({"base_url": base_url, "model": model, "requested": requested_max_tokens})
        return list(messages), requested_max_tokens or 8192

    monkeypatch.setattr(llm.context, "fit_request", fit)

    async def primary_send(client, request, **kw):
        recorded.append({"url": client.base_url, "send_url": kw.get("base_url"), "request": dict(request)})
        return _message()

    async def open_stream(client, request, **send):
        recorded.append({"url": client.base_url, "send_url": None, "request": dict(request)})
        return _Stream([_chunk(reasoning="hmm"), _chunk(content="ok", finish="stop")])

    monkeypatch.setattr(llm, "_primary_send", primary_send)
    monkeypatch.setattr(llm, "_open_stream", open_stream)
    llm.mark_fast_turn(False)
    yield SimpleNamespace(recorded=recorded, fits=fits)
    llm.mark_fast_turn(False)


def _configure_alt(monkeypatch):
    monkeypatch.setattr(settings, "alt_main_base_url", ALT_URL)
    monkeypatch.setattr(settings, "alt_main_model", ALT_MODEL)
    monkeypatch.setattr(settings, "alt_main_max_output_tokens", 32_768)
    monkeypatch.setattr(settings, "alt_main_context_tokens", 262_144)


async def _drain(gen):
    return [item async for item in gen]


async def _every_entry_point(thinking: bool):
    """One call through each main-model entry point, asking for thinking or not."""
    q = [{"role": "user", "content": "q"}]
    await _drain(llm.stream_chat_events(q, effort="think" if thinking else "fast", max_tokens=1200))
    await llm.chat_completion(q, max_tokens=1200, thinking=thinking)
    await _drain(llm.stream_chat_completion(q, max_tokens=1200, thinking=thinking))
    await llm.chat_completion_with_reasoning(q, max_tokens=1200, effort="think" if thinking else "fast")
    await llm.json_completion(q, json_schema={"type": "object"}, max_tokens=1200, thinking=thinking, effort="think")
    await llm.chat_with_tools(q, tools=TOOLS, max_tokens=1200, thinking=thinking, effort="think")


def _kwargs(entry) -> dict:
    return entry["request"]["extra_body"]["chat_template_kwargs"]


@pytest.mark.parametrize("level", ["low", "high", "xhigh"])
def test_every_entry_point_sends_to_the_second_engine_at_its_level(wire, monkeypatch, level):
    _configure_alt(monkeypatch)

    async def scenario():
        with llm.use_alt_main(level):
            await _every_entry_point(thinking=True)

    asyncio.run(scenario())
    assert len(wire.recorded) == 6
    for entry in wire.recorded:
        assert entry["url"] == ALT_URL, entry
        assert entry["send_url"] in (None, ALT_URL), entry
        assert entry["request"]["model"] == ALT_MODEL
        assert _kwargs(entry) == {"enable_thinking": True, "reasoning_effort": level}
    for fit in wire.fits:
        assert fit["base_url"] == ALT_URL and fit["model"] == ALT_MODEL
        # The thinking-on floor (MAX_OUTPUT_TOKENS, 65,536) stops at the second
        # model's output ceiling.
        assert fit["requested"] <= 32_768


def test_off_is_no_thinking_on_every_entry_point(wire, monkeypatch):
    _configure_alt(monkeypatch)

    async def scenario():
        with llm.use_alt_main("off"):
            await _every_entry_point(thinking=True)

    asyncio.run(scenario())
    assert len(wire.recorded) == 6
    for entry in wire.recorded:
        assert entry["url"] == ALT_URL
        assert _kwargs(entry) == {"enable_thinking": False}


def test_a_call_that_asks_for_no_thinking_gets_none_whatever_the_level(wire, monkeypatch):
    _configure_alt(monkeypatch)

    async def scenario():
        with llm.use_alt_main("xhigh"):
            await llm.json_completion([{"role": "user", "content": "q"}], max_tokens=50, thinking=False)

    asyncio.run(scenario())
    (entry,) = wire.recorded
    assert entry["url"] == ALT_URL
    assert _kwargs(entry) == {"enable_thinking": False}


def test_outside_the_choice_requests_are_byte_identical(wire, monkeypatch):
    """With the second model configured but not chosen, every request (URL,
    body, sizing) equals the one sent with no second model at all."""

    async def scenario():
        await _every_entry_point(thinking=True)
        await _every_entry_point(thinking=False)

    asyncio.run(scenario())
    baseline = [dict(e) for e in wire.recorded]
    baseline_fits = list(wire.fits)
    wire.recorded.clear()
    wire.fits.clear()
    _configure_alt(monkeypatch)
    asyncio.run(scenario())
    assert wire.recorded == baseline
    assert wire.fits == baseline_fits
    assert all(e["url"] == MAIN_URL for e in wire.recorded)
    assert all(e["request"]["model"] == MAIN_MODEL for e in wire.recorded)


def test_the_choice_does_not_leak_out_of_its_block(wire, monkeypatch):
    _configure_alt(monkeypatch)

    async def scenario():
        with llm.use_alt_main("high"):
            assert llm.alt_main_active() and llm.answer_public_id() == settings.alt_main_public_id
        assert not llm.alt_main_active()
        assert llm.answer_public_id() == llm.MAIN_PUBLIC_ID
        await llm.chat_completion([{"role": "user", "content": "q"}])

    asyncio.run(scenario())
    assert wire.recorded[-1]["url"] == MAIN_URL


def test_the_choice_follows_the_turn_into_tasks_it_starts(wire, monkeypatch):
    """An artifact job, a background compaction, a research stage: tasks the
    turn creates copy its context, so their calls go where the turn's go."""
    _configure_alt(monkeypatch)

    async def child():
        await llm.chat_completion([{"role": "user", "content": "q"}])

    async def scenario():
        token = llm.set_alt_main("low")
        try:
            await asyncio.create_task(child())
        finally:
            llm.reset_alt_main(token)

    asyncio.run(scenario())
    assert wire.recorded[-1]["url"] == ALT_URL


def test_second_engine_chunks_are_not_main_serving_evidence(wire, monkeypatch):
    _configure_alt(monkeypatch)
    noted: list = []
    monkeypatch.setattr(engine_state, "note_chunk", lambda: noted.append(1))

    async def scenario():
        with llm.use_alt_main("high"):
            await _drain(llm.stream_chat_events([{"role": "user", "content": "q"}], effort="think"))
        assert noted == []
        await _drain(llm.stream_chat_events([{"role": "user", "content": "q"}], effort="think"))

    asyncio.run(scenario())
    assert len(noted) == 2  # two chunks of the main engine's stream


def test_the_second_model_is_held_to_its_output_ceiling(wire, monkeypatch):
    _configure_alt(monkeypatch)

    async def scenario():
        await llm._fit([{"role": "user", "content": "q"}], base_url=ALT_URL, model=ALT_MODEL,
                       requested_max_tokens=200_000, what="t")
        await llm._fit([{"role": "user", "content": "q"}], base_url=ALT_URL, model=ALT_MODEL,
                       requested_max_tokens=None, what="t")
        await llm._fit([{"role": "user", "content": "q"}], base_url=MAIN_URL, model=MAIN_MODEL,
                       requested_max_tokens=200_000, what="t")

    asyncio.run(scenario())
    assert [f["requested"] for f in wire.fits] == [
        32_768, min(settings.model_max_output, 32_768), 200_000,
    ]


def test_the_second_window_falls_back_to_its_own_configured_size(monkeypatch):
    """A failed /tokenize must not size the second engine against the main
    model's window (1,000,000 here) — its engine is 262,144."""
    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    monkeypatch.setattr(settings, "model_max_context", 1_000_000)
    context._window_cache.pop(ALT_URL, None)
    context._window_cache.pop(MAIN_URL, None)

    async def no_count(base_url, model, messages):
        return 1, None

    monkeypatch.setattr(context, "count_tokens", no_count)
    try:
        assert context.known_window(ALT_URL) == 262_144
        assert context.known_window(MAIN_URL) == 1_000_000
        assert asyncio.run(context.model_window(ALT_URL, ALT_MODEL)) == 262_144
        assert asyncio.run(context.model_window(MAIN_URL, MAIN_MODEL)) == 1_000_000
    finally:
        context._window_cache.pop(ALT_URL, None)
        context._window_cache.pop(MAIN_URL, None)


def test_the_second_window_is_read_from_its_own_tokenize(monkeypatch):
    """`model_window` asks the SECOND engine's /tokenize, and its answer wins."""
    _configure_alt(monkeypatch)
    asked: list = []

    async def count(base_url, model, messages):
        asked.append((base_url, model))
        return 1, 131_072  # whatever the engine says it serves

    monkeypatch.setattr(context, "count_tokens", count)
    context._window_cache.pop(ALT_URL, None)
    try:
        assert asyncio.run(context.model_window(ALT_URL, ALT_MODEL)) == 131_072
        assert asked == [(ALT_URL, ALT_MODEL)]
    finally:
        context._window_cache.pop(ALT_URL, None)


def test_pictures_are_fitted_to_the_answering_engines_window(monkeypatch):
    """engines/vision.py sizes a turn's pictures before the call is built: on
    the second model against ITS window, not the main model's."""
    from app.engines import vision

    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    monkeypatch.delenv("VISION_IMAGE_TOKEN_BUDGET", raising=False)
    saved = {url: context._window_cache.get(url) for url in (MAIN_URL, ALT_URL)}
    context._window_cache[MAIN_URL] = 1_000_000
    context._window_cache[ALT_URL] = 40_000
    try:
        on_main = vision.image_token_budget()
        with llm.use_alt_main("off"):
            on_alt = vision.image_token_budget()
    finally:
        for url, value in saved.items():
            if value is None:
                context._window_cache.pop(url, None)
            else:
                context._window_cache[url] = value
    assert on_main == 65_536
    assert on_alt < 40_000


def test_deep_research_waits_only_for_the_engine_that_will_answer(monkeypatch):
    """A run on the second model never queues behind the first engine's
    breaker (it would park a run the first engine will not serve)."""
    from app.engines import deep_research

    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    asked: list = []

    class Stop(Exception):
        pass

    async def wait_admitted(*, what, base_url, recovery_s=None):
        asked.append(base_url)
        raise Stop

    monkeypatch.setattr(deep_research, "wait_admitted", wait_admitted)

    async def emit(event, data):
        return None

    async def run():
        with pytest.raises(Stop):
            await deep_research._run("q", [], emit, "think", "conv", None)
        with llm.use_alt_main("high"):
            with pytest.raises(Stop):
                await deep_research._run("q", [], emit, "think", "conv", None)

    asyncio.run(run())
    assert asked == [MAIN_URL, ALT_URL]


def test_the_salesforce_context_budget_reads_the_answering_window(monkeypatch):
    from app.core.sf_intel import budget

    _configure_alt(monkeypatch)
    monkeypatch.setattr(settings, "openai_base_url", MAIN_URL)
    monkeypatch.setattr(settings, "llm_model", MAIN_MODEL)
    asked: list = []

    async def window(base_url, model):
        asked.append((base_url, model))
        return 262_144 if base_url == ALT_URL else 1_000_000

    monkeypatch.setattr(context, "model_window", window)

    async def run():
        on_main = await budget.build_default([])
        with llm.use_alt_main("low"):
            on_alt = await budget.build_default([])
        return on_main, on_alt

    on_main, on_alt = asyncio.run(run())
    assert asked == [(MAIN_URL, MAIN_MODEL), (ALT_URL, ALT_MODEL)]
    assert on_main.budget.window == 1_000_000 and on_alt.budget.window == 262_144
